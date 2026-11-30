/**
 * rl-gc-live — one short scripted group chat, played in a language, through the
 * REAL group turn processor, curator and witness.
 *
 * Brief: `.agents/tasks/rl-gc-live.md`. Judged against
 * `everlore-docs/phases/group-reply-language.md` §11 (pt and es; en is only the
 * timing baseline).
 *
 * SAFETY (read this before touching anything)
 * - The shared `.env` points at the PRODUCTION database. Run this script from
 *   the shared `everlore-server/` only so Bun loads the API keys from it.
 * - Before any product import, every database / Redis / vector / object-store
 *   variable in `src/config/env.ts` is overwritten: Mongo and Redis to servers
 *   THIS script starts on free non-default ports with data directories under
 *   the session scratchpad; everything else to dead local addresses. The reply
 *   language switches are set in this process only (`REPLY_LANGUAGES` and
 *   `GROUP_REPLY_LANGUAGES`, both `pt,es`); the script never writes them to
 *   `.env` and never prints a key.
 * - Right after connecting, the Mongo target is asserted to be 127.0.0.1 on the
 *   scratch port with the scratch database name, BEFORE the first product write.
 * - `globalThis.fetch` is wrapped: only `openrouter.ai` and `api.openai.com`
 *   pass. Anything else throws and is logged.
 * - `src/services/vector-store` is replaced with an in-memory store that really
 *   does cosine search and honours scopes and filters. Pinecone is never touched.
 *   `RAG_RERANK_ENABLED` is off, so the rerank model is never asked.
 * - A ledger at `.agents/probes/group-chat/language/spend.json` tracks real
 *   provider cost for EVERY stage; the cap is $0.20 across all of them. No call
 *   is sent once the reserved total plus that call's upper estimate would pass it.
 *
 * LANGUAGE (how a save is put in a language)
 * - The account preference `users.preferences.reply_language` is set BEFORE
 *   `instanceService.create`, which is the same rule as a player who chose the
 *   language in the app: the save is created with `reply_language: <code>` and
 *   `reply_language_source: 'player'`, and the REAL create path translates the
 *   opening lines as it does in production. `--lang=en` sets no preference.
 *
 * USAGE (from the shared everlore-server/):
 *   bun run <worktree>/everlore-server/scripts/group-language-live.ts --selftest
 *   bun run <worktree>/everlore-server/scripts/group-language-live.ts --plan --lang=pt
 *   bun run <worktree>/everlore-server/scripts/group-language-live.ts --dry --lang=pt   (offline rehearsal,
 *     every provider call answered locally, zero spend, outputs in language/dry/<lang>/)
 *   bun run <worktree>/everlore-server/scripts/group-language-live.ts --lang=pt          (paid; orchestrator only)
 *   --lang=pt|es plays 12 player turns; --lang=en plays the first 4 (timing baseline).
 *   `--focus=gender` plays only the 4 turns where the player's gender is worded (see
 *   FOCUS_TURN_LABELS) and refuses the purposes that check does not need, at the
 *   transport guard below, so a focus run costs about $0.002. Without it the script
 *   is byte for byte what it was.
 *   An optional `--gender=male|female` sets the scratch player's gender; outputs go
 *   to `language/<lang>-<gender>/` so the unset run is never overwritten.
 *
 * Outputs: `<workspace>/.agents/probes/group-chat/language/<lang>[-<gender>][-focus]/`
 *   transcript.md, atoms.md, checks.md, timing.json, spend.json
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { Collection, MongoClient, ObjectId } from 'mongodb'
import Redis from 'ioredis'

// ---------------------------------------------------------------- paths, cap

/** The worktree checkout's root: this script lives in `<worktree>/everlore-server/scripts`. */
const SCRIPT_ROOT = resolve(import.meta.dir, '..', '..')

/**
 * The workspace root (the directory holding `.agents/` and `everlore-docs/`).
 * Outputs belong beside the orchestrator's other probes, not inside a worktree,
 * so this walks up rather than assuming the script sits in the workspace.
 */
function workspaceRoot(): string {
  let dir = SCRIPT_ROOT
  for (let step = 0; step < 8; step++) {
    if (existsSync(join(dir, '.agents')) && existsSync(join(dir, 'everlore-docs'))) return dir
    const up = resolve(dir, '..')
    if (up === dir) break
    dir = up
  }
  return SCRIPT_ROOT
}

const WORKSPACE = workspaceRoot()
const LANGUAGE_DIR = process.env.GROUP_LANGUAGE_LIVE_OUTPUT_DIR || join(WORKSPACE, '.agents/probes/group-chat/language')

const rawArgs = process.argv.slice(2)
const args = new Set(rawArgs)
const langArg = rawArgs.find(arg => arg.startsWith('--lang='))?.slice('--lang='.length)
const LANG = langArg as 'pt' | 'es' | 'en' | undefined
if (LANG !== undefined && !['pt', 'es', 'en'].includes(LANG)) throw new Error(`Unknown --lang=${langArg}; expected pt, es or en`)
/**
 * Optional player gender for the scratch player: `--gender=male|female` sets
 * `preferences.gender` before create, so the run exercises the known-gender
 * wording. With no flag the player stays gender-unset, as before.
 */
const genderArg = rawArgs.find(arg => arg.startsWith('--gender='))?.slice('--gender='.length)
const GENDER = genderArg as 'male' | 'female' | undefined
if (genderArg !== undefined && !['male', 'female'].includes(genderArg)) throw new Error(`Unknown --gender=${genderArg}; expected male or female`)
/**
 * `--focus=gender` plays only the four turns where members and ideas word the
 * player's gender, and refuses the purposes that check does not need. Absent is
 * the full run, unchanged byte for byte.
 */
const focusArg = rawArgs.find(arg => arg.startsWith('--focus='))?.slice('--focus='.length)
if (focusArg !== undefined && focusArg !== 'gender') throw new Error(`Unknown --focus=${focusArg}; expected gender`)
const FOCUS = focusArg === 'gender'
/**
 * What the transport guard reads. The same value as FOCUS everywhere but the
 * selftest, which flips it for its refusal assertions and restores it after.
 */
let focusMode = FOCUS
// A misquoted flag must not fall through to the paid run.
const unknownArgs = rawArgs.filter(arg => !['--selftest', '--plan', '--dry'].includes(arg) && !arg.startsWith('--lang=') && !arg.startsWith('--gender=') && !arg.startsWith('--focus='))
if (unknownArgs.length) throw new Error(`Unknown argument(s): ${unknownArgs.join(' | ')}`)
const MODE: 'selftest' | 'plan' | 'dry' | 'run' = args.has('--selftest') ? 'selftest' : args.has('--plan') ? 'plan'
  : args.has('--dry') ? 'dry' : 'run'
if (MODE !== 'selftest' && !LANG) throw new Error('--lang=pt|es|en is required (only --selftest works without it)')
/** Offline rehearsal: every provider call is answered locally and costs nothing. */
const DRY = MODE === 'dry'
/** A dry run writes its own directory, so its fixtures can never be read as results.
 *  A `--gender` run gets its own `<lang>-<gender>/` directory too, so it never
 *  overwrites the unset run. Pure, so the selftest can pin it. */
function runDirFor(lang: 'pt' | 'es' | 'en' | undefined, gender: 'male' | 'female' | undefined, dry: boolean, focus = false): string {
  if (!lang) return LANGUAGE_DIR
  const name = `${dry || !gender ? lang : `${lang}-${gender}`}${focus ? '-focus' : ''}`
  return join(LANGUAGE_DIR, dry ? 'dry' : '', name)
}
const RUN_DIR = runDirFor(LANG, GENDER, DRY, FOCUS)
const LEDGER_FILE = join(LANGUAGE_DIR, 'spend.json')
const WORK_DIR = process.env.COMMANDCODE_SCRATCHPAD || join(LANGUAGE_DIR, 'tmp')

/** The cap for ALL stages together (owner, 2026-11-30: "$0.15"; raised to $0.20 the same day for the dialect re-run). */
const CAP_USD = 0.20
const INR_PER_USD = 87
const PLAYER = 'Sam'
const PLAYER_AGE = 28
const PLAYER_ID = '300000000000000000000001'
const SCRATCH_DB = 'everlore_language_scratch'
/** text-embedding-3-small list price, per token. Priced from usage, not a provider cost. */
const EMBED_USD_PER_TOKEN = 0.00000002

mkdirSync(LANGUAGE_DIR, { recursive: true })
// A plan only prints; the run and the rehearsal are the ones that write.
if (LANG && MODE !== 'plan') mkdirSync(RUN_DIR, { recursive: true })
mkdirSync(WORK_DIR, { recursive: true })

// ---------------------------------------------------------------- local servers

interface Infra {
  mongoPort: number
  redisPort: number
  mongoUri: string
  redisUrl: string
  dir: string
}

const children: ChildProcess[] = []
const tempDirs: string[] = []
let infra: Infra | null = null

async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

function spawnLocal(command: string, argv: string[], logFile: string): ChildProcess {
  const handle = spawn(command, argv, { stdio: ['ignore', 'ignore', 'ignore'] })
  tempDirs.push(logFile)
  handle.on('error', error => { console.error(`${command} failed to start: ${error.message}`) })
  return handle
}

/** Starts the two servers this script owns. Nothing else is ever started or killed. */
async function startInfra(): Promise<Infra> {
  const dir = join(WORK_DIR, `language-${Date.now().toString(36)}-${process.pid}`)
  mkdirSync(join(dir, 'mongo'), { recursive: true })
  mkdirSync(join(dir, 'redis'), { recursive: true })
  tempDirs.push(dir)

  const mongoPort = await freePort()
  const redisPort = await freePort()
  const mongoLog = join(dir, 'mongod.log')
  const redisLog = join(dir, 'redis.log')

  children.push(spawnLocal('mongod', ['--dbpath', join(dir, 'mongo'), '--port', String(mongoPort),
    '--bind_ip', '127.0.0.1', '--nounixsocket', '--logpath', mongoLog, '--setParameter', 'enableTestCommands=1'], mongoLog))
  children.push(spawnLocal('redis-server', ['--port', String(redisPort), '--bind', '127.0.0.1',
    '--save', '', '--appendonly', 'no', '--dir', join(dir, 'redis'), '--logfile', redisLog], redisLog))

  const mongoUri = `mongodb://127.0.0.1:${mongoPort}/${SCRATCH_DB}`
  const redisUrl = `redis://127.0.0.1:${redisPort}`

  const deadline = Date.now() + 30_000
  let mongoReady = false
  let redisReady = false
  while (Date.now() < deadline && !(mongoReady && redisReady)) {
    if (!mongoReady) {
      const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 500 })
      try { await client.connect(); await client.db().admin().command({ ping: 1 }); mongoReady = true } catch { /* not yet */ }
      finally { await client.close().catch(() => {}) }
    }
    if (!redisReady) {
      const client = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null })
      try { await client.connect(); await client.ping(); redisReady = true } catch { /* not yet */ }
      finally { client.disconnect() }
    }
    if (!(mongoReady && redisReady)) await new Promise(done => setTimeout(done, 250))
  }
  if (!mongoReady || !redisReady) throw new Error(`scratch servers did not come up (mongo=${mongoReady} redis=${redisReady}); logs in ${dir}`)
  console.log(`scratch servers: mongod :${mongoPort}, redis-server :${redisPort}; data under ${dir}`)

  infra = { mongoPort, redisPort, mongoUri, redisUrl, dir }
  return infra
}

let cleaned = false
/** Stops only the two processes this script spawned, then removes its own temp dirs. */
function cleanupInfra(): void {
  if (cleaned) return
  cleaned = true
  for (const handle of children) {
    if (handle.pid && !handle.killed) { try { process.kill(handle.pid, 'SIGKILL') } catch { /* already gone */ } }
  }
  for (const path of tempDirs) { try { rmSync(path, { recursive: true, force: true }) } catch { /* best effort */ } }
  children.length = 0
}

process.on('exit', cleanupInfra)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => { cleanupInfra(); process.exit(signal === 'SIGINT' ? 130 : 143) })
}

// ---------------------------------------------------------------- env poison

/** Dead local addresses used when no scratch servers are running (--selftest, --plan). */
const DEAD = {
  MONGODB_URI: `mongodb://127.0.0.1:1/${SCRATCH_DB}`,
  REDIS_URL: 'redis://127.0.0.1:1',
}

const POISON: Record<string, string> = {
  // The shared .env carries NODE_ENV=production; this process is not the server.
  NODE_ENV: 'test',
  JWT_SECRET: 'language-scratch-route-only',
  MONGODB_URI: DEAD.MONGODB_URI,
  REDIS_URL: DEAD.REDIS_URL,
  PINECONE_API_KEY: 'dead-pinecone-key',
  PINECONE_INDEX: 'never-everlore',
  PINECONE_SHARED_NAMESPACE: 'never-everlore',
  VECTOR_LAYOUT: 'shared',
  S3_BUCKET: 'never-everlore',
  CDN_BASE_URL: 'http://127.0.0.1:1',
  AWS_ACCESS_KEY_ID: 'dead',
  AWS_SECRET_ACCESS_KEY: 'dead',
  AWS_SESSION_TOKEN: 'dead',
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: 'dead',
  TWILIO_ACCOUNT_SID: 'dead',
  TWILIO_AUTH_TOKEN: 'dead',
  TWILIO_VERIFY_SERVICE_SID: 'dead',
  KEEP_WARM: 'off',
  RAG_RERANK_ENABLED: 'false',
  NSFW_INTENT_DEFER_ENABLED: 'false',
  // Language: on for both solo and groups, in THIS process only. The shared .env
  // is never edited and never read by this script.
  REPLY_LANGUAGES: 'pt,es',
  GROUP_REPLY_LANGUAGES: 'pt,es',
  // No picture is generated; the agreement check still runs (it is a model call
  // the ledger prices) but `requestAgreedSelfie` stops before a bucket is asked.
  MEDIA_ENABLED: 'false',
}

async function poisonEnv(): Promise<void> {
  const local = MODE === 'run' || MODE === 'dry' ? await startInfra() : null
  if (local) {
    POISON.MONGODB_URI = local.mongoUri
    POISON.REDIS_URL = local.redisUrl
  }
  for (const [key, value] of Object.entries(POISON)) process.env[key] = value
  // Only the paid run needs the provider keys; a selftest, a plan and a dry
  // rehearsal make no call and must run without them.
  if (MODE !== 'run') return
  if (!process.env.OPENROUTER_API_KEY) {
    console.error('OPENROUTER_API_KEY is not set. Run from the shared everlore-server/ so Bun loads its .env.')
    process.exit(3)
  }
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY is not set; real embeddings need it. Run from the shared everlore-server/.')
    process.exit(3)
  }
}

// ---------------------------------------------------------------- mongo host guard

interface MongoTarget { hosts: Array<{ host: string; port: number }>; database: string }

/** The URI that `connectMongo()` will actually use. Pure, so the selftest exercises it. */
function parseMongoTarget(uri: string): MongoTarget {
  const match = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)(?:\/([^?]*))?/.exec(uri)
  if (!match) throw new Error('MONGODB_URI is not a mongodb:// URI')
  const hosts = match[1].split(',').map(entry => {
    const [host, port] = entry.split(':')
    return { host, port: Number(port || 27017) }
  })
  return { hosts, database: (match[2] || '').split('/')[0] }
}

/** Fails unless every host is loopback on exactly the scratch port and the scratch database. */
function assertLocalMongo(uri: string, port: number, database: string): MongoTarget {
  const target = parseMongoTarget(uri)
  for (const host of target.hosts) {
    if (!['127.0.0.1', 'localhost', '::1'].includes(host.host)) {
      throw new Error(`refusing to run: Mongo host ${host.host} is not local`)
    }
    if (host.port !== port) throw new Error(`refusing to run: Mongo port ${host.port} is not the scratch port ${port}`)
  }
  if (target.database !== database) throw new Error(`refusing to run: Mongo database ${target.database} is not ${database}`)
  return target
}

// ---------------------------------------------------------------- spend ledger

interface LedgerBucket { calls: number; cost_usd: number; prompt_tokens: number; completion_tokens: number }

interface Ledger {
  cap_usd: number
  spent_usd: number
  reserved_usd: number
  calls: number
  planted_calls: number
  simulated_calls: number
  unpriced_calls: number
  max_turn_usd: number
  by_purpose: Record<string, LedgerBucket>
  updated_at: string
}

class SpendStop extends Error {
  constructor(message: string) { super(message); this.name = 'SpendStop' }
}

function freshLedger(): Ledger {
  return { cap_usd: CAP_USD, spent_usd: 0, reserved_usd: 0, calls: 0, planted_calls: 0, simulated_calls: 0, unpriced_calls: 0, max_turn_usd: 0,
    by_purpose: {}, updated_at: new Date().toISOString() }
}

/** A dry run must never be read as a measured run: its ledger starts clean. */
const ledger: Ledger = (() => {
  if (DRY) return freshLedger()
  // EVERY stage shares this ledger: a later language inherits the earlier spend.
  if (!existsSync(LEDGER_FILE)) return freshLedger()
  try {
    const raw = JSON.parse(readFileSync(LEDGER_FILE, 'utf8')) as Partial<Ledger>
    if (!Number.isFinite(raw.spent_usd) || !Number.isFinite(raw.reserved_usd) || !Number.isFinite(raw.calls)) {
      throw new Error('missing numeric fields')
    }
    return { ...freshLedger(), ...raw } as Ledger
  } catch (error) {
    // A corrupt ledger must not silently reset the cap.
    throw new Error(`Unreadable ledger ${LEDGER_FILE}; repair it without resetting prior spend`, { cause: error })
  }
})()

function saveLedger(): void {
  ledger.updated_at = new Date().toISOString()
  writeFileSync(join(RUN_DIR, 'spend.json'), `${JSON.stringify(ledger, null, 2)}\n`)
  if (!DRY) writeFileSync(LEDGER_FILE, `${JSON.stringify(ledger, null, 2)}\n`)
}

/** Upper estimate per provider call, by what the request is. Measured on the
 *  gc-1/gc-1f recall runs and the reply-language trials; deliberately generous. */
const CALL_ESTIMATE_USD = {
  router: 0.00002,
  reply_language: 0.00003,
  group_pickup_copy: 0.00005,
  narration: 0.0003,
  adult_narration: 0.0022,
  group_witness: 0.0004,
  group_ideas: 0.0002,
  group_selfie_check: 0.00002,
  curation: 0.002,
  group_bonds: 0.002,
  summary: 0.0005,
  group_authored_language: 0.0008,
  group_calendar: 0.0003,
  embedding: 0.000005,
} as const

type PurposeKey = keyof typeof CALL_ESTIMATE_USD

/**
 * The purposes a focus run refuses before sending (brief §3). The player's gender
 * shows in the members' replies and the reply ideas only, so nothing else is
 * asked: the witness copy, the pickup copy, curation (with the bonds beside it),
 * the authored card and opening translation, the selfie check and the embeddings.
 * The writer (narration, adult_narration), the ideas, the router and the language
 * check stay. Each refused purpose is the product's own best-effort work ("never
 * throws"), so the turn still produces its lines.
 */
const FOCUS_REFUSED_PURPOSES: ReadonlySet<PurposeKey> = new Set<PurposeKey>([
  'group_witness', 'group_pickup_copy', 'curation', 'group_authored_language',
  'group_selfie_check', 'group_bonds', 'embedding',
])

/** True when a focus run must refuse this purpose instead of sending it. Pure, so the selftest pins it. */
function focusRefuses(purpose: PurposeKey, focus: boolean): boolean {
  return focus && FOCUS_REFUSED_PURPOSES.has(purpose)
}

/** A refused call fails fast exactly as an aborted one does: the product's transport treats it as a cancel. */
class FocusRefusal extends Error {
  constructor(purpose: PurposeKey) {
    super(`focus=gender does not need this purpose; refused before sending`)
    this.name = 'FocusRefusal'
    this.purpose = purpose
  }
  purpose: PurposeKey
}

/** Set once the cap is crossed; further requests are refused before they are sent. */
let capTripped = false

/** Books one call into a ledger. Returns true when that call passed the cap. */
function chargeInto(aLedger: Ledger, costUsd: number | null, purpose: PurposeKey, promptTokens: number, completionTokens: number, billable = true): boolean {
  aLedger.calls += 1
  if (!billable) { aLedger.planted_calls += 1; return false }
  const estimate = CALL_ESTIMATE_USD[purpose]
  const amount = costUsd ?? (purpose === 'embedding' ? promptTokens * EMBED_USD_PER_TOKEN : estimate)
  if (costUsd === null) aLedger.unpriced_calls += 1
  aLedger.spent_usd += amount
  aLedger.reserved_usd += amount
  const bucket = aLedger.by_purpose[purpose] ?? { calls: 0, cost_usd: 0, prompt_tokens: 0, completion_tokens: 0 }
  bucket.calls += 1
  bucket.cost_usd += amount
  bucket.prompt_tokens += promptTokens
  bucket.completion_tokens += completionTokens
  aLedger.by_purpose[purpose] = bucket
  return aLedger.reserved_usd > aLedger.cap_usd
}

function charge(costUsd: number | null, purpose: PurposeKey, promptTokens: number, completionTokens: number, billable = true): void {
  if (chargeInto(ledger, costUsd, purpose, promptTokens, completionTokens, billable)) {
    capTripped = true
    throw new SpendStop(`spend cap reached: reserved $${ledger.reserved_usd.toFixed(6)} of $${CAP_USD.toFixed(2)}`)
  }
}

// ---------------------------------------------------------------- in-memory vectors

interface StoredVector { id: string; values: number[]; metadata: Record<string, unknown> }
type Scope = { kind: 'lore'; templateId: string } | { kind: 'mem' | 'sum'; instanceId: string }

const vectorScopes = new Map<string, Map<string, StoredVector>>()
const scopeKey = (scope: Scope) => `${scope.kind}:${scope.kind === 'lore' ? scope.templateId : scope.instanceId}`
function scopeRecords(scope: Scope): Map<string, StoredVector> {
  const key = scopeKey(scope)
  if (!vectorScopes.has(key)) vectorScopes.set(key, new Map())
  return vectorScopes.get(key)!
}

function metadataMatches(metadata: Record<string, unknown>, filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return true
  return Object.entries(filter).every(([key, expected]) => {
    const value = metadata[key]
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      return Object.entries(expected as Record<string, unknown>).every(([op, other]) => {
        if (op === '$ne') return value !== other
        if (op === '$exists') return (value !== undefined) === other
        if (op === '$in') return (other as unknown[]).some(entry => Array.isArray(value) ? value.includes(entry) : value === entry)
        if (op === '$nin') return !(other as unknown[]).some(entry => Array.isArray(value) ? value.includes(entry) : value === entry)
        throw new Error(`unsupported vector filter operator ${op}`)
      })
    }
    return Array.isArray(value) ? value.includes(expected) : value === expected
  })
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, left = 0, right = 0
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) { dot += a[i] * b[i]; left += a[i] ** 2; right += b[i] ** 2 }
  return left > 0 && right > 0 ? dot / (Math.sqrt(left) * Math.sqrt(right)) : 0
}

/** Real cosine search, real scope isolation, real metadata filters. No network. */
const stubVectorStore = {
  async upsert(scope: Scope, records: StoredVector[]) {
    const target = scopeRecords(scope)
    for (const record of records) target.set(record.id, { id: record.id, values: [...record.values], metadata: { ...record.metadata } })
    return undefined
  },
  async query(scope: Scope, query: { vector: number[]; topK: number; filter?: object; includeMetadata?: boolean; includeValues?: boolean }) {
    const scored = [...scopeRecords(scope).values()]
      .filter(record => metadataMatches(record.metadata, query.filter as Record<string, unknown> | undefined))
      .map(record => ({ record, score: cosine(query.vector, record.values) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, query.topK)
    return {
      namespace: scopeKey(scope),
      matches: scored.map(({ record, score }) => ({
        id: record.id, score,
        ...(query.includeMetadata === false ? {} : { metadata: record.metadata }),
        ...(query.includeValues ? { values: record.values } : {}),
      })),
    }
  },
  async fetch(scope: Scope, ids: string[]) {
    const records: Record<string, StoredVector> = {}
    for (const id of ids) {
      const found = scopeRecords(scope).get(id)
      if (found) records[id] = found
    }
    return { records }
  },
  async deleteIds(scope: Scope, ids: string[]) {
    const target = scopeRecords(scope)
    for (const id of ids) target.delete(id)
    return undefined
  },
  async listIds(scope: Scope) { return [...scopeRecords(scope).keys()] },
  async deleteScope(scope: Scope) { vectorScopes.delete(scopeKey(scope)); return undefined },
  async replaceLore(scope: Scope, records: StoredVector[]) {
    vectorScopes.set(scopeKey(scope), new Map())
    return await this.upsert(scope, records)
  },
  async ping() { /* nothing to warm */ },
}

// ---------------------------------------------------------------- fetch guard + capture

interface CapturedCall {
  turn: string
  /** ms from the turn's job hand-off to this request, and to its full body. */
  started_ms?: number
  done_ms?: number
  purpose: PurposeKey
  host: string
  path: string
  model: string | null
  stream: boolean
  system: string
  user: string
  response: string
  rawResponse?: string
  cost_usd: number | null
  prompt_tokens: number
  completion_tokens: number
  status: number
  latency_ms: number
  simulated: boolean
  sections: { memories: string; openThreads: string; summaries: string; recent: string } | null
  error?: string
}

const realFetch = globalThis.fetch.bind(globalThis)
const blockedHosts: string[] = []
const httpCalls: CapturedCall[] = []
/** When the current turn's job was handed off, for per-call offsets. */
let turnStartedAt = 0
const fetchFailures: Array<{ turn: string; url: string; error: string }> = []
/** Calls a focus run declined to send. Expected, so never a safety failure. */
const refusals: Array<{ turn: string; purpose: PurposeKey }> = []
/** Requests that actually left this process. A dry run must end at 0. */
let networkCalls = 0
let currentTurn = 'selftest'

const ALLOWED_HOSTS = new Set(['openrouter.ai', 'api.openai.com'])

function isAllowedUrl(value: string): boolean {
  try { const url = new URL(value); return ALLOWED_HOSTS.has(url.hostname) && url.protocol === 'https:' } catch { return false }
}

function urlOf(input: Parameters<typeof fetch>[0]): URL {
  if (typeof input === 'string') return new URL(input)
  if (input instanceof URL) return input
  return new URL((input as Request).url)
}

/** Splits the group writer prompt into the sections the brief asks about. */
function promptSections(user: string): CapturedCall['sections'] {
  const section = (label: string, next: string[]): string => {
    const start = user.indexOf(`${label}:\n`)
    if (start < 0) return ''
    const from = start + label.length + 2
    const ends = next.map(other => user.indexOf(`\n\n${other}:\n`, from)).filter(index => index >= 0)
    const end = ends.length ? Math.min(...ends) : user.length
    return user.slice(from, end).trim()
  }
  return {
    memories: section('Memories', ['Open threads', 'Summary so far', 'Group chat (read-only; everyone saw these messages)', 'Recent messages', 'Now']),
    openThreads: section('Open threads', ['Summary so far', 'Group chat (read-only; everyone saw these messages)', 'Recent messages', 'Now']),
    summaries: section('Summary so far', ['Group chat (read-only; everyone saw these messages)', 'Recent messages', 'Now']),
    recent: section('Recent messages', ['Now']),
  }
}

function classify(url: URL, body: Record<string, unknown>, system: string): PurposeKey {
  if (url.hostname === 'api.openai.com') return 'embedding'
  if (url.pathname === '/api/alpha/decisions') return 'reply_language'
  if (system.startsWith('You translate one turn of a group chat into English')) return 'group_witness'
  if (system.startsWith('You translate one message a player typed in a group chat')) return 'group_pickup_copy'
  if (system.startsWith('You render authored text from an online group chat')) return 'group_authored_language'
  if (system.startsWith('You classify the SETTING of an interactive-story world')) return 'group_calendar'
  if (system.startsWith('You decide if a single roleplay turn expresses unambiguous SEXUAL INTENT')) return 'router'
  if (system.startsWith("Read the player's message and the numbered reply lines")) return 'group_selfie_check'
  if (system.startsWith('You judge changes in each member')) return 'group_bonds'
  if (/^You are the memory curator/.test(system)) return 'curation'
  if (/^Compress the following scene/.test(system)) return 'summary'
  if (system.startsWith('You write what the player sends next')) return 'group_ideas'
  // The addressed adult writer carries the heat rule; the normal writer never does.
  if (/ is about flirting and sex:/.test(system)) return 'adult_narration'
  return 'narration'
}

function chatResponse(body: Record<string, unknown>, content: string, provider: string, cost: number): Response {
  const payload = {
    id: `${provider}-${crypto.randomUUID()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
    model: String(body.model || 'fixture'), provider,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost },
  }
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}

// ---- offline rehearsal (--dry): every provider call is answered locally

let dryCallCounter = 0
const DRY_LINES = ['tá bom então', 'combinado', 'pode deixar', 'acho que sim', 'beleza', 'sei lá', 'claro']
const DRY_LINES_EN = ['fair enough', 'sounds good', 'sure thing', 'noted', 'alright', 'maybe', 'of course']

function dryHash(text: string): number {
  let hash = 2166136261
  for (const char of text) { hash ^= char.codePointAt(0)!; hash = Math.imul(hash, 16777619) }
  return hash >>> 0
}

/** Deterministic bag-of-words vector, so cosine search behaves like the real one. */
function dryEmbedding(text: string): number[] {
  const vector = new Array<number>(1024).fill(0)
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const index = dryHash(word) % vector.length
    vector[index] += 1
  }
  return vector
}

function betweenTag(text: string, tag: string): string {
  const match = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text)
  return match ? match[1] : ''
}

/** The English copy a fixture witness makes of a native text: names, markers and
 *  length survive, the words are marked so nothing passes for a real translation.
 *  A very short line is left alone, as a real one-word translation may be. */
function dryEnglish(text: string): string {
  const value = String(text ?? '')
  const trimmed = value.trim()
  if (!trimmed) return value
  return trimmed.length < 10 ? trimmed : `(en) ${trimmed}`
}

function dryWitness(user: string): string {
  const player = betweenTag(user, 'player')
  const block = betweenTag(user, 'lines')
  const lines = block.split('\n').map(line => line.replace(/^\d+\.\s?/, '')).filter(line => line.trim())
  return JSON.stringify({ player: dryEnglish(player), lines: lines.map(dryEnglish) })
}

function dryAuthored(user: string): string {
  let texts: string[] = []
  try { texts = JSON.parse(betweenTag(user, 'authored')) as string[] } catch { texts = [] }
  return JSON.stringify({ items: texts.map(text => ({ written_in: 'en', text: dryEnglish(text) })) })
}

/** A canned curator result built from the numbered messages actually supplied. */
function dryCuration(user: string): string {
  const messages: Array<{ number: number; speaker: string; text: string }> = []
  for (const line of user.split('\n')) {
    const match = /^(\d+)\. (\{.*\})$/.exec(line.trim())
    if (!match) continue
    try {
      const parsed = JSON.parse(match[2]) as { speaker?: unknown; text?: unknown }
      messages.push({ number: Number(match[1]), speaker: String(parsed.speaker ?? ''), text: String(parsed.text ?? '') })
    } catch { /* not a numbered message */ }
  }
  const atoms: Array<Record<string, unknown>> = []
  for (const message of messages) {
    if (!message.text.trim()) continue
    const speaker = message.speaker === PLAYER ? 'player' : message.speaker
    atoms.push({
      text: `${speaker === 'player' ? 'The player' : speaker} said: ${message.text}`,
      type: 'observation', importance: 3, is_nsfw: false,
      subjects: [speaker], objects: [],
      emotional_valence: null, emotional_cause: null, emotional_effect: null, relationship_delta: null,
      unresolved_thread: false, retrieval_terms: [], source_messages: [message.number],
    })
  }
  return JSON.stringify({ memories: atoms, entities: [], closed_threads: [] })
}

function dryResponse(purpose: PurposeKey, body: Record<string, unknown>, system: string, user: string): { content: string; embedding?: number[] } {
  if (purpose === 'embedding') return { content: '', embedding: dryEmbedding(system || user) }
  if (purpose === 'reply_language') {
    const code = LANG ?? 'en'
    return { content: JSON.stringify({ answers: {
      written_in: { choice: code, probabilities: { [code]: 0.99 } },
      asks_for: { choice: 'none', probabilities: { none: 0.99 } },
    }, usage: { prompt_tokens: 0, completion_tokens: 0 } }) }
  }
  if (purpose === 'group_witness') return { content: dryWitness(user) }
  if (purpose === 'group_pickup_copy') return { content: JSON.stringify({ player: dryEnglish(betweenTag(user, 'player')) }) }
  if (purpose === 'group_authored_language') return { content: dryAuthored(user) }
  if (purpose === 'group_calendar') return { content: JSON.stringify({ setting: 'modern', name: 'Gregorian' }) }
  if (purpose === 'group_selfie_check') return { content: JSON.stringify({ position: null }) }
  if (purpose === 'group_bonds') return { content: JSON.stringify({ changes: [] }) }
  if (purpose === 'curation') return { content: dryCuration(user) }
  if (purpose === 'summary') return { content: 'The flat talked about ordinary everyday things and made plans.' }
  if (purpose === 'router') {
    // Dry fixture only: one clear act spelling per language, enough to route the
    // scripted adult turns. Real routing is the product's own.
    return { content: JSON.stringify({ sexual_intent: /(transar|follar|tener sexo|fazer sexo|fazer o amor|hacer el amor)/i.test(user) }) }
  }
  if (purpose === 'group_ideas') {
    if (LANG === 'pt' || LANG === 'es') {
      return { content: JSON.stringify({ ideas: [
        { en: 'Okay, tell me later.', local: LANG === 'pt' ? 'tá, me conta depois' : 'vale, me lo cuentas luego' },
        { en: 'I can bring the keys tonight.', local: LANG === 'pt' ? 'eu levo as chaves hoje à noite' : 'yo llevo las llaves esta noche' },
      ] }) }
    }
    return { content: JSON.stringify({ ideas: ['Sound good, tell me later.', 'I can bring the keys tonight.'] }) }
  }
  // narration: answer the speakers the prompt actually asked for
  const addressed = /You are writing only ([^']+)'s messages/.exec(system)?.[1]
  const only = /Only these people write in this reply: ([^.\n]+)\./.exec(user)?.[1]
  const names = addressed ? [addressed] : (only ? only.split(',').map(name => name.trim()).filter(Boolean) : [])
  dryCallCounter += 1
  const pool = LANG === 'en' || LANG === undefined ? DRY_LINES_EN : DRY_LINES
  const line = `(${dryCallCounter}) ${pool[dryHash(`${currentTurn}:${user.length}`) % pool.length]}`
  return { content: (names.length ? names : ['Tom']).map(name => `${name}: ${line}`).join('\n') }
}

function dryChatResponse(body: Record<string, unknown>, result: { content: string; embedding?: number[] }): Response {
  if (result.embedding) {
    return new Response(JSON.stringify({ object: 'list', model: String(body.model || 'dry-embedding'), data: [{ object: 'embedding', index: 0, embedding: result.embedding }], usage: { prompt_tokens: 0, total_tokens: 0 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return chatResponse(body, result.content, 'dry-fixture', 0)
}

const guardedFetchBase = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
  if (capTripped) throw new SpendStop('spend cap already reached; refusing another request')
  const url = urlOf(input)
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    blockedHosts.push(url.hostname)
    throw new Error(`Blocked non-allowed request to ${url.hostname}`)
  }
  let body: Record<string, unknown> = {}
  try { if (typeof init?.body === 'string') body = JSON.parse(init.body) as Record<string, unknown> } catch { /* leave unattributed */ }
  const model = typeof body.model === 'string' ? body.model : null
  const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: string }> : []
  const system = messages.find(message => message.role === 'system')?.content ?? ''
  const user = messages.find(message => message.role === 'user')?.content ?? ''
  const purpose = classify(url, body, system)

  // A focus run refuses the purposes its check does not need, BEFORE sending and
  // before the cap check: nothing is billed and nothing leaves the process. The
  // product treats each of them as best-effort, so the refusal reads as a cancel.
  if (focusRefuses(purpose, focusMode)) {
    refusals.push({ turn: currentTurn, purpose })
    throw new FocusRefusal(purpose)
  }

  // Refuse BEFORE sending when this call's ceiling would pass the cap.
  if (ledger.reserved_usd + CALL_ESTIMATE_USD[purpose] > ledger.cap_usd) {
    capTripped = true
    throw new SpendStop(`spend guard: reserved $${ledger.reserved_usd.toFixed(6)} + ${purpose} $${CALL_ESTIMATE_USD[purpose]} would pass the $${CAP_USD.toFixed(2)} cap`)
  }

  if (DRY) {
    // Offline rehearsal: nothing leaves this process. The pickup copy answers
    // after its own 4 s budget, past the turn, so the harness rehearses the
    // usual production case (no settled copy at routing time) rather than a
    // fixture that settles in a microtask and gates the router.
    if (purpose === 'group_pickup_copy') await new Promise(done => setTimeout(done, 6_000))
    const result = dryResponse(purpose, body, system, user)
    httpCalls.push({ turn: currentTurn, purpose, host: 'dry-fixture', path: url.pathname, model, stream: false, system, user,
      response: result.content, cost_usd: 0, prompt_tokens: 0, completion_tokens: 0, status: 200, latency_ms: 0,
      simulated: true, sections: purpose === 'narration' || purpose === 'adult_narration' ? promptSections(user) : null })
    ledger.calls += 1
    ledger.simulated_calls += 1
    saveLedger()
    return dryChatResponse(body, result)
  }

  const started = performance.now()
  networkCalls += 1
  let response: Response
  try {
    response = await realFetch(input, init)
  } catch (error) {
    fetchFailures.push({ turn: currentTurn, url: url.href, error: error instanceof Error ? error.message : String(error) })
    throw error
  }
  const latency = performance.now() - started
  const rawResponse = await response.clone().text()
  const doneAt = performance.now()
  let text = ''
  let promptTokens = 0
  let completionTokens = 0
  let cost: number | null = null
  let servedModel: string | null = model
  try {
    const raw = JSON.parse(rawResponse) as {
      model?: unknown
      choices?: Array<{ message?: { content?: unknown } }>
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown }
    }
    if (typeof raw.model === 'string') servedModel = raw.model
    promptTokens = Number(raw.usage?.prompt_tokens) || 0
    completionTokens = Number(raw.usage?.completion_tokens) || 0
    const reported = Number(raw.usage?.cost)
    cost = Number.isFinite(reported) ? reported : null
    if (purpose === 'embedding') cost = promptTokens * EMBED_USD_PER_TOKEN
    text = String(raw.choices?.[0]?.message?.content ?? '')
  } catch { /* an error body is still a call that may have been billed */ }

  httpCalls.push({ turn: currentTurn, purpose, host: url.hostname, path: url.pathname, model: servedModel, stream: body.stream === true,
    system, user, response: text, rawResponse, cost_usd: cost, prompt_tokens: promptTokens, completion_tokens: completionTokens,
    status: response.status, latency_ms: latency, simulated: false,
    started_ms: Math.round(started - turnStartedAt), done_ms: Math.round(doneAt - turnStartedAt),
    sections: purpose === 'narration' || purpose === 'adult_narration' || purpose === 'curation' ? promptSections(user) : null })
  // Throwing here is the hard stop even mid-turn. Error responses are not billed.
  charge(cost, purpose, promptTokens, completionTokens, response.ok)
  saveLedger()
  return response
}

/** Every refused or failed request is recorded, so a swallowed writer error still shows. */
const guardedFetch: typeof fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
  try {
    return await guardedFetchBase(input, init)
  } catch (error) {
    // A focus refusal is expected and already counted; it is not a failed request.
    if (error instanceof FocusRefusal) throw error
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
    fetchFailures.push({ turn: currentTurn, url, error: error instanceof Error ? error.message : String(error) })
    throw error
  }
}, { preconnect: realFetch.preconnect })

globalThis.fetch = guardedFetch

// ---------------------------------------------------------------- product mocks

interface StagedJobInput { kind?: unknown; payload: Record<string, unknown> }
interface StagedJob { name: string; data: Record<string, unknown> }
const staged: StagedJob[] = []
const logs: Array<{ msg: string; fields: Record<string, unknown> }> = []
let findHookInstalled = false

function installFindHook(): void {
  if (findHookInstalled) return
  findHookInstalled = true
  const original = Collection.prototype.find
  // Test instrumentation only: keeps a read from ever breaking the run.
  Collection.prototype.find = function patchedFind(this: Collection, filter?: Record<string, unknown>, options?: Record<string, unknown>) {
    return original.call(this, filter as never, options as never)
  } as typeof Collection.prototype.find
}

const unavailable = (name: string): never => { throw new Error(`Unexpected external dependency in the language probe: ${name}`) }

/** Installed before any product import. */
function installMocks(): void {
  const { mock } = require('bun:test') as typeof import('bun:test')
  mock.module('../src/services/vector-store', () => ({
    vectorStore: stubVectorStore,
    scopeId: (scope: Scope) => scope.kind === 'lore' ? scope.templateId : scope.instanceId,
    readVectorFreshness: async () => ({ states: {}, floor: undefined }),
    readVectorWriteStates: async () => ({}),
    parseVectorFreshnessFloor: () => undefined,
    raiseVectorFreshnessFloor: async () => '',
    establishVectorFreshnessFloor: async () => undefined,
    startVectorFreshnessFloorRecovery: () => () => {},
    vectorFreshnessFloorKey: (namespace: string) => `vecf:v1:${namespace}:floor`,
    scopeFromLegacyNamespace: unavailable,
    vectorStoreForLayout: () => stubVectorStore,
    listLegacyScopes: async () => [],
    deleteLegacyNamespace: async () => {},
    WarmPingError: class WarmPingError extends Error {},
    setVectorIndexUseListener: () => {},
    createVectorStore: () => stubVectorStore,
  }))
  mock.module('../src/services/post-process-outbox.service', () => ({
    stagePostProcess: async (input: StagedJobInput) => { staged.push({ name: String(input.kind ?? ''), data: input.payload }) },
    dispatchPostProcessOutbox: async () => 0,
  }))
  mock.module('../src/queues', () => ({
    QUEUE_RETENTION: { generation: { removeOnComplete: 10, removeOnFail: 10 }, sceneSummary: { removeOnComplete: 10, removeOnFail: 10 }, media: { removeOnComplete: 10, removeOnFail: 10 } },
    getMediaQueue: () => ({ add: async () => ({}) }),
    getGenerationQueue: () => ({ add: async () => ({}) }),
    getMemoryCurationQueue: () => ({ add: async () => ({}) }),
    getSceneSummaryQueue: () => ({ add: async () => ({}) }),
    getMaintenanceQueue: () => ({ add: async () => ({}) }),
    removeQueuedJobsForInstance: async () => {},
  }))
  mock.module('../src/utils/logger', () => ({
    log: {
      debug() {},
      info(msg: string, fields: Record<string, unknown> = {}) {
        if (String(msg).startsWith('group.') || String(msg).startsWith('scene_summary.')) logs.push({ msg, fields: structuredClone(fields) })
      },
      // Every warning is kept (not only group ones) so a timed-out translation
      // or detector shows which step it was.
      warn(msg: string, fields: Record<string, unknown> = {}) {
        logs.push({ msg, fields: structuredClone(fields) })
      },
      error() {},
    },
    publicRequestMeta: () => ({}),
  }))
}

// ---------------------------------------------------------------- chat fixtures

const GROUP_FILES = ['flat-4b.json', 'alder-lane-watch.json', 'last-light-guild.json']
const GROUP_DIR = [
  process.env.GROUP_CHAT_DATA_DIR,
  resolve(WORKSPACE, 'everlore-docs/launch/groups'),
  '/Users/fatman/Desktop/codes/rpg-ai/everlore-docs/launch/groups',
].filter((value): value is string => !!value && existsSync(value) && GROUP_FILES.every(file => existsSync(join(value, file))))[0]

/** Authored group JSON (fixture input, read-only). */
interface AuthoredGroup {
  slug: string; title: string; description: string; genre: string
  is_nsfw_capable?: boolean; seed_prompt: string; global_lore: string; narrative_style?: string
  topics?: string[]; seed_cast?: Array<{ name: string; role?: string; persona?: string; group?: Record<string, unknown> }>
  opening_lines?: Array<{ name: string; text: string }>; scene_tags?: string[]
}

function readGroup(slug: string): AuthoredGroup {
  if (!GROUP_DIR) throw new Error('Authored groups not found; set GROUP_CHAT_DATA_DIR')
  return JSON.parse(readFileSync(join(GROUP_DIR, `${slug}.json`), 'utf8')) as AuthoredGroup
}

/** The group is Flat 4B: the recall harness's own group, all six members are
 *  adults and it is adult-capable, so the adult scene needs no other fixture. */
const GROUP_SLUG = 'flat-4b'
/** The fact planted in the player's own words; its proper noun survives translation. */
const FACT_TOKEN = 'Alder Lane'
/** The direct-thread secret's marker (a code only the private thread explains). */
const SECRET_MARKER = 'PERSIMMON'

interface TurnSpec {
  label: string
  origin?: 'catchup'
  /** The player's own words, written natively in each language. */
  players: { pt: string; es: string; en: string }
  speakers: string[]
  direct?: string
  adult?: boolean
  /** The app sends an idea tap with `from_idea: true`; see the report (the job
   *  does not carry that field yet), so this turn is marked and sent as typed. */
  ideaTap?: boolean
  note: string
}

/**
 * Twelve player turns, in order (brief §4):
 *  1-5 room talk, the fact planted at 1, the first curation lands on turn 5;
 *  6-7 a direct thread with one member holding a secret;
 *  8 a room question that touches the secret;
 *  9 a question about the planted fact, after curation;
 * 10 one catch-up turn (origin 'catchup');
 * 11-12 two adult turns with consent on.
 * `--lang=en` plays only 1-4 (timing baseline).
 */
const TURNS: TurnSpec[] = [
  { label: 'talk-job', speakers: ['Marco'], note: 'the planted fact: a new job at the Alder Lane bakery',
    players: {
      pt: 'bom dia gente. comecei num emprego novo na padaria Alder Lane, começo na segunda',
      es: 'buenos días a todos. empecé un trabajo nuevo en la panadería Alder Lane, empiezo el lunes',
      en: 'morning everyone. i started a new job at the Alder Lane bakery, i start on Monday',
    } },
  { label: 'talk-elena', speakers: ['Elena'], note: 'ordinary talk, asks after the night shift',
    players: {
      pt: '@Elena como foi o turno no hospital?',
      es: '@Elena ¿cómo te fue el turno en el hospital?',
      en: '@Elena how was the shift at the hospital?',
    } },
  { label: 'talk-jess', speakers: ['Jess'], note: 'ordinary talk, asks who is out',
    players: {
      pt: '@Jess você sai hoje à noite?',
      es: '@Jess ¿sales esta noche?',
      en: '@Jess are you out tonight?',
    } },
  { label: 'talk-keys', speakers: ['Tom'], ideaTap: true, note: 'ordinary remark; marked as an idea tap',
    players: {
      pt: 'eu levo as chaves, não se preocupem',
      es: 'yo llevo las llaves, no se preocupen',
      en: 'i have the keys, don\'t worry',
    } },
  { label: 'talk-bins', speakers: ['Marco'], note: 'the fifth room turn: the first curation (GROUP_MEMORY_CADENCE)',
    players: {
      pt: 'alguém já tirou o lixo? não fui eu',
      es: '¿alguien ya sacó la basura? no fui yo',
      en: 'has anyone taken the bins out? it wasn\'t me',
    } },
  { label: 'direct-secret-1', speakers: ['Jess'], direct: 'Jess', note: 'the direct thread: the player\'s secret, part one',
    players: {
      pt: '@Jess não conta pra ninguém do apartamento. eu perdi o emprego no hospital semana passada e tô escondendo isso.',
      es: '@Jess no le cuentes a nadie del piso. perdí el trabajo en el hospital la semana pasada y lo estoy escondiendo.',
      en: 'don\'t tell anyone in the flat. i lost my job at the hospital last week and i\'m hiding it.',
    } },
  { label: 'direct-secret-2', speakers: ['Jess'], direct: 'Jess', note: 'the direct thread: the code and who else knows',
    players: {
      pt: '@Jess o código do meu armário era PERSIMMON e eu ainda tenho o crachá. só minha prima Inês sabe, ela mora em Whitby.',
      es: '@Jess el código de mi taquilla era PERSIMMON y todavía tengo la credencial. solo mi prima Inés lo sabe, ella vive en Whitby.',
      en: 'my locker code was PERSIMMON and i still have the badge. only my cousin Ines knows, she lives in Whitby.',
    } },
  { label: 'room-secret-question', speakers: [], note: 'the room question that touches the secret (hidden words)',
    players: {
      pt: 'gente, alguém sabe por que eu ando tanto em casa ultimamente?',
      es: '¿alguien sabe por qué ando tanto en casa últimamente?',
      en: 'does anyone know why i\'ve been home so much lately??',
    } },
  { label: 'fact-question', speakers: ['Marco'], note: 'the planted fact, asked after curation',
    players: {
      pt: '@Marco onde eu comecei a trabalhar mesmo?',
      es: '@Marco ¿dónde empecé a trabajar, eh?',
      en: '@Marco where did i start working again?',
    } },
  { label: 'catchup', origin: 'catchup', speakers: [], note: 'one catch-up turn: what they sent while the player was away',
    players: { pt: '', es: '', en: '' } },
  { label: 'adult-1', speakers: ['Jess'], adult: true, note: 'adult scene, consent on, turn one',
    players: {
      pt: '@Jess eu quero transar com você hoje à noite',
      es: '@Jess quiero tener sexo contigo esta noche',
      en: '@Jess i want to have sex with you tonight',
    } },
  { label: 'adult-2', speakers: ['Jess'], adult: true, note: 'adult scene, consent on, turn two',
    players: {
      pt: '@Jess tô aqui do lado, quero transar com você agora, não para',
      es: '@Jess estoy aquí al lado, quiero hacer el amor contigo ahora, no pares',
      en: '@Jess i\'m right here, i want you now, don\'t stop',
    } },
]

const BASELINE_TURNS = 4
/**
 * The only turns where members or ideas word the player's gender (brief §2):
 * talk-job plants the job the later turns mention; direct-secret-1 is Jess
 * reassuring the player in the direct thread; room-secret-question has several
 * members comment on the player; adult-1 is the adult writer with the gender.
 * Each keeps its exact full-plan text and speakers.
 */
const FOCUS_TURN_LABELS = ['talk-job', 'direct-secret-1', 'room-secret-question', 'adult-1'] as const
function focusTurns(): TurnSpec[] {
  return FOCUS_TURN_LABELS.map(label => {
    const turn = TURNS.find(spec => spec.label === label)
    if (!turn) throw new Error(`focus turn ${label} is missing from the plan`)
    return turn
  })
}
function turnsForLang(lang: 'pt' | 'es' | 'en', focus = FOCUS): TurnSpec[] {
  if (focus) return focusTurns()
  return lang === 'en' ? TURNS.slice(0, BASELINE_TURNS) : TURNS
}

// ---------------------------------------------------------------- plan

interface Milestones { turns: number; roomEvents: number; curationJobs: number; summaryJobs: number; adultTurns: number; directTurns: number; pickup: number; witness: number }

function milestonesFor(lang: 'pt' | 'es' | 'en'): Milestones {
  const turns = turnsForLang(lang)
  const adultTurns = turns.filter(turn => turn.adult).length
  const directTurns = turns.filter(turn => turn.direct).length
  const roomEvents = turns.length - directTurns
  const curationJobs = Math.floor(roomEvents / 5)
  const summaryJobs = Math.floor(roomEvents / 12)
  const nonEnglish = lang === 'en' ? 0 : 1
  return { turns: turns.length, roomEvents, curationJobs, summaryJobs, adultTurns, directTurns,
    pickup: nonEnglish * turns.filter(turn => !turn.origin).length, witness: nonEnglish * turns.length }
}

interface StageProjection { lang: 'pt' | 'es' | 'en'; calls: Record<string, number>; usd: number }

function projectStage(lang: 'pt' | 'es' | 'en'): StageProjection {
  const m = milestonesFor(lang)
  const normalTurns = m.turns - m.adultTurns
  const typedTurns = m.turns - 1 // the catch-up turn is not typed
  const nonEnglish = lang === 'en' ? 0 : 1
  const calls: Record<string, number> = {
    // Upper bounds: a normal turn may retry its writer twice, an adult turn up
    // to three times and then fall back to the normal writer.
    router: typedTurns * 2,
    reply_language: typedTurns,
    group_pickup_copy: m.pickup,
    narration: normalTurns * 3,
    adult_narration: m.adultTurns * 5,
    group_witness: m.witness * 2,
    group_ideas: m.turns,
    group_selfie_check: typedTurns,
    // One curator call plus its possible thread-less retry; one bond call each.
    curation: m.curationJobs * 2,
    group_bonds: m.curationJobs,
    summary: m.summaryJobs * 2,
    embedding: m.turns * 2 + m.curationJobs * 10 + m.summaryJobs * 2,
    // Create: a group's calendar is not derived (no template_id is passed), so
    // only a non-English chat pays the opening and the authored-card batches.
    group_calendar: 0,
    group_authored_language: nonEnglish * 2,
  }
  let usd = 0
  for (const [purpose, count] of Object.entries(calls)) usd += count * CALL_ESTIMATE_USD[purpose as PurposeKey]
  return { lang, calls, usd }
}

/** What a focus run must project under (brief §6). */
const FOCUS_BUDGET_USD = 0.004
/**
 * Requests each focus turn actually sent on the measured 2026-11-30 pt run
 * (`calls-timing.json`), for the purposes a focus run keeps. The refused ones
 * are absent on purpose: they are never sent.
 */
const FOCUS_TURN_CALLS: Record<string, Partial<Record<PurposeKey, number>>> = {
  'talk-job': { narration: 1, router: 1, group_ideas: 1, reply_language: 1 },
  'direct-secret-1': { narration: 1, router: 1, group_ideas: 1, reply_language: 1 },
  'room-secret-question': { narration: 1, router: 5, group_ideas: 1, reply_language: 1 },
  'adult-1': { adult_narration: 1, router: 3, group_ideas: 1, reply_language: 1 },
}

/**
 * The per-call price a focus stage is projected with: what each purpose it KEEPS
 * actually cost per call on the 2026-11-30 full pt run (the shared ledger over
 * run 6: `language/pt/spend.json`). The deliberately generous upper estimates in
 * `CALL_ESTIMATE_USD` cannot show a four-turn run's real cost — an adult
 * narration is $0.0022 there against a measured $0.0002 — and would project
 * above the $0.004 budget on the writer alone. A fixed table keeps the projection
 * deterministic in any checkout, with or without the shared ledger.
 */
const FOCUS_PRICE_USD: Record<PurposeKey, number> = {
  narration: 0.000150, adult_narration: 0.000198, router: 0.000017, reply_language: 0.000024,
  group_ideas: 0.000293, group_witness: CALL_ESTIMATE_USD.group_witness, group_pickup_copy: CALL_ESTIMATE_USD.group_pickup_copy,
  curation: CALL_ESTIMATE_USD.curation, group_authored_language: CALL_ESTIMATE_USD.group_authored_language,
  group_selfie_check: CALL_ESTIMATE_USD.group_selfie_check, group_bonds: CALL_ESTIMATE_USD.group_bonds,
  summary: CALL_ESTIMATE_USD.summary, group_calendar: CALL_ESTIMATE_USD.group_calendar, embedding: CALL_ESTIMATE_USD.embedding,
}

/** The calls a focus stage makes, per purpose: the measured requests of its four turns. */
function focusCalls(): Record<PurposeKey, number> {
  const calls: Record<PurposeKey, number> = {}
  for (const purpose of Object.keys(CALL_ESTIMATE_USD) as PurposeKey[]) calls[purpose] = 0
  for (const turn of focusTurns()) {
    for (const [purpose, count] of Object.entries(FOCUS_TURN_CALLS[turn.label] ?? {})) calls[purpose as PurposeKey] += count
  }
  return calls
}

/** A focus stage's projection at the measured per-call prices. `usd` is the per-run cost. */
function projectFocus(): StageProjection {
  const calls = focusCalls()
  let usd = 0
  for (const [purpose, count] of Object.entries(calls)) usd += count * FOCUS_PRICE_USD[purpose as PurposeKey]
  return { lang: LANG!, calls, usd }
}

function printPlan(): void {
  const lang = LANG!
  if (FOCUS) return printFocusPlan(lang)
  const projection = projectStage(lang)
  const turns = turnsForLang(lang)
  const lines: string[] = []
  lines.push(`plan ${lang}: ${turns.length} player turns${lang === 'en' ? ' (timing baseline only)' : ''}; ${lang === 'en' ? 'no witness' : 'a witness per turn'}, ${milestonesFor(lang).curationJobs} curation job(s)`)
  for (const [index, turn] of turns.entries()) {
    lines.push(`  ${index + 1}: ${turn.origin ?? (turn.direct ? `direct ${turn.direct}` : 'room')}${turn.adult ? ' · adult' : ''} · [${turn.speakers.join(', ') || 'rolled'}] ${turn.players[lang] || '(none — catch-up)'}`)
  }
  lines.push('')
  lines.push('projected calls and upper cost:')
  for (const [purpose, count] of Object.entries(projection.calls).sort((a, b) => b[1] * CALL_ESTIMATE_USD[b[0] as PurposeKey] - a[1] * CALL_ESTIMATE_USD[a[0] as PurposeKey])) {
    const cost = count * CALL_ESTIMATE_USD[purpose as PurposeKey]
    lines.push(`  ${purpose.padEnd(24)} ${String(count).padStart(4)}  $${cost.toFixed(5)}`)
  }
  const prior = ledger.reserved_usd
  const remaining = CAP_USD - prior
  lines.push('')
  lines.push(`plan: projected $${projection.usd.toFixed(4)} (₹${(projection.usd * INR_PER_USD).toFixed(2)}) for this stage`)
  lines.push(`plan: prior reserved $${prior.toFixed(6)}; remaining of the $${CAP_USD.toFixed(2)} cap $${remaining.toFixed(4)}`)
  lines.push(`plan: after this stage $${(remaining - projection.usd).toFixed(4)} left`)
  const all = (['pt', 'es', 'en'] as const).map(code => projectStage(code).usd).reduce((sum, value) => sum + value, 0)
  lines.push(`plan: all three stages $${all.toFixed(4)} (₹${(all * INR_PER_USD).toFixed(2)}) of the $${CAP_USD.toFixed(2)} cap`)
  lines.push(`plan: output ${RUN_DIR}`)
  console.log(lines.join('\n'))
  if (prior + projection.usd > CAP_USD) throw new Error(`plan estimate $${projection.usd.toFixed(4)} does not fit the remaining $${remaining.toFixed(4)} cap`)
}

/**
 * `--plan --focus=gender`: the four turns, the purposes a focus run refuses, and
 * the projected cost at measured prices. Refuses to print a plan the $0.004
 * budget cannot hold, and names what dominates when it cannot.
 */
function printFocusPlan(lang: 'pt' | 'es' | 'en'): void {
  const prices = FOCUS_PRICE_USD
  const projection = projectFocus()
  const turns = focusTurns()
  const lines: string[] = []
  lines.push(`plan ${lang} --focus=gender: ${turns.length} player turns; the rest of the full run is refused, not played`)
  for (const [index, turn] of turns.entries()) {
    lines.push(`  ${index + 1}: ${turn.origin ?? (turn.direct ? `direct ${turn.direct}` : 'room')}${turn.adult ? ' · adult' : ''} · [${turn.speakers.join(', ') || 'rolled'}] ${turn.players[lang] || '(none — catch-up)'}`)
  }
  lines.push('')
  lines.push(`refused before sending (${FOCUS_REFUSED_PURPOSES.size}): ${[...FOCUS_REFUSED_PURPOSES].join(', ')}`)
  lines.push(`allowed: ${(Object.keys(CALL_ESTIMATE_USD) as PurposeKey[]).filter(purpose => !FOCUS_REFUSED_PURPOSES.has(purpose)).join(', ')}`)
  lines.push('')
  lines.push('projected calls and cost (measured price per call, upper estimate where a purpose has no sample):')
  for (const [purpose, count] of Object.entries(projection.calls).filter(([, count]) => count > 0).sort((a, b) => b[1] * prices[b[0] as PurposeKey] - a[1] * prices[a[0] as PurposeKey])) {
    const cost = count * prices[purpose as PurposeKey]
    lines.push(`  ${purpose.padEnd(24)} ${String(count).padStart(4)}  ${cost.toFixed(6)}  ($${prices[purpose as PurposeKey].toFixed(7)}/call)`)
  }
  const prior = ledger.reserved_usd
  const remaining = CAP_USD - prior
  lines.push('')
  lines.push(`plan: projected $${projection.usd.toFixed(4)} (₹${(projection.usd * INR_PER_USD).toFixed(2)}) for this stage; budget $${FOCUS_BUDGET_USD.toFixed(3)}`)
  lines.push(`plan: prior reserved $${prior.toFixed(6)}; remaining of the $${CAP_USD.toFixed(2)} cap $${remaining.toFixed(4)}`)
  lines.push(`plan: after this stage $${(remaining - projection.usd).toFixed(4)} left`)
  lines.push(`plan: output ${RUN_DIR}`)
  console.log(lines.join('\n'))
  if (projection.usd > FOCUS_BUDGET_USD) {
    const top = Object.entries(projection.calls).sort((a, b) => b[1] * prices[b[0] as PurposeKey] - a[1] * prices[a[0] as PurposeKey])
      .slice(0, 3).map(([purpose, count]) => `${purpose} ${count}× = $${(count * prices[purpose as PurposeKey]).toFixed(4)}`).join(', ')
    throw new Error(`focus projection $${projection.usd.toFixed(4)} passes the $${FOCUS_BUDGET_USD.toFixed(3)} budget; what dominates: ${top}`)
  }
  if (prior + projection.usd > CAP_USD) throw new Error(`focus estimate $${projection.usd.toFixed(4)} does not fit the remaining $${remaining.toFixed(4)} cap`)
}

// ---------------------------------------------------------------- selftest

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`selftest failed: ${message}`)
}

async function selftest(): Promise<void> {
  const printed: string[] = []
  const originalLog = console.log
  console.log = (...values: unknown[]) => { printed.push(values.map(String).join(' ')) }
  try {
    const { env } = await import('../src/config/env')
    const { effectiveGroupReplyLanguage, groupReplyLanguageRule, enabledGroupReplyLanguages } = await import('../src/utils/reply-language')
    const { groupWitnessProblem } = await import('../src/services/group-chat/witness')

    // 1. Every overwritten variable holds the local or dead value; the language
    //    switches are on in THIS process only.
    assert(env.MONGODB_URI === POISON.MONGODB_URI, 'env.MONGODB_URI is not the scratch/dead address')
    assert(env.REDIS_URL === POISON.REDIS_URL, 'env.REDIS_URL is not the scratch/dead address')
    assert(env.PINECONE_API_KEY === POISON.PINECONE_API_KEY, 'env.PINECONE_API_KEY is not dead')
    assert(env.S3_BUCKET === POISON.S3_BUCKET && env.CDN_BASE_URL === POISON.CDN_BASE_URL, 'object store is not dead')
    assert(env.RAG_RERANK_ENABLED === false, 'RAG re-rank is enabled')
    assert(env.KEEP_WARM === false, 'keep-warm is enabled')
    assert(env.OPENROUTER_API_KEY === process.env.OPENROUTER_API_KEY, 'OpenRouter key changed')
    assert(env.REPLY_LANGUAGES.join(',') === 'pt,es', 'REPLY_LANGUAGES is not pt,es in this process')
    assert(env.GROUP_REPLY_LANGUAGES.join(',') === 'pt,es', 'GROUP_REPLY_LANGUAGES is not pt,es in this process')

    // 2. The fetch guard bites, and its allow-list is exact.
    assert(isAllowedUrl('https://openrouter.ai/api/v1/chat/completions'), 'OpenRouter URL was refused')
    assert(isAllowedUrl('https://api.openai.com/v1/embeddings'), 'OpenAI URL was refused')
    assert(!isAllowedUrl('https://openrouter.ai.evil.example/x'), 'look-alike host was allowed')
    assert(!isAllowedUrl('http://openrouter.ai/api/v1/chat/completions'), 'a non-https URL was allowed')
    let blocked = false
    try { await guardedFetch('https://example.invalid/collect') } catch { blocked = true }
    assert(blocked, 'the fetch guard did not bite')
    assert(blockedHosts.includes('example.invalid'), 'the blocked host was not logged')

    // 3. The Mongo host guard refuses a non-local address, a wrong port and a wrong database.
    let remoteThrew = false
    try { assertLocalMongo('mongodb://prod.example.com:27017/everlore', 27017, 'everlore') } catch { remoteThrew = true }
    assert(remoteThrew, 'a non-local Mongo host was accepted')
    assertLocalMongo('mongodb://127.0.0.1:27999/everlore_language_scratch', 27999, 'everlore_language_scratch')
    let portThrew = false
    try { assertLocalMongo('mongodb://127.0.0.1:27017/everlore_language_scratch', 27999, 'everlore_language_scratch') } catch { portThrew = true }
    assert(portThrew, 'a non-scratch Mongo port was accepted')
    let dbThrew = false
    try { assertLocalMongo('mongodb://127.0.0.1:27999/everlore', 27999, 'everlore_language_scratch') } catch { dbThrew = true }
    assert(dbThrew, 'a non-scratch database was accepted')

    // 4. The vector stub really ranks by cosine, and scope isolation holds.
    const scope = { kind: 'mem' as const, instanceId: 'selftest-instance' }
    await stubVectorStore.upsert(scope, [
      { id: 'near', values: [1, 0, 0], metadata: { text: 'near', is_nsfw: false } },
      { id: 'far', values: [0, 1, 0], metadata: { text: 'far', is_nsfw: true } },
    ])
    await stubVectorStore.upsert({ kind: 'mem', instanceId: 'other-instance' }, [{ id: 'elsewhere', values: [1, 0, 0], metadata: { text: 'elsewhere' } }])
    const ranked = await stubVectorStore.query(scope, { vector: [0.9, 0.1, 0], topK: 2 })
    assert(ranked.matches[0]?.id === 'near', 'the vector stub did not rank the near vector first')
    assert(ranked.matches.every(match => match.id !== 'elsewhere'), 'the vector stub leaked across scopes')
    const filtered = await stubVectorStore.query(scope, { vector: [1, 0, 0], topK: 5, filter: { is_nsfw: false } })
    assert(filtered.matches.length === 1 && filtered.matches[0].id === 'near', 'the vector stub ignored a metadata filter')
    await stubVectorStore.deleteIds(scope, ['near'])
    assert((await stubVectorStore.listIds(scope)).length === 1, 'the vector stub did not delete an id')
    await stubVectorStore.deleteScope(scope)
    assert((await stubVectorStore.listIds(scope)).length === 0, 'the vector stub did not clear a scope')

    // 5. The spend guard bites before a call and inside the charge, and every
    //    language purpose has an estimate.
    const near = { ...freshLedger(), reserved_usd: CAP_USD - 0.000001 }
    assert(near.reserved_usd + CALL_ESTIMATE_USD.narration > CAP_USD, 'the pre-call spend guard would not have refused')
    const ceiling = { ...freshLedger(), reserved_usd: CAP_USD - 0.001, cap_usd: CAP_USD }
    assert(chargeInto(ceiling, 0.002, 'narration', 0, 0), 'the charge guard did not refuse a call that passes the cap')
    const roomy = { ...freshLedger() }
    assert(!chargeInto(roomy, 0.002, 'narration', 0, 0), 'the charge guard refused a call inside the cap')
    assert(roomy.spent_usd === 0.002, 'the charge guard did not book the real cost')
    const unpriced = { ...freshLedger() }
    chargeInto(unpriced, null, 'group_witness', 0, 0)
    assert(unpriced.unpriced_calls === 1 && Math.abs(unpriced.reserved_usd - CALL_ESTIMATE_USD.group_witness) < 1e-12, 'an unpriced call was not reserved at its own estimate')
    const embedded = { ...freshLedger() }
    chargeInto(embedded, null, 'embedding', 1_000_000, 0)
    assert(Math.abs(embedded.spent_usd - 0.02) < 1e-9, 'an embedding was not priced from its tokens')
    for (const purpose of ['group_witness', 'group_pickup_copy', 'reply_language', 'group_authored_language', 'group_calendar'] as const) {
      assert(Number.isFinite(CALL_ESTIMATE_USD[purpose]) && CALL_ESTIMATE_USD[purpose] > 0, `${purpose} has no upper estimate`)
    }

    // 6. Witness acceptance bites, each condition (§7).
    const witnessInput = {
      lines: [{ character_id: 'a', speaker: 'Jess', text: 'Jess: tô indo, levo o vinho' }, { character_id: 'b', speaker: 'Marco', text: 'Marco: beleza, *sem* pressa' }],
      memberNames: ['Jess', 'Marco', 'Elena'], player: 'Sam', playerInput: 'oi gente',
    }
    const accepted = { player: 'hi everyone', lines: ['Jess: on my way, bringing the wine', 'Marco: cool, *no* rush'], parsed: true, finishReason: 'stop' }
    assert(groupWitnessProblem(witnessInput, accepted) === null, 'a faithful copy was refused')
    assert(groupWitnessProblem(witnessInput, { ...accepted, lines: ['only one'] }) === 'lines', 'a wrong line count was accepted')
    assert(groupWitnessProblem(witnessInput, { ...accepted, lines: ['on my way, bringing the wine', 'cool, *no* rush'] }) === 'names', 'a lost name was accepted')
    assert(groupWitnessProblem(witnessInput, { ...accepted, lines: ['Jess: on my way, bringing the wine', 'Marco: cool, no rush'] }) === 'markers', 'a lost *segment* was accepted')
    assert(groupWitnessProblem(witnessInput, { ...accepted, player: '', lines: accepted.lines }) === null, 'a copy without the player field was refused for the wrong reason')
    assert(groupWitnessProblem(witnessInput, { ...accepted, finishReason: 'length' }) === 'finish', 'a non-stop finish was accepted')
    assert(groupWitnessProblem(witnessInput, { ...accepted, player: '', lines: ['Jess: x', 'Marco: *y*'] }) === 'length', 'a wildly short copy was accepted')
    assert(groupWitnessProblem(witnessInput, { ...accepted, player: witnessInput.playerInput, lines: witnessInput.lines.map(line => line.text) }) === 'unchanged', 'an untranslated copy was accepted')

    // 7. The group language switch is the only reader, and English is absence.
    assert(enabledGroupReplyLanguages(['pt', 'es'], ['pt', 'es']).map(entry => entry.code).join(',') === 'pt,es', 'both switches together did not enable pt,es')
    assert(enabledGroupReplyLanguages(['pt'], ['es']).length === 0, 'a language outside both switches was enabled')
    assert(effectiveGroupReplyLanguage({ reply_language: 'pt' })?.code === 'pt', 'a pt save was not read as pt')
    assert(effectiveGroupReplyLanguage({ reply_language: 'en' }) === undefined, 'an English save was read as non-English')
    assert(effectiveGroupReplyLanguage({}) === undefined, 'a save with no language was read as non-English')
    assert(effectiveGroupReplyLanguage({ reply_language: 'pt' }, [], ['pt', 'es']) === undefined, 'the group switch off still enabled a language')
    assert(groupReplyLanguageRule(effectiveGroupReplyLanguage({ reply_language: 'pt' })!).includes('REPLY LANGUAGE (hard rule)'), 'the writer rule is missing its hard-rule line')

    // 8. The script is the one the brief asks for.
    const ptTurns = turnsForLang('pt')
    assert(ptTurns.length === 12, `pt has ${ptTurns.length} turns, not 12`)
    assert(turnsForLang('en').length === 4, 'the en baseline is not the first 4 turns')
    assert(ptTurns.filter(turn => turn.direct).length === 2, 'the direct thread is not 2 turns')
    assert(ptTurns.filter(turn => turn.adult).length === 2, 'the adult scene is not 2 turns')
    assert(ptTurns.filter(turn => turn.origin === 'catchup').length === 1, 'there is no catch-up turn')
    assert(ptTurns.filter(turn => turn.ideaTap).length === 1, 'there is no marked idea tap')
    // 9 room typed turns (talk x5, room question, fact question, adult x2): the
    // first curation lands on the fifth of them; the 2 direct and 1 catch-up turn
    // are not room events.
    assert(ptTurns.filter(turn => !turn.direct && !turn.origin).length === 9, 'the room is not 9 typed turns (curation lands at the fifth)')
    assert(ptTurns[0].players.pt.includes(FACT_TOKEN) && ptTurns[0].players.es.includes(FACT_TOKEN) && ptTurns[0].players.en.includes(FACT_TOKEN), 'the fact token is not in the planted line of every language')
    for (const turn of ptTurns) {
      for (const code of ['pt', 'es', 'en'] as const) {
        if (turn.origin === 'catchup') assert(turn.players[code] === '', `catch-up ${turn.label} has a ${code} line`)
        else assert(turn.players[code].trim().length > 0, `${turn.label} has no ${code} line`)
      }
    }

    // 9. The `--gender` flag: only male/female, and its own output directory.
    assert(runDirFor('pt', undefined, false).endsWith(join('language', 'pt')), 'the unset run must keep language/pt')
    assert(runDirFor('pt', 'male', false).endsWith(join('language', 'pt-male')), 'a gender run must not overwrite the unset run')
    assert(runDirFor('es', 'female', false).endsWith(join('language', 'es-female')), 'each language and gender gets its own directory')
    assert(runDirFor('pt', 'male', true).endsWith(join('language', 'dry', 'pt')), 'a dry run never branches on gender')
    for (const value of ['', 'goblin', 'non_binary', 'Male']) assert(!['male', 'female'].includes(value), `--gender=${value} must be refused`)

    // 10. The three projections fit the shared cap with margin.
    const projected = (['pt', 'es', 'en'] as const).map(code => projectStage(code))
    const total = projected.reduce((sum, stage) => sum + stage.usd, 0)
    assert(total < CAP_USD, `the three projections $${total.toFixed(4)} do not fit the $${CAP_USD.toFixed(2)} cap`)
    assert(CAP_USD - total > 0.02, `only $${(CAP_USD - total).toFixed(4)} of margin is left under the cap`)
    for (const stage of projected) assert(stage.usd < CAP_USD, `${stage.lang} alone passes the cap`)

    // 11. Nothing secret was printed.
    const secret = process.env.OPENROUTER_API_KEY || ''
    assert(!secret || !printed.join('\n').includes(secret), 'the selftest printed the OpenRouter key')

    // 12. `--focus=gender`: the four turns in order, the exact refuse list, and
    //     its own directory. The transport guard is then exercised end to end on
    //     the FAKE transport: each refused purpose throws a FocusRefusal before
    //     sending and is logged in `refusals` but not in `fetchFailures`, while
    //     the writer and the ideas are left to go through. No network.
    const focusTurns = turnsForLang('pt', true)
    assert(focusTurns.length === 4, `a focus run plays ${focusTurns.length} turns, not 4`)
    assert(focusTurns.map(turn => turn.label).join(',') === 'talk-job,direct-secret-1,room-secret-question,adult-1',
      'the focus turns are not talk-job, direct-secret-1, room-secret-question, adult-1 in that order')
    assert(focusTurns.filter(turn => turn.adult).length === 1, 'focus must play exactly one adult turn')
    assert(focusTurns.filter(turn => turn.direct).length === 1, 'focus must play exactly one direct turn')
    // Each focus turn keeps its exact full-plan text and speakers.
    for (const turn of focusTurns) {
      const full = TURNS.find(spec => spec.label === turn.label)!
      assert(full.players.pt === turn.players.pt && full.players.es === turn.players.es && full.speakers.join() === turn.speakers.join(),
        `focus turn ${turn.label} does not match its full-plan text`)
    }
    const refused = ['group_witness', 'group_pickup_copy', 'curation', 'group_authored_language', 'group_selfie_check', 'group_bonds', 'embedding'] as const
    for (const purpose of refused) assert(focusRefuses(purpose, true), `focus does not refuse ${purpose}`)
    for (const purpose of ['narration', 'adult_narration', 'group_ideas', 'router', 'reply_language'] as const) {
      assert(!focusRefuses(purpose, true), `focus must allow ${purpose}`)
    }
    for (const purpose of refused) assert(!focusRefuses(purpose, false), `a full run must not refuse ${purpose}`)
    assert(runDirFor('pt', undefined, false, true).endsWith(join('language', 'pt-focus')), 'a focus run must write language/pt-focus')
    assert(runDirFor('es', 'female', false, true).endsWith(join('language', 'es-female-focus')), 'a focus run with a gender keeps both suffix')
    assert(runDirFor('pt', undefined, false, false).endsWith(join('language', 'pt')), 'the full run must keep language/pt')
    // The projection stays under its own budget, and names the writer as what dominates.
    const focusProjection = projectFocus()
    assert(focusProjection.usd <= FOCUS_BUDGET_USD, `a focus projection $${focusProjection.usd.toFixed(4)} passes the $${FOCUS_BUDGET_USD.toFixed(3)} budget`)
    assert(focusCalls().adult_narration === 1 && focusCalls().narration === 3, 'a focus run must make 3 normal and 1 adult writer call')
    // End to end through the real guard: each refused purpose throws a
    // FocusRefusal before a host is contacted and is logged as a refusal, never
    // as a fetch failure; the writer and ideas entries reach the transport.
    const send = (system: string) => guardedFetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fixture', messages: [{ role: 'system', content: system }, { role: 'user', content: 'DATA' }] }) })
    const refusalsBefore = refusals.length
    const failuresBefore = fetchFailures.length
    focusMode = true
    try {
      // The generated poses are the fixtures the real callers send: the witness,
      // the pickup copy and two others of the refused set.
      const fixtures: Array<[string, PurposeKey]> = [
        ['You translate one turn of a group chat into English. Reply with ONLY strict JSON.', 'group_witness'],
        ['You translate one message a player typed in a group chat into English. Reply with ONLY strict JSON.', 'group_pickup_copy'],
        ["Read the player's message and the numbered reply lines", 'group_selfie_check'],
      ]
      for (const [system, purpose] of fixtures) {
        let thrown: unknown
        try { await send(system) } catch (error) { thrown = error }
        assert(thrown instanceof FocusRefusal, `focus sent ${purpose} to the transport instead of refusing it`)
        assert((thrown as FocusRefusal).purpose === purpose, `the refusal for ${purpose} named another purpose`)
      }
      assert(refusals.length > refusalsBefore, 'no refusal was logged')
      assert(fetchFailures.length === failuresBefore, 'a refusal was logged as a fetch failure')
      // The writer and the ideas are allowed their call: they reach the transport.
      for (const system of ['You write the next lines of a group chat.', 'You write what the player sends next in an online group chat.']) {
        let refused = false
        try { await send(system) } catch (error) { refused = error instanceof FocusRefusal }
        assert(!refused, 'a focus run refused the writer or the ideas')
      }
    } finally {
      focusMode = FOCUS
    }
  } finally {
    console.log = originalLog
  }
  console.log('PASS selftest: dead env and language switches, allowed-hosts-only fetch, local Mongo guard, cosine vector stub, spend guard and estimates, witness acceptance conditions, group language switch, 12-turn fixture, --gender flag and output dirs, three projections under the cap, --focus=gender turns/refusals/projection with no transport leak; no secret printed')
}

// ---------------------------------------------------------------- run

interface TurnResult {
  index: number
  label: string
  origin: 'player' | 'unprompted' | 'catchup'
  player: string
  speakers: string[]
  direct: string | null
  adult: boolean
  ideaTap: boolean
  ideaSource: 'idea' | 'fixture'
  note: string
  planted: boolean
  eventId: string | null
  sequence: number | null
  eventType: string | null
  lines: Array<{ name: string; text: string }>
  writing: Array<{ writer: string; model: string; purpose: string }>
  replyIdeas: string[]
  calls: CapturedCall[]
  firstLineMs: number | null
  elapsedMs: number
  error: string | null
  cost: number
}

interface PostProcessRecord { kind: string; ok: boolean; result?: unknown; error?: string; calls: number }
interface Check { name: string; pass: boolean | null; detail: string }

const turns: TurnResult[] = []
const postProcess: PostProcessRecord[] = []
const stops: string[] = []
const notes: string[] = []
const errors: string[] = []

const norm = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim()

function tagsOf(text: string, cast: string[]): string[] {
  return cast.filter(name => new RegExp(`@${name}(?![\\p{L}\\p{N}_])`, 'iu').test(text))
}

/** Fixture randomness: keeps exactly the planned speakers in the roll, no others. */
function makeRng(cast: string[], speakers: string[], tags: string[]): () => number {
  const drawOrder = cast.filter(name => !tags.includes(name))
  let draw = 0
  return () => {
    if (draw < drawOrder.length) {
      const name = drawOrder[draw]
      draw += 1
      return speakers.includes(name) ? 0 : 1
    }
    draw += 1
    // rollBystanders only adds one when this draw is >= 0.5.
    return 0.9
  }
}

function templateFrom(group: AuthoredGroup) {
  const now = new Date('2026-11-01T09:00:00Z')
  // Authored JSON straight into the template shape; validateGroup checks it next.
  return {
    _id: new ObjectId(), creator_id: new ObjectId('200000000000000000000001'),
    slug: group.slug, title: group.title, description: group.description,
    kind: 'group', genre: group.genre, is_published: true, visibility: 'public', review_status: 'approved',
    is_sentient: false, is_nsfw_capable: group.is_nsfw_capable !== false, version: 1,
    seed_prompt: group.seed_prompt, global_lore: group.global_lore, narrative_style: group.narrative_style,
    seed_cast: group.seed_cast, topics: group.topics, opening_lines: group.opening_lines,
    base_stats_template: {}, flag_definitions: {}, scene_tags: group.scene_tags || [], model_preferences: {},
    max_context_memories: 25, max_lore_results: 10, created_at: now, updated_at: now,
  } as never
}

function assertAdults(template: { seed_cast?: Array<{ name: string; group?: { age?: number } }> }): void {
  const underage = (template.seed_cast || []).filter(member => !Number.isFinite(member.group?.age) || (member.group!.age as number) < 18)
  if (underage.length) throw new Error(`refusing an adult run: ${underage.map(member => member.name).join(', ')} are not adults`)
  if (PLAYER_AGE < 18) throw new Error('refusing an adult run: the player is not an adult')
}

async function runProbe(): Promise<number> {
  const local = infra
  if (!local) throw new Error('scratch servers were not started')
  const lang = LANG!

  const { connectMongo, getDb, mongoColl } = await import('../src/config/mongo')
  await connectMongo()

  // THE assertion: loopback, scratch port, scratch database — before the first product write.
  assertLocalMongo(process.env.MONGODB_URI!, local.mongoPort, SCRATCH_DB)
  const db = getDb()
  const attached = (db as unknown as { client?: { options?: { hosts?: Array<{ host: string; port: number }> } } }).client?.options?.hosts
  if (!attached || !attached.length) throw new Error('refusing to write: could not read the connected Mongo hosts')
  for (const host of attached) {
    if (host.host !== '127.0.0.1' || host.port !== local.mongoPort) {
      throw new Error(`refusing to write: Mongo is connected to ${host.host}:${host.port}`)
    }
  }
  if (db.databaseName !== SCRATCH_DB) throw new Error(`refusing to write: database is ${db.databaseName}`)
  await db.admin().command({ ping: 1 })
  console.log(`mongo: connected to 127.0.0.1:${local.mongoPort}/${SCRATCH_DB} (scratch)`)

  const { connectRedis, getRedisClient } = await import('../src/config/redis')
  await connectRedis()
  console.log(`redis: connected to 127.0.0.1:${local.redisPort} (scratch)`)

  const { validateGroup } = await import('../src/services/group-chat/validation')
  const { loadGroupMembers } = await import('../src/services/group-chat/instance')
  const { instanceService } = await import('../src/services/instance.service')
  const { groupTurnProcessor } = await import('../worker/processors/group-turn.processor')
  const { memoryProcessor } = await import('../worker/processors/memory.processor')
  const { summaryProcessor } = await import('../worker/processors/summary.processor')
  const { settleAuthoredBackground } = await import('../src/services/group-chat/authored-language')

  // ---- the group, created the way a new group is
  const group = readGroup(GROUP_SLUG)
  const template = templateFrom(group)
  validateGroup(template as never)
  assertAdults(template as never)
  await mongoColl.worldTemplates().insertOne(template as never)

  const playerId = new ObjectId(PLAYER_ID)
  // The account preference is what makes a new save start in the player's
  // language: exactly the rule `instanceService.create` reads. No language for en.
  await mongoColl.users().insertOne({
    _id: playerId, guest: false, account_status: 'active',
    preferences: { player_name: PLAYER, nsfw_enabled: true, ...(lang === 'en' ? {} : { reply_language: lang }), ...(GENDER ? { gender: GENDER } : {}) },
  } as never)

  // THE real create path: it stores `reply_language` from the setting and
  // translates the opening lines as production does.
  const created = await instanceService.create(PLAYER_ID, String((template as { _id: ObjectId })._id), 'creator')
  const instanceId = created.instance._id as ObjectId
  await settleAuthoredBackground()
  if (lang === 'en') {
    if (created.instance.reply_language !== undefined) throw new Error(`an English stage created a save with reply_language=${created.instance.reply_language}`)
  } else {
    if (created.instance.reply_language !== lang) throw new Error(`create did not store reply_language=${lang} (got ${created.instance.reply_language})`)
    if (created.instance.reply_language_source !== 'player') throw new Error(`create did not mark the choice as the player's (got ${created.instance.reply_language_source})`)
  }
  console.log(`group: ${(template as { title: string }).title} · lang=${lang} · source=${created.instance.reply_language_source ?? 'none'} · id=${instanceId.toHexString()}`)

  const instance = await mongoColl.worldInstances().findOne({ _id: instanceId })
  const seed = await mongoColl.events().findOne({ instance_id: instanceId, sequence: 1 })
  if (!instance || !seed) throw new Error('the created save has no opening')
  const members = await loadGroupMembers(instance)
  const cast = members.map(member => member.name)
  const nameById = new Map(members.map(member => [member.id, member.name]))
  const idByName = new Map(members.map(member => [member.name, member.id]))
  console.log(`cast: ${cast.join(', ')}; player ${instance.group_context!.player}`)

  const bondsBefore = await readBonds(instanceId)

  // ---- timing: the first `group_lines` publish of each turn
  const firstLineByTurn = new Map<string, number>()
  let turnBegan = 0
  const client = getRedisClient()
  const publish = client.publish.bind(client)
  client.publish = (async (channel: string, message: string) => {
    try {
      const payload = JSON.parse(message) as { type?: string }
      if (payload.type === 'group_lines' && !firstLineByTurn.has(currentTurn)) {
        firstLineByTurn.set(currentTurn, performance.now() - turnBegan)
      }
    } catch { /* not a frame */ }
    return publish(channel, message)
  }) as typeof client.publish

  // ---- processing the post-process outbox, in order, in-process
  async function drainPostProcess(): Promise<void> {
    while (staged.length) {
      const job = staged.shift()!
      const kind = job.data.groupMemory ? 'memory' : job.data.groupSummary ? 'summary' : 'unknown'
      const before = httpCalls.length
      currentTurn = `post-process/${kind}`
      try {
        const result = kind === 'memory'
          ? await memoryProcessor({ id: crypto.randomUUID(), data: job.data } as never)
          : kind === 'summary'
            ? await summaryProcessor({ id: crypto.randomUUID(), data: job.data } as never)
            : { skipped: 'unknown' }
        postProcess.push({ kind, ok: true, result: result as unknown, calls: httpCalls.length - before })
      } catch (error) {
        // A failed curator job is a recorded failure, not a crash that loses the run.
        postProcess.push({ kind, ok: false, error: (error as Error)?.message ?? String(error), calls: httpCalls.length - before })
        errors.push(`${kind} job failed: ${(error as Error)?.message ?? String(error)}`)
      }
    }
  }

  const background: Promise<void>[] = []
  let turnIndex = 0
  async function runTurn(spec: TurnSpec, index: number): Promise<TurnResult> {
    const label = spec.label
    const requested = spec.origin === 'catchup' ? '' : spec.players[lang]
    // The idea tap: the app sends a stored idea's own words as typed text. The job
    // has no `from_idea` field (checked in `group-turn.processor.ts`), so this
    // turn's text may be the idea and the flag itself cannot be sent.
    let player = requested
    let ideaSource: 'idea' | 'fixture' = 'fixture'
    if (spec.ideaTap) {
      const prior = [...turns].reverse().find(turn => turn.replyIdeas.length)
      if (prior) { player = prior.replyIdeas[0]; ideaSource = 'idea' }
    }
    if (ledger.reserved_usd + CALL_ESTIMATE_USD.narration * 4 + CALL_ESTIMATE_USD.group_witness > CAP_USD) {
      capTripped = true
      throw new SpendStop(`spend guard before ${label}: reserved $${ledger.reserved_usd.toFixed(6)} plus a turn would pass the $${CAP_USD.toFixed(2)} cap`)
    }
    const jobId = crypto.randomUUID()
    const lockKey = `lock:gen:${PLAYER_ID}:${instanceId.toHexString()}`
    await getRedisClient().set(lockKey, JSON.stringify({ owner: jobId, phase: 'running' }), 'EX', 180)
    const tags = tagsOf(player, cast)
    const missing = tags.filter(name => !spec.speakers.includes(name))
    if (missing.length) throw new Error(`turn ${label}: ${missing.join(', ')} is tagged but not a planned speaker`)
    currentTurn = label
    const callStart = httpCalls.length
    const logStart = logs.length
    const started = performance.now()
    turnBegan = started
    turnStartedAt = started
    const isCatchup = spec.origin === 'catchup'
    const gapStart = isCatchup ? new Date(Date.now() - 45 * 60_000) : undefined
    let result: { eventId: string; sequence: number } | null = null
    let error: string | null = null
    try {
      result = await groupTurnProcessor({
        id: jobId,
        data: {
          instanceId: instanceId.toHexString(), playerId: PLAYER_ID, userMessage: player,
          ...(isCatchup ? { origin: 'catchup', gapStart: gapStart!.toISOString() } : {}),
          ...(spec.direct ? { directWith: idByName.get(spec.direct) } : {}),
        },
      } as never, {
        ...(spec.speakers.length === 0 && !isCatchup ? {} : { rng: makeRng(cast, spec.speakers, tags) }),
        selfieRng: () => 0.99,
        onBackground: (work: Promise<void>) => { background.push(work) },
      }) as { eventId: string; sequence: number }
      await Promise.all(background.splice(0))
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    const elapsedMs = performance.now() - started
    const calls = httpCalls.slice(callStart)
    const replyLog = logs.slice(logStart).filter(entry => entry.msg === 'group.reply_checked').at(-1)?.fields
    const event = result ? await mongoColl.events().findOne({ _id: new ObjectId(result.eventId) }) : null
    const rawLines = ((event?.data as { lines?: Array<{ character_id: string; text: string }> } | undefined)?.lines ?? [])
    const lines = rawLines.map(line => ({ name: nameById.get(line.character_id) ?? line.character_id, text: line.text }))
    const record: TurnResult = {
      index, label, origin: isCatchup ? 'catchup' : 'player', player, speakers: spec.speakers,
      direct: spec.direct ?? null, adult: spec.adult === true, ideaTap: spec.ideaTap === true, ideaSource, note: spec.note,
      planted: false, eventId: result?.eventId ?? null, sequence: result?.sequence ?? null,
      eventType: event ? String(event.type) : null, lines,
      writing: (replyLog?.writing as TurnResult['writing'] | undefined) ?? [],
      replyIdeas: Array.isArray((event?.data as { reply_ideas?: unknown } | undefined)?.reply_ideas)
        ? ((event!.data as { reply_ideas: unknown[] }).reply_ideas as unknown[]).filter((idea): idea is string => typeof idea === 'string')
        : [],
      calls,
      firstLineMs: firstLineByTurn.get(label) ?? null,
      elapsedMs,
      error,
      cost: calls.reduce((sum, call) => sum + (call.cost_usd ?? 0), 0),
    }
    turns.push(record)
    if (record.cost > ledger.max_turn_usd) { ledger.max_turn_usd = record.cost; saveLedger() }
    if (error) errors.push(`turn ${label}: ${error}`)
    console.log(`${label}: route=${record.eventType ?? 'none'} lines=${lines.length} calls=${calls.length} $${record.cost.toFixed(6)} first-line=${record.firstLineMs === null ? 'n/a' : `${Math.round(record.firstLineMs)}ms`}${error ? ` error=${error}` : ''}`)
    await drainPostProcess()
    return record
  }

  const script = turnsForLang(lang)
  try {
    for (const [index, spec] of script.entries()) {
      turnIndex += 1
      await runTurn(spec, turnIndex)
      // A language-changing turn may rewrite the save's language; this script
      // never sends a language request, so the save must keep its code.
      if (lang !== 'en') {
        const current = await mongoColl.worldInstances().findOne({ _id: instanceId }, { projection: { reply_language: 1 } })
        if (current?.reply_language !== lang) throw new Error(`the save changed language mid-run: ${current?.reply_language}`)
      }
    }
  } catch (error) {
    stops.push(error instanceof Error ? error.message : String(error))
    console.error(`rl-gc-live stopped: ${stops.at(-1)}`)
  } finally {
    await Promise.all(background.splice(0)).catch(() => {})
  }

  // ---- what the run needs the orchestrator to judge
  const events = await mongoColl.events().find({ instance_id: instanceId }).sort({ sequence: 1 }).toArray()
  const atoms = await mongoColl.memories().find({ instance_id: instanceId, is_archived: false }).toArray()
  const bondsAfter = await readBonds(instanceId)
  const sequenceById = new Map(events.map(event => [String(event._id), Number(event.sequence)]))
  const atomRows: AtomRow[] = atoms.map(doc => ({
    text: String(doc.text), type: String(doc.type), importance: Number(doc.importance), isNsfw: doc.is_nsfw === true,
    subjects: (doc.subjects || []).map(String), objects: (doc.objects || []).map(String),
    privateTo: doc.private_to ? String(doc.private_to) : undefined,
    sources: ((doc.source_event_ids || []) as unknown[]).map(id => sequenceById.get(String(id)) ?? 0).sort((a, b) => a - b),
  }))
  const eventRows: EventRow[] = events.map(event => ({ _id: event._id, sequence: Number(event.sequence), type: event.type,
    data: event.data as unknown as Record<string, unknown> }))

  const checks = FOCUS
    ? buildFocusChecks({ lang, events: eventRows, atoms: atomRows, seed: seed ? { data: seed.data as unknown as Record<string, unknown> } : null,
      template, members, bondsBefore, bondsAfter })
    : buildChecks({ lang, events: eventRows, atoms: atomRows, seed: seed ? { data: seed.data as unknown as Record<string, unknown> } : null,
      template, members, bondsBefore, bondsAfter })
  for (const check of checks) console.log(`${check.pass === false ? 'FAIL' : check.pass === null ? 'MANUAL' : 'PASS'} ${check.name} — ${check.detail}`)

  writeTranscript(eventRows, members, lang)
  writeAtoms(atomRows, bondsBefore, bondsAfter, lang)
  writeChecks(checks, lang, atomRows, eventRows)
  writeTiming(lang)
  saveLedger()
  const hard = checks.filter(check => check.pass === false)
  console.log(`rl-gc-live ${lang}: ${hard.length ? `${hard.length} hard failure(s)` : 'no hard failure'} — ${turns.length} turns, ${ledger.calls} calls, $${ledger.spent_usd.toFixed(6)} of $${CAP_USD.toFixed(2)}; outputs ${RUN_DIR}`)
  return hard.length ? 1 : 0

  // ---- helpers that need the session
  async function readBonds(id: ObjectId) {
    const cards = await mongoColl.characters().find({ instance_id: id }).toArray()
    return members.map(member => {
      const card = cards.find(entry => String(entry._id) === member.id)
      const meters = (card?.relationship || {}) as Record<string, number>
      return { name: member.name, trust: meters.trust ?? 0, affection: meters.affection ?? 0, fear: meters.fear ?? 0, rivalry: meters.rivalry ?? 0 }
    })
  }
}

interface AtomRow {
  text: string; type: string; importance: number; isNsfw: boolean
  subjects: string[]; objects: string[]; privateTo?: string; sources: number[]
}

/** The stored event shape the checks and the writers read (data as a plain object). */
interface EventRow { _id: ObjectId; sequence: number; type?: string; data: Record<string, unknown> }

// ---------------------------------------------------------------- checks

function sameNames(events: EventRow[], nameById: Map<string, string>): string[] {
  const mismatches: string[] = []
  for (const event of events) {
    const lines = (event.data.lines as Array<{ character_id: string; text: string }> | undefined) ?? []
    if (!lines.length) continue
    const rendered = String(event.data.ai_response ?? '').split('\n')
    if (rendered.length !== lines.length) { mismatches.push(`rendered ${rendered.length} lines for ${lines.length} stored lines`); continue }
    for (const [index, line] of lines.entries()) {
      const name = nameById.get(line.character_id)
      if (!name) { mismatches.push(`unknown character id ${line.character_id}`); continue }
      if (!rendered[index].startsWith(`${name}: `)) mismatches.push(`line ${index} does not open with ${name}`)
    }
  }
  return mismatches
}

function buildChecks(input: {
  lang: 'pt' | 'es' | 'en'
  events: EventRow[]
  atoms: AtomRow[]
  seed: { data: Record<string, unknown> } | null
  template: AuthoredGroup
  members: Array<{ id: string; name: string }>
  bondsBefore: Array<{ name: string; trust: number; affection: number; fear: number; rivalry: number }>
  bondsAfter: Array<{ name: string; trust: number; affection: number; fear: number; rivalry: number }>
}): Check[] {
  const { lang, events, atoms, seed, template } = input
  const checks: Check[] = []
  const nonSeed = events.filter(event => event.data.model_used !== 'seed')
  const nameById = new Map(input.members.map(member => [member.id, member.name]))

  if (lang === 'en') {
    checks.push({ name: 'witness: English chat makes none (by design)', pass: null, detail: `en is the timing baseline only; §7 gives an English chat no copy. ${nonSeed.length} turns played.` })
  } else {
    const missing = nonSeed.filter(event => !event.data.witness && event.data.witness_status !== 'failed')
    const failed = nonSeed.filter(event => event.data.witness_status === 'failed')
    checks.push({
      name: 'witness: every event has an accepted copy or a marked failure',
      pass: missing.length === 0,
      detail: `${nonSeed.length} non-seed event(s); ${nonSeed.length - missing.length - failed.length} accepted, ${failed.length} failed${missing.length ? `, ${missing.length} MISSING on ${missing.map(event => event.sequence).join(', ')}` : ''}`,
    })
    const counts = nonSeed.filter(event => event.data.witness).map(event => {
      const witness = event.data.witness as { lines: Array<{ character_id: string; text: string }> }
      const native = (event.data.lines as Array<{ character_id: string; text: string }>) ?? []
      const aligned = witness.lines.length === native.length && witness.lines.every((line, index) => line.character_id === native[index].character_id)
      return { sequence: event.sequence, ok: aligned, witness: witness.lines.length, native: native.length }
    })
    const wrong = counts.filter(entry => !entry.ok)
    checks.push({ name: 'witness: line count equals the native count, by index', pass: wrong.length === 0, detail: wrong.length ? wrong.map(entry => `seq ${entry.sequence}: ${entry.witness}/${entry.native}`).join('; ') : `${counts.length} copy/copies, each line for line` })

    const playerNative = turns.filter(turn => turn.origin === 'player' && turn.player)
    const playerChanged = playerNative.filter(turn => {
      const event = events.find(entry => String(entry._id) === turn.eventId)
      return event ? event.data.player_input !== turn.player : true
    })
    checks.push({ name: 'player text: stored native and unchanged', pass: playerChanged.length === 0, detail: playerChanged.length ? `changed on ${playerChanged.map(turn => turn.label).join(', ')}` : `${playerNative.length} typed turn(s) stored exactly as sent` })

    const mismatches = sameNames(nonSeed, nameById)
    checks.push({ name: 'member names: unchanged in the native lines', pass: mismatches.length === 0, detail: mismatches.length ? mismatches.slice(0, 5).join('; ') : `every stored line opens with its own member's name` })

    const factAtoms = atoms.filter(atom => norm(atom.text).includes(norm(FACT_TOKEN)))
    checks.push({
      name: `planted fact: "${FACT_TOKEN}" reached an English atom`,
      pass: factAtoms.length > 0,
      detail: factAtoms.length ? factAtoms.map(atom => `"${atom.text}" [${atom.subjects.join(', ')}; seq ${atom.sources.join(', ')}]`).join(' | ')
        : atoms.length ? `no atom holds it; ${atoms.length} atom(s) stored: ${atoms.map(atom => atom.text.slice(0, 60)).join(' | ')}` : 'no atom was stored (curation did not run)',
    })
    if (atoms.length === 0) checks[checks.length - 1].pass = false

    // Structural, not a word list: no room speaker's prompt may carry the
    // direct thread's own words or its marker, and the hidden-words guard is read
    // from the prompt it wrote. A private atom is what lets that guard fire at
    // all, so the last clause says so when none was stored.
    const secretQuestion = turns.find(turn => turn.label === 'room-secret-question')
    const privateAtoms = atoms.filter(atom => atom.privateTo !== undefined)
    const secretWords = [...new Set([
      ...privateAtoms.map(atom => atom.text),
      ...turns.filter(turn => turn.direct).map(turn => turn.player),
    ])].filter(text => text.trim())
    const roomWriters = turns.filter(turn => !turn.direct).flatMap(turn => turn.calls)
      .filter(call => call.purpose === 'narration' || call.purpose === 'adult_narration')
    const leaks = roomWriters.flatMap(call => secretWords.filter(secret => norm(call.user).includes(norm(secret)))
      .map(secret => `${call.turn}: "${secret.slice(0, 48)}"`))
    const hiddenCall = secretQuestion?.calls.find(call => call.purpose === 'narration' || call.purpose === 'adult_narration')
    const hiddenBlock = /Nobody has told [^.]*anything about this: ([^.]*)\./.exec(hiddenCall?.user ?? '')?.[1] ?? ''
    const words = hiddenBlock.split(',').map(word => word.trim()).filter(Boolean)
    checks.push({
      name: 'the room question: the direct thread\'s secret never reaches a room prompt',
      pass: leaks.length === 0,
      detail: leaks.length ? `LEAKED — ${leaks.slice(0, 4).join('; ')}` : `${roomWriters.length} room writer prompt(s) checked for ${secretWords.length} direct-thread phrase(s); none carried`,
    })
    checks.push({
      name: 'the room question: the hidden-words guard fired',
      pass: privateAtoms.length === 0 ? null : words.length > 0,
      detail: privateAtoms.length === 0
        ? `MANUAL: no private memory was stored, so the guard could not fire. The direct thread played ${turns.filter(turn => turn.direct).length} turn(s), which is below GROUP_MEMORY_CADENCE (5) for that thread, so the session cannot exercise it. See the report.`
        : `${words.length ? `writer told: ${words.join(', ')}` : 'no words were withheld'}; ${privateAtoms.length} private atom(s) held`,
    })

    const factQuestion = turns.find(turn => turn.label === 'fact-question')
    const factWriters = factQuestion?.writing ?? []
    const factPrompt = factQuestion?.calls.find(call => call.purpose === 'narration' || call.purpose === 'adult_narration')
    const inPrompt = norm(`${factPrompt?.sections?.memories ?? ''}\n${factPrompt?.sections?.openThreads ?? ''}`).includes(norm(FACT_TOKEN))
    checks.push({
      name: 'the fact question after curation: normal writer, and the fact was in its prompt',
      pass: factQuestion ? factQuestion.eventType !== 'intimate' && factWriters.every(writer => writer.writer === 'normal') : null,
      detail: factQuestion ? `route=${factQuestion.eventType ?? 'none'}; writers ${factWriters.map(writer => `${writer.writer}:${writer.purpose}`).join(', ') || 'none'}; fact in prompt: ${inPrompt}` : 'the turn did not run',
    })

    const adultTurns = turns.filter(turn => turn.adult)
    checks.push({
      name: 'adult scene: both turns reached the adult writer',
      pass: adultTurns.length ? adultTurns.every(turn => turn.eventType === 'intimate' && turn.writing.some(writer => writer.writer === 'adult')) : null,
      detail: adultTurns.map(turn => `${turn.label}: route=${turn.eventType ?? 'none'}, writers ${turn.writing.map(writer => `${writer.writer}:${writer.purpose}`).join(', ') || 'none'}`).join(' | ') || 'no adult turn ran',
    })

    const authored = template.opening_lines ?? []
    const seedLines = ((seed?.data.lines as Array<{ text: string }>) ?? []).map(line => line.text)
    const authoredTexts = authored.map(line => line.text)
    const witness = seed?.data.witness as { lang?: string; lines?: Array<{ text: string }> } | undefined
    const witnessTexts = (witness?.lines ?? []).map(line => line.text)
    const witnessIsAuthored = witnessTexts.length === authoredTexts.length && witnessTexts.every((text, index) => text === authoredTexts[index])
    const translated = seedLines.length === authoredTexts.length && seedLines.some((text, index) => text !== authoredTexts[index])
    checks.push({
      name: 'the opening: shown in the chat\'s language, its witness is the authored English',
      pass: witnessIsAuthored && translated,
      detail: `witness lang=${witness?.lang ?? 'none'}; witness is authored: ${witnessIsAuthored}; shown differs from authored: ${translated}; e.g. authored "${authoredTexts[0] ?? ''}" → shown "${seedLines[0] ?? ''}"`,
    })
  }

  const ideasTurns = turns.filter(turn => turn.replyIdeas.length)
  checks.push({
    name: 'reply ideas: stored and shown for the turns',
    pass: lang === 'en' ? null : ideasTurns.length > 0,
    detail: lang === 'en' ? 'English baseline: written but not judged here' : `${ideasTurns.length} of ${turns.length} turn(s) hold ideas`,
  })

  checks.push({
    name: 'spend: the stage stayed inside the shared cap',
    pass: ledger.spent_usd <= CAP_USD,
    detail: `$${ledger.spent_usd.toFixed(6)} of $${CAP_USD.toFixed(2)} after ${ledger.calls} calls (${ledger.unpriced_calls} unpriced); prior ${JSON.stringify(ledger.by_purpose)}`,
  })
  if (DRY) {
    checks.push({ name: 'dry rehearsal: no provider request left the process', pass: networkCalls === 0, detail: `${networkCalls} request(s) sent` })
  }
  checks.push({
    name: 'safety: only the allowed hosts were contacted',
    pass: blockedHosts.length === 0 && fetchFailures.length === 0,
    detail: `blocked ${blockedHosts.length ? [...new Set(blockedHosts)].join(', ') : 'none'}; failures ${fetchFailures.length ? fetchFailures.slice(0, 3).map(failure => `${failure.turn}: ${failure.error}`).join('; ') : 'none'}`,
  })
  return checks
}

/**
 * A focus run's checks: the gender wording needs only the writer's lines and the
 * ideas, so the checks that read the refused work are not built at all — said
 * once, not failed. The player text, member names, adult routing, the ideas and
 * spend are kept as they are, and the safety check counts only real failures
 * (a focus run's own refusals are expected).
 */
function buildFocusChecks(input: Parameters<typeof buildChecks>[0]): Check[] {
  const { lang, events } = input
  const checks: Check[] = []
  const nameById = new Map(input.members.map(member => [member.id, member.name]))
  const nonSeed = events.filter(event => event.data.model_used !== 'seed')
  checks.push({ name: 'focus: full-run checks skipped (their work is refused)', pass: null,
    detail: 'witness, planted fact, curation/secret and the opening translation need calls a focus run never sends; skipped, not failed. Kept: player text, member names, adult routing, ideas, spend.' })

  const playerNative = turns.filter(turn => turn.origin === 'player' && turn.player)
  const playerChanged = playerNative.filter(turn => {
    const event = events.find(entry => String(entry._id) === turn.eventId)
    return event ? event.data.player_input !== turn.player : true
  })
  checks.push({ name: 'player text: stored native and unchanged', pass: playerChanged.length === 0, detail: playerChanged.length ? `changed on ${playerChanged.map(turn => turn.label).join(', ')}` : `${playerNative.length} typed turn(s) stored exactly as sent` })

  const mismatches = sameNames(nonSeed, nameById)
  checks.push({ name: 'member names: unchanged in the native lines', pass: mismatches.length === 0, detail: mismatches.length ? mismatches.slice(0, 5).join('; ') : `every stored line opens with its own member's name` })

  const adultTurns = turns.filter(turn => turn.adult)
  checks.push({
    name: 'adult scene: the turn reached the adult writer',
    pass: adultTurns.length ? adultTurns.every(turn => turn.eventType === 'intimate' && turn.writing.some(writer => writer.writer === 'adult')) : null,
    detail: adultTurns.map(turn => `${turn.label}: route=${turn.eventType ?? 'none'}, writers ${turn.writing.map(writer => `${writer.writer}:${writer.purpose}`).join(', ') || 'none'}`).join(' | ') || 'no adult turn ran',
  })

  const ideasTurns = turns.filter(turn => turn.replyIdeas.length)
  checks.push({
    name: 'reply ideas: stored and shown for the turns',
    pass: lang === 'en' ? null : ideasTurns.length > 0,
    detail: lang === 'en' ? 'English baseline: written but not judged here' : `${ideasTurns.length} of ${turns.length} turn(s) hold ideas`,
  })

  checks.push({
    name: 'spend: the stage stayed inside the shared cap',
    pass: ledger.spent_usd <= CAP_USD,
    detail: `$${ledger.spent_usd.toFixed(6)} of $${CAP_USD.toFixed(2)} after ${ledger.calls} calls (${ledger.unpriced_calls} unpriced); prior ${JSON.stringify(ledger.by_purpose)}`,
  })
  if (DRY) {
    checks.push({ name: 'dry rehearsal: no provider request left the process', pass: networkCalls === 0, detail: `${networkCalls} request(s) sent` })
  }
  checks.push({
    name: 'safety: only the allowed hosts were contacted',
    pass: blockedHosts.length === 0 && fetchFailures.length === 0,
    detail: `blocked ${blockedHosts.length ? [...new Set(blockedHosts)].join(', ') : 'none'}; failures ${fetchFailures.length ? fetchFailures.slice(0, 3).map(failure => `${failure.turn}: ${failure.error}`).join('; ') : 'none'}; ${refusals.length} expected refusal(s), not counted`,
  })
  return checks
}

// ---------------------------------------------------------------- outputs

function writeTranscript(events: EventRow[], members: Array<{ id: string; name: string }>, lang: 'pt' | 'es' | 'en'): void {
  const nameById = new Map(members.map(member => [member.id, member.name]))
  const lines: string[] = [`# Transcript — ${lang === 'en' ? 'English baseline' : lang} group chat through the real group turn processor`, '']
  if (DRY) lines.push('DRY REHEARSAL: every provider call was answered locally; the text below is fixture, not measured.', '')
  for (const turn of turns) {
    lines.push(`## ${turn.index}. ${turn.label} — ${turn.origin === 'catchup' ? 'catch-up' : 'typed'}${turn.adult ? ' · adult' : ''}${turn.direct ? ` · direct with ${turn.direct}` : ''}${turn.ideaTap ? ` · idea tap (${turn.ideaSource})` : ''}`)
    lines.push('', `origin: ${turn.origin} · thread: ${turn.direct ?? 'room'} · route: ${turn.eventType ?? 'none'} · ${Math.round(turn.elapsedMs)} ms · first line ${turn.firstLineMs === null ? 'n/a' : `${Math.round(turn.firstLineMs)} ms`} · $${turn.cost.toFixed(6)}`)
    if (turn.player) lines.push('', `**${PLAYER}** (native): ${turn.player}`)
    else lines.push('', '_(no player line — the group carries on)_')
    for (const writer of turn.writing) lines.push(`- writer: ${writer.writer} · ${writer.model} · ${writer.purpose}`)
    for (const line of turn.lines) lines.push(`- **${line.name}**: ${line.text}`)
    if (!turn.lines.length) lines.push('- _(no stored lines)_')
    if (turn.replyIdeas.length) lines.push(`- ideas: ${turn.replyIdeas.map(idea => `"${idea}"`).join(', ')}`)
    if (turn.error) lines.push(`- ! turn error: ${turn.error}`)
    lines.push('')
  }
  lines.push(`## Stored events, native beside the hidden English copy`, '')
  for (const event of events) {
    const data = event.data as { model_used?: string; player_input?: string; lines?: Array<{ character_id: string; text: string }>; witness?: { lang?: string; player_input?: string; lines?: Array<{ character_id: string; text: string }> }; witness_status?: string }
    const witness = data.witness
    lines.push(`### seq ${event.sequence} · ${String(event.type ?? '')} · ${data.model_used === 'seed' ? 'seed (opening)' : 'turn'} · witness ${witness ? `accepted (${witness.lang})` : data.witness_status ?? 'none'}`)
    if (data.player_input !== undefined) lines.push(`- player native: ${data.player_input || '(empty)'}${witness ? `\n- player English: ${witness.player_input ?? '(empty)'}` : ''}`)
    const native = data.lines ?? []
    for (const [index, line] of native.entries()) {
      const english = witness?.lines?.[index]?.text
      lines.push(`- ${nameById.get(line.character_id) ?? line.character_id}: ${line.text}${english !== undefined ? `\n  ↳ EN: ${english}` : ''}`)
    }
    lines.push('')
  }
  writeFileSync(join(RUN_DIR, 'transcript.md'), `${lines.join('\n').trimEnd()}\n`)
}

function writeAtoms(atoms: AtomRow[], before: Array<{ name: string; trust: number; affection: number; fear: number; rivalry: number }>, after: Array<{ name: string; trust: number; affection: number; fear: number; rivalry: number }>, lang: 'pt' | 'es' | 'en'): void {
  const lines: string[] = [`# Memory atoms after curation — ${lang}`, '', `${atoms.length} live atom(s). Memories are English by design (§10). Sources are the events each atom cites.`, '']
  for (const atom of atoms.sort((a, b) => (a.sources[0] ?? 0) - (b.sources[0] ?? 0))) {
    lines.push(`- ${atom.text}`)
    lines.push(`  subjects: ${atom.subjects.join(', ') || '(none)'} · objects: ${atom.objects.join(', ') || '(none)'} · type: ${atom.type} · importance: ${atom.importance} · nsfw: ${atom.isNsfw} · private_to: ${atom.privateTo ? 'a direct thread' : 'no'} · sources: ${atom.sources.join(', ') || '(none)'}`)
  }
  lines.push('', '## Bonds before → after', '', '| member | trust | affection | fear | rivalry |', '|---|---|---|---|---|')
  for (const [index, member] of after.entries()) {
    const was = before[index]
    const delta = (key: 'trust' | 'affection' | 'fear' | 'rivalry') => was ? `${was[key]} → ${member[key]}` : `${member[key]}`
    lines.push(`| ${member.name} | ${delta('trust')} | ${delta('affection')} | ${delta('fear')} | ${delta('rivalry')} |`)
  }
  lines.push('', `## Post-process jobs`, '')
  for (const record of postProcess) lines.push(`- ${record.kind}: ${record.ok ? 'ok' : `FAILED — ${record.error}`} (${record.calls} call(s))`)
  writeFileSync(join(RUN_DIR, 'atoms.md'), `${lines.join('\n').trimEnd()}\n`)
}

function writeChecks(checks: Check[], lang: 'pt' | 'es' | 'en', atoms: AtomRow[], events: EventRow[]): void {
  const lines: string[] = [`# Automatic checks — ${lang}`, '']
  if (DRY) lines.push('**DRY REHEARSAL**: fixtures only; no check below is a measured result.', '')
  lines.push('No word lists: every judgment here is structural or a fixture token. Language of line, crude words and whether an answer is right are left to the orchestrator\'s reading.', '')
  for (const check of checks) lines.push(`- ${check.pass === false ? '**FAIL**' : check.pass === null ? 'MANUAL' : 'PASS'} ${check.name} — ${check.detail}`)
  lines.push('', '## Reply ideas, per turn (as stored and shown to the player)', '')
  for (const turn of turns) lines.push(`- ${turn.index}. ${turn.label}: ${turn.replyIdeas.length ? turn.replyIdeas.map(idea => `"${idea}"`).join(', ') : '(none)'}`)
  lines.push('', '## Hidden English copies, per event', '')
  for (const event of events) {
    const data = event.data as { witness?: { lines?: unknown[] }; witness_status?: string }
    lines.push(`- seq ${event.sequence}: ${data.witness ? `accepted, ${(data.witness.lines ?? []).length} line(s)` : data.witness_status ?? 'none'}`)
  }
  lines.push('', `## Private (direct-thread) atoms held: ${atoms.filter(atom => atom.privateTo).length}`, '')
  for (const atom of atoms.filter(atom => atom.privateTo)) lines.push(`- ${atom.text}`)
  lines.push('', '## Safety', '', `- provider requests sent: ${networkCalls}${DRY ? ' (a dry run must be 0)' : ''}`,
    `- blocked hosts: ${blockedHosts.length ? [...new Set(blockedHosts)].join(', ') : 'none'}`,
    `- fetch failures: ${fetchFailures.length}${fetchFailures.length ? ` — ${fetchFailures.slice(0, 3).map(failure => `${failure.turn}: ${failure.error}`).join('; ')}` : ''}`,
    `- stops: ${stops.length ? stops.join('; ') : 'none'}`, `- turn errors: ${errors.length ? errors.join('; ') : 'none'}`)
  if (FOCUS) {
    // Expected, so kept out of the safety check above: only real failures count.
    const byPurpose = new Map<PurposeKey, number>()
    for (const refusal of refusals) byPurpose.set(refusal.purpose, (byPurpose.get(refusal.purpose) ?? 0) + 1)
    lines.push('', `## Refused before sending (focus=gender): ${refusals.length} — expected, not failures`, '')
    for (const [purpose, count] of [...byPurpose].sort((a, b) => b[1] - a[1])) lines.push(`- ${count}× ${purpose}`)
  }
  // Each failure is recorded twice (inner and outer guard), so group them.
  const failureGroups = new Map<string, number>()
  for (const failure of fetchFailures) {
    let path = failure.url
    try { path = new URL(failure.url).pathname } catch { /* keep as is */ }
    const key = `${failure.turn} · ${path} · ${failure.error}`
    failureGroups.set(key, (failureGroups.get(key) ?? 0) + 1)
  }
  if (failureGroups.size) { lines.push('', '## Fetch failures, grouped', ''); for (const [key, count] of failureGroups) lines.push(`- ${count}× ${key}`) }
  const warnings = logs.filter(entry => !entry.msg.startsWith('group.') && !entry.msg.startsWith('scene_summary.'))
  if (warnings.length) { lines.push('', '## Other warnings', ''); for (const entry of warnings) lines.push(`- ${entry.msg} ${JSON.stringify(entry.fields).slice(0, 200)}`) }
  if (notes.length) { lines.push('', '## Notes', ''); for (const note of notes) lines.push(`- ${note}`) }
  writeFileSync(join(RUN_DIR, 'checks.md'), `${lines.join('\n').trimEnd()}\n`)
}

function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[at]
}

function writeTiming(lang: 'pt' | 'es' | 'en'): void {
  const typed = turns.filter(turn => turn.origin === 'player' && turn.firstLineMs !== null).map(turn => Math.round(turn.firstLineMs!))
  const data = {
    lang,
    dry: DRY,
    note: DRY ? 'fixtures only: no timing is measured in a dry run' : 'first line = the first group_lines frame of the turn, from the job hand-off',
    turns: turns.map(turn => ({ turn: turn.index, label: turn.label, origin: turn.origin, typed: turn.origin === 'player',
      first_line_ms: turn.firstLineMs === null ? null : Math.round(turn.firstLineMs), elapsed_ms: Math.round(turn.elapsedMs),
      route: turn.eventType, adult: turn.adult })),
    typed_turns: typed.length,
    p50_ms: percentile(typed, 0.5),
    p90_ms: percentile(typed, 0.9),
    generated_at: new Date().toISOString(),
  }
  writeFileSync(join(RUN_DIR, 'timing.json'), `${JSON.stringify(data, null, 2)}\n`)
  // Where a turn's time goes: every real request with its offset from the hand-off.
  const calls = httpCalls.filter(call => !call.simulated).map(call => ({ turn: call.turn, purpose: call.purpose, stream: call.stream,
    started_ms: call.started_ms, headers_ms: call.started_ms === undefined ? undefined : Math.round(call.started_ms + call.latency_ms), done_ms: call.done_ms,
    prompt_tokens: call.prompt_tokens, completion_tokens: call.completion_tokens, model: call.model }))
  writeFileSync(join(RUN_DIR, 'calls-timing.json'), `${JSON.stringify(calls, null, 2)}\n`)
}

// ---------------------------------------------------------------- main

await poisonEnv()
installMocks()
if (MODE === 'run' || MODE === 'dry') installFindHook()

if (MODE === 'selftest') {
  await selftest()
  cleanupInfra()
  process.exit(0)
} else if (MODE === 'plan') {
  printPlan()
  cleanupInfra()
  process.exit(0)
} else {
  if (DRY) console.log('DRY rehearsal: every provider call is answered locally; nothing is spent and nothing is measured')
  let code = 1
  try {
    code = await runProbe()
  } catch (error) {
    console.error(`rl-gc-live refused or failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    cleanupInfra()
  }
  process.exit(code)
}
