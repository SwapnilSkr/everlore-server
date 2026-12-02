/**
 * THE GROUP'S AUTHORED TEXT IN THE CHAT'S LANGUAGE (§8 of
 * `everlore-docs/phases/group-reply-language.md`), and the settings route for a
 * group save (§9).
 *
 * Drives the REAL `seedGroupOpening`, `instanceService.updateSettings`,
 * `instanceService.getById` and the authored-language helpers against an
 * in-memory Mongo and a scripted model: no network, no DB, no real world. Every
 * model call, every cache read and every stored document is visible, so each
 * rule can be asserted exactly:
 *
 *   - the opening lines are shown in the chat's language and their witness is the
 *     authored English, at create and on a language change;
 *   - a payload reads every text it needs with ONE query, never one per text;
 *   - the opening lines block create; the description and member roles/statuses
 *     are filled in the background, at create and in the settings route;
 *   - two structured calls per template and language (the opening, everything
 *     else), each a batch of texts; a wrong-length answer caches nothing; a
 *     second create of the same template makes no call;
 *   - a batch larger than `GROUP_AUTHORED_LANGUAGE_CHUNK` goes out as
 *     `ceil(n/chunk)` calls that ALL start before any answer arrives, and a
 *     batch that fits in one chunk is exactly one call;
 *   - one chunk timing out leaves only its own texts English, cached nowhere;
 *     the other chunks are still shown and cached, and it logs once;
 *   - the description and member roles/statuses read cache-first (a miss is
 *     English and never waits);
 *   - a failure leaves English;
 *   - English chats are byte-identical (no call, no field), and an English
 *     re-seed keeps the save's own `group_context` opening lines;
 *   - a language change while the chat is still on its opening rewrites the
 *     seed event and `group_context.opening_lines` (and answers
 *     `opening_changed`), while a change after the first message, a running
 *     generation, an edited opening or a failed translation rewrites nothing;
 *   - the settings route accepts a group save and hides the languages while the
 *     group switch is off.
 *
 *   bun --no-env-file run scripts/group-authored-language-audit.ts
 *   bun --no-env-file run scripts/group-authored-language-audit.ts --bites
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mock } from 'bun:test'
import { ObjectId } from 'mongodb'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

process.env.REPLY_LANGUAGES = 'pt,es'

// ── fixture text ─────────────────────────────────────────────────────────────
const EN_DESCRIPTION = 'A cafe where old friends meet on Fridays.'
const PT_DESCRIPTION = 'Um café onde velhos amigos se encontram às sextas.'
const ES_DESCRIPTION = 'Un café donde viejos amigos se reúnen los viernes.'
const EN_ROLE = 'barista at the corner cafe'
const PT_ROLE = 'barista do café da esquina'
const ES_ROLE = 'barista del café de la esquina'
const EN_OPENING = 'Elena: You are late again, Jess.'
const OPENING_TEXT = EN_OPENING.replace('Elena: ', '')
const PT_OPENING_LINE = 'Você está atrasada de novo, Jess.'
const ES_OPENING_LINE = 'Llegas tarde otra vez, Jess.'
// The SAME English line spoken by a woman and by a man (§8): the translator
// renders it in the speaker's gender, so the two must never share one rendering.
// `acordada` / `acordado` is the live bug (live run 5: the woman said "acordado").
const EN_OPENING_GENDERED = 'I have been awake for hours.'
const EN_OPENING_PLAIN = 'The door opened by itself.'
const PT_OPENING_FEMALE = 'Estou acordada há horas.'
const PT_OPENING_MALE = 'Estou acordado há horas.'
const PT_OPENING_PLAIN = 'A porta abriu sozinha.'
const EN_STATUS = 'Wiping the counter, humming.'
const PT_STATUS = 'Limpando o balcão, cantarolando.'
const ES_STATUS = 'Limpiando el mostrador, tarareando.'

const PT_TRANSLATIONS: Record<string, string> = {
  [EN_DESCRIPTION]: PT_DESCRIPTION,
  [EN_ROLE]: PT_ROLE,
  friend: 'amigo',
  [EN_STATUS]: PT_STATUS,
  [OPENING_TEXT]: PT_OPENING_LINE,
  [EN_OPENING_PLAIN]: PT_OPENING_PLAIN,
}
const ES_TRANSLATIONS: Record<string, string> = {
  [EN_DESCRIPTION]: ES_DESCRIPTION,
  [EN_ROLE]: ES_ROLE,
  friend: 'amiga',
  [EN_STATUS]: ES_STATUS,
  [OPENING_TEXT]: ES_OPENING_LINE,
}

/** The items a batch request carries (the JSON array between the DATA markers).
 *  An ungendered item is a plain string; a member's own text is `{ text, subject }` (§8). */
function itemsFromRequest(messages: Array<{ content: string }> | undefined): Array<{ text: string; subject?: string }> {
  const user = String(messages?.[1]?.content ?? '')
  const match = user.match(/<authored>\n([\s\S]*)\n<\/authored>/)
  if (!match) return []
  try {
    const parsed: unknown = JSON.parse(match[1])
    if (!Array.isArray(parsed)) return []
    return parsed.map((entry) => {
      if (typeof entry === 'string') return { text: entry }
      const fields = entry as { text?: unknown; subject?: unknown }
      return {
        text: String(fields?.text ?? ''),
        ...(typeof fields?.subject === 'string' ? { subject: fields.subject } : {}),
      }
    })
  } catch {
    return []
  }
}

/** The texts a batch request carries, whatever an item's shape. */
function textsFromRequest(messages: Array<{ content: string }> | undefined): string[] {
  return itemsFromRequest(messages).map((item) => item.text)
}

/** One item per text, in order, the same length — what the batch prompt asks. */
function answerFor(texts: readonly string[], lang: 'pt' | 'es'): { content: string } {
  const map = lang === 'es' ? ES_TRANSLATIONS : PT_TRANSLATIONS
  return {
    content: JSON.stringify({ items: texts.map((text) => ({ written_in: 'en', text: map[text] ?? text })) }),
  }
}

// ── subject gender (§8): one English role, two authored genders ─────────────
const EN_GENDERED_ROLE = 'Detective'
const PT_FEMALE_ROLE = 'Inspetora'
const PT_MALE_ROLE = 'Inspetor'
/** The rendering follows the item's subject: the same role for a woman and a
 *  man must come back as two different words, as a real translator would. */
function genderAnswer(items: ReadonlyArray<{ text: string; subject?: string }>): { content: string } {
  return {
    content: JSON.stringify({ items: items.map(({ text, subject }) => {
      let rendered = PT_TRANSLATIONS[text] ?? text
      if (text === EN_GENDERED_ROLE && subject === 'a woman') rendered = PT_FEMALE_ROLE
      if (text === EN_GENDERED_ROLE && subject === 'a man') rendered = PT_MALE_ROLE
      return { written_in: 'en', text: rendered }
    }) }),
  }
}

/** The opening's answer: the SAME English line for a woman and for a man comes
 *  back as two different renderings, as a real translator would write it. */
function openingAnswer(items: ReadonlyArray<{ text: string; subject?: string }>): { content: string } {
  return {
    content: JSON.stringify({ items: items.map(({ text, subject }) => {
      let rendered = PT_TRANSLATIONS[text] ?? text
      if (text === EN_OPENING_GENDERED && subject === 'a woman') rendered = PT_OPENING_FEMALE
      if (text === EN_OPENING_GENDERED && subject === 'a man') rendered = PT_OPENING_MALE
      return { written_in: 'en', text: rendered }
    }) }),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

// ── tiny in-memory Mongo ─────────────────────────────────────────────────────
type Row = Record<string, any>

const clone = <T>(value: T): T => {
  if (value instanceof ObjectId) return new ObjectId(value) as T
  if (value instanceof Date) return new Date(value.getTime()) as T
  if (Array.isArray(value)) return value.map(clone) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)])) as T
  }
  return value
}
const get = (row: Row, key: string) => key.split('.').reduce((value, part) => value?.[part], row)
const scalar = (value: any) =>
  value instanceof ObjectId ? value.toHexString() : value instanceof Date ? value.getTime() : value

function same(actual: any, expected: any): boolean {
  if (expected instanceof ObjectId) return actual instanceof ObjectId && actual.equals(expected)
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => same(actual[i], v))
  }
  if (expected && typeof expected === 'object') {
    return !!actual && typeof actual === 'object' && Object.entries(expected).every(([k, v]) => same(actual[k], v))
  }
  return actual === expected
}

function matches(row: Row, query: Row): boolean {
  return Object.entries(query || {}).every(([key, expected]) => {
    if (key === '$or') return (expected as Row[]).some((q) => matches(row, q))
    const actual = get(row, key)
    if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date)) {
      return Object.entries(expected).every(([op, value]: [string, any]) => {
        if (op === '$exists') return (actual !== undefined) === value
        if (op === '$ne') return !same(actual, value)
        if (op === '$lt') return (scalar(actual) as any) < (scalar(value) as any)
        if (op === '$lte') return (scalar(actual) as any) <= (scalar(value) as any)
        if (op === '$gt') return (scalar(actual) as any) > (scalar(value) as any)
        if (op === '$gte') return (scalar(actual) as any) >= (scalar(value) as any)
        if (op === '$in') return (value as any[]).some((v) => same(actual, v))
        if (op === '$nin') return !(value as any[]).some((v) => same(actual, v))
        throw new Error(`unhandled query operator ${op}`)
      })
    }
    return same(actual, expected)
  })
}

function setKey(row: Row, key: string, value: any, unset = false) {
  const parts = key.split('.')
  const last = parts.pop()!
  const parent = parts.reduce((node, part) => (node[part] ??= {}), row)
  if (unset) delete parent[last]
  else parent[last] = clone(value)
}

class Coll {
  rows: Row[]
  name: string
  /** Every query this collection answered, so a read count can be asserted. */
  queries = 0
  constructor(name: string, rows: Row[] = []) { this.name = name; this.rows = clone(rows) }
  project(row: Row, projection?: Row): Row {
    if (!projection) return clone(row)
    if (projection._id === 0) { const out = clone(row); delete out._id; return out }
    const out: Row = {}
    for (const [key, include] of Object.entries(projection)) {
      if (!include) continue
      const value = get(row, key)
      if (value !== undefined) setKey(out, key, value)
    }
    if (projection._id !== 0 && row._id !== undefined) out._id = clone(row._id)
    return out
  }
  find(query: Row = {}, opts: Row = {}) {
    this.queries++
    let rows = this.rows.filter((row) => matches(row, query))
    const cursor: any = {
      projection: opts.projection,
      sort(order: Row) {
        for (const [key, direction] of Object.entries(order)) {
          rows = [...rows].sort((a, b) => {
            const left = scalar(get(a, key)) as any
            const right = scalar(get(b, key)) as any
            return left < right ? -direction : left > right ? direction : 0
          })
        }
        return cursor
      },
      limit(n: number) { rows = rows.slice(0, n); return cursor },
      skip(n: number) { rows = rows.slice(n); return cursor },
      project(projection: Row) { cursor.projection = projection; return cursor },
      next: async () => (rows[0] ? this.project(rows[0], cursor.projection) : null),
      toArray: async () => rows.map((row) => this.project(row, cursor.projection)),
    }
    return cursor
  }
  async findOne(query: Row = {}, opts: Row = {}) {
    this.queries++
    const rows = this.rows.filter((row) => matches(row, query))
    return rows[0] ? this.project(rows[0], opts.projection) : null
  }
  async countDocuments(query: Row = {}) {
    return this.rows.filter((row) => matches(row, query)).length
  }
  async updateOne(query: Row, update: Row, opts: Row = {}) {
    const row = this.rows.find((candidate) => matches(candidate, query))
    if (!row) {
      if (opts.upsert) {
        const found: Row = { ...clone(query) }
        for (const [key, value] of Object.entries(update.$setOnInsert || {})) setKey(found, key, value)
        for (const [key, value] of Object.entries(update.$set || {})) setKey(found, key, value)
        this.rows.push(found)
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 }
      }
      return { matchedCount: 0, modifiedCount: 0 }
    }
    for (const [key, value] of Object.entries(update.$set || {})) setKey(row, key, value)
    for (const key of Object.keys(update.$unset || {})) setKey(row, key, undefined, true)
    for (const [key, value] of Object.entries(update.$inc || {})) setKey(row, key, Number(get(row, key) || 0) + Number(value))
    for (const [key, value] of Object.entries(update.$push || {})) setKey(row, key, [...(get(row, key) || []), clone(value)])
    for (const [key, value] of Object.entries(update.$setOnInsert || {})) if (get(row, key) === undefined) setKey(row, key, value)
    return { matchedCount: 1, modifiedCount: 1 }
  }
  async findOneAndUpdate(query: Row, update: Row) {
    const before = this.rows.find((candidate) => matches(candidate, query))
    if (!before) return null
    await this.updateOne(query, update)
    return this.findOne({ _id: before._id })
  }
  async updateMany(query: Row, update: Row) {
    const rows = this.rows.filter((candidate) => matches(candidate, query))
    for (const row of rows) {
      for (const [key, value] of Object.entries(update.$set || {})) setKey(row, key, value)
      for (const key of Object.keys(update.$unset || {})) setKey(row, key, undefined, true)
    }
    return { matchedCount: rows.length, modifiedCount: rows.length }
  }
  async deleteMany(query: Row = {}) {
    this.rows = this.rows.filter((row) => !matches(row, query))
    return { deletedCount: 0 }
  }
  async deleteOne(query: Row = {}) {
    const index = this.rows.findIndex((row) => matches(row, query))
    if (index >= 0) this.rows.splice(index, 1)
    return { deletedCount: index >= 0 ? 1 : 0 }
  }
  async insertOne(row: Row) { this.rows.push(clone(row)); return { insertedId: row._id } }
  async insertMany(rows: Row[]) { this.rows.push(...rows.map(clone)); return { insertedCount: rows.length } }
  async aggregate() { return { toArray: async () => [] } }
}

const colls = new Map<string, Coll>()
const canonical = (name: string) => name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())
const coll = (name: string) => {
  const key = canonical(name)
  if (!colls.has(key)) colls.set(key, new Coll(name))
  return colls.get(key)!
}
const resetStore = () => { colls.clear() }

/** The group switch, flipped per check: `env` is a module snapshot, so the audit
 *  owns a live object the mocked module reads instead. */
const auditEnv = { REPLY_LANGUAGES: ['pt', 'es'] as string[], GROUP_REPLY_LANGUAGES: ['pt', 'es'] as string[] }

/** The save the socket's `load_instance` path is handed in the §9 frame checks. */
let loadState: unknown = null
mock.module('../src/config/env', () => ({
  env: {
    get REPLY_LANGUAGES() { return auditEnv.REPLY_LANGUAGES },
    get GROUP_REPLY_LANGUAGES() { return auditEnv.GROUP_REPLY_LANGUAGES },
    GROUP_NOTIFICATIONS_ENABLED: false,
    CDN_BASE_URL: 'https://fixture.invalid',
    JWT_SECRET: 'audit-only',
    MEDIA_VOICE_ENABLED: false,
    NARRATION_SFW_MODEL: 'audit-narrator',
    NARRATION_NSFW_MODEL: 'audit-narrator-nsfw',
    MODEL_WITNESS_COPY: 'audit-witness',
    MODEL_METADATA: 'audit-metadata',
  },
}))

const mongoColl = new Proxy({} as Record<string, () => Coll>, {
  get: (_target, key: string) => () => coll(key),
})
mock.module('../src/config/mongo', () => ({ mongoColl, connectMongo: async () => {}, getDb: () => { throw new Error('no db in audit') } }))

// ── scripted model ───────────────────────────────────────────────────────────
type ScriptAnswer = { content: string; finishReason?: string | null }
type Call = { purpose: string; model: string; temperature: number; maxTokens: number; timeoutMs: number; messages: Array<{ role: string; content: string }>; structured: boolean }
const calls: Call[] = []
type Answer = ScriptAnswer | (() => ScriptAnswer | Promise<ScriptAnswer>) | Promise<never>
const scripts = new Map<string, Answer[]>()
const setScript = (purpose: string, ...answers: Answer[]) => scripts.set(purpose, answers)
const clearCalls = () => { calls.length = 0 }
const callsOf = (purpose: string) => calls.filter((call) => call.purpose === purpose)

async function runScript(request: any): Promise<ScriptAnswer> {
  const purpose = String(request.purpose ?? 'unlabeled')
  calls.push({ purpose, model: request.model, temperature: request.temperature, maxTokens: request.maxTokens, timeoutMs: request.timeoutMs, messages: clone(request.messages || []), structured: !!request.responseSchema })
  const queue = scripts.get(purpose) || []
  const answer = queue.length > 1 ? queue.shift()! : queue[0]
  if (answer === undefined) throw new Error(`fixture: no script for ${purpose}`)
  const resolved = typeof answer === 'function' ? await (answer as () => any)() : answer
  if (typeof resolved === 'string') return { content: resolved, finishReason: 'stop' }
  return { content: resolved.content, finishReason: resolved.finishReason ?? 'stop' }
}

async function callLLM(request: any): Promise<string> {
  const answer = await runScript(request)
  request.onFinishReason?.(answer.finishReason ?? null)
  return answer.content
}

mock.module('../src/ai/client', () => ({ callLLM, callLLMStream: async () => '', isHostFailureError: () => false }))
mock.module('../src/ai', () => ({
  AI_MODELS: { narrationSfw: 'audit-narrator', narrationNsfw: 'audit-narrator-nsfw', metadata: 'audit-metadata', witnessCopy: 'audit-witness', cheapRank: 'audit-rank' },
  narrationTemperature: () => 1,
  callLLM,
  callLLMStream: async () => '',
  embed: async () => [],
  embedQuery: async () => [],
  embedBatch: async () => [],
  runWithLLMUsage: async (_meta: unknown, fn: () => unknown) => fn(),
  snapshotLLMUsage: () => ({}),
  isLLMUsageActive: () => false,
  generateImage: async () => '',
}))

const logged: Array<{ level: string; msg: string; data: any }> = []
mock.module('../src/utils/logger', () => ({
  log: {
    info: (msg: string, data: any) => logged.push({ level: 'info', msg, data }),
    warn: (msg: string, data: any) => logged.push({ level: 'warn', msg, data }),
    error: (msg: string, data: any) => logged.push({ level: 'error', msg, data }),
    debug: (msg: string, data: any) => logged.push({ level: 'debug', msg, data }),
  },
}))

let redisValue: string | null = null
const redisKeys = new Map<string, string>()
const redisFixture = {
  get: async (key: string) => (redisKeys.has(key) ? redisKeys.get(key)! : redisValue),
  set: async (key: string, value: string) => { redisKeys.set(key, value); return 'OK' },
  del: async (key: string) => { redisKeys.delete(key); return 1 },
  publish: async () => 0,
  eval: async (_script: string, _n: number, key: string, token: string) => {
    if (redisKeys.get(key) === token) { redisKeys.delete(key); return 1 }
    return 0
  },
  expire: async () => 1,
}
mock.module('../src/config/redis', () => ({
  getRedisClient: () => redisFixture,
  getRedisSubscriber: () => redisFixture,
  connectRedis: async () => undefined,
}))

// The group opening seeds bonds; the bond lease writes documents the audit keeps.
mock.module('../src/services/group-chat/bonds', () => ({
  seedGroupBonds: async () => undefined,
  getGroupBonds: async () => ({}),
  setGroupBonds: async () => ({}),
  rewindGroupBonds: async () => undefined,
}))
mock.module('../src/services/character-codex.service', () => ({
  characterCodexService: {
    seedProtagonist: async () => undefined,
    listForInstance: async () => [],
    applyDeltas: async () => undefined,
  },
  isNonPersonRole: () => false,
}))
mock.module('../src/services/kinship-graph.service', () => ({ kinshipGraphService: { seedPremiseKinship: async () => undefined } }))
mock.module('../src/services/persona.service', () => ({ personaService: { snapshotFromPersona: (p: Row) => p } }))
mock.module('../src/services/guest-policy', () => ({ requireIdentity: async () => undefined }))
// The real create route materializes the authored cast; the audit reduces it to
// the one card per member the group seed reads back (name, role, relationship).
mock.module('../src/services/template-cast.service', () => ({
  materializeTemplateCast: async (input: { template?: Row; instanceId?: string; playerId?: string }) => {
    const members = input.template?.seed_cast ?? []
    for (const member of members) {
      coll('characters').rows.push({
        _id: new ObjectId(),
        instance_id: new ObjectId(String(input.instanceId)),
        player_id: new ObjectId(String(input.playerId)),
        canonical_name: member.name,
        role: member.role,
        relationship: { trust: 50, affection: 50, fear: 0, rivalry: 0 },
      })
    }
    return members.length
  },
}))
mock.module('../src/services/opening-place.service', () => ({ extractOpeningPlace: async () => null, OPENING_PLACE_PROMPT_VERSION: 1 }))
mock.module('../src/services/deletion.service', () => ({ deletionService: {} }))
mock.module('../src/services/media/detection', () => ({ detectSpokenLines: () => [] }))
mock.module('../src/services/media/events', () => ({ publishSpokenLines: async () => undefined }))
mock.module('../src/services/media/deletion', () => ({ purgeMedia: async () => undefined }))
mock.module('../src/services/telemetry/ingest.service', () => ({ telemetryService: { purgeUser: async () => undefined } }))
mock.module('../src/services/vector-store', () => ({ vectorStore: { deleteScope: async () => undefined, deleteIds: async () => undefined } }))
mock.module('../src/services/storage.service', () => ({ storageService: { delete: async () => undefined, deleteStrict: async () => undefined, keyFromUrl: () => null } }))
mock.module('../src/queues', () => ({ removeQueuedJobsForInstance: async () => undefined, QUEUE_RETENTION: {} }))
mock.module('../src/services/time.service', () => ({ timeService: { initialAnchor: async () => ({ real_time: new Date(), sequence: 0, timeline_id: 'main' }) }, CALENDAR_DERIVE_PROMPT_VERSION: 1 }))
mock.module('../src/services/world-warm.service', () => ({}))

// The §9 frame checks drive the real socket handler and the real create route.
// The modules those files load but never touch on these paths are stubbed so the
// audit stays offline and the real generation/queue/push stacks never load.
mock.module('../src/services/generation.service', () => ({
  generationService: { loadInstance: async () => loadState },
  // play-ws imports this beside the service; the load path never calls it.
  groupChatDispatchFields: (payload: { from_idea?: unknown } | undefined) =>
    payload?.from_idea === undefined ? {} : { fromIdea: payload.from_idea },
}))
mock.module('../src/services/billing.service', () => ({ billingService: {} }))
mock.module('../src/services/auth.service', () => ({ authService: { getLiveAccess: async () => ({ tier: 'free', account_status: 'active' }) } }))
mock.module('../src/services/notifications.service', () => ({
  shownTitle: async (_code: unknown, title: string) => title,
  markWatching: async () => undefined,
  clearWatching: async () => undefined,
  markPlayerOnline: async () => undefined,
  clearPlayerOnline: async () => undefined,
  markSaveStoryRepliesRead: async () => undefined,
  markThreadRead: async () => undefined,
  recordDirectMessage: async () => undefined,
}))
mock.module('../src/services/last-active.service', () => ({ recordLastActive: () => undefined }))
mock.module('../src/middleware/auth', () => ({ verifyWsToken: async () => null }))
mock.module('../src/middleware/rate-limit', () => ({ rateLimit: async () => ({ allowed: true }) }))

// ── the code under test ──────────────────────────────────────────────────────
const { groupOpeningShown, seedGroupOpening } = await import('../src/services/group-chat/instance')
const { instanceService } = await import('../src/services/instance.service')
const { instanceController } = await import('../src/controllers/instance.controller')
const { playWsService } = await import('../src/services/play-ws.service')
const svc = await import('../src/services/group-chat/authored-language')
const { groupWitnessOf } = await import('../src/services/group-chat/witness')
const { effectiveGroupReplyLanguage, effectiveReplyLanguage } = await import('../src/utils/reply-language')

const PLAYER = new ObjectId('600000000000000000000001')
const PLAYER_ID = PLAYER.toHexString()
const PT = effectiveReplyLanguage('pt', ['pt', 'es'])!
const ES = effectiveReplyLanguage('es', ['pt', 'es'])!

// ── fixtures ─────────────────────────────────────────────────────────────────
function groupTemplate(overrides: Row = {}): Row {
  return {
    _id: new ObjectId(),
    creator_id: new ObjectId(),
    title: 'The Corner Cafe',
    slug: 'corner-cafe',
    description: EN_DESCRIPTION,
    kind: 'group',
    genre: 'modern',
    is_published: true,
    visibility: 'public',
    review_status: 'approved',
    is_sentient: false,
    is_nsfw_capable: false,
    version: 1,
    seed_prompt: 'A cafe in Lisbon where old friends meet.',
    global_lore: 'They have known each other for years.',
    narrative_style: 'cozy_comfort',
    topics: ['The weekend', 'Work'],
    opening_lines: [{ name: 'Elena', text: OPENING_TEXT }],
    seed_cast: [
      { name: 'Elena', role: EN_ROLE, persona: 'Warm and teasing.', statuses: { morning: EN_STATUS, afternoon: EN_STATUS, evening: EN_STATUS, night: EN_STATUS }, group: { age: 28, gender: 'female', talkativeness: 5, speech: 'Teasing.', wants: 'Closeness.', start_bond: 'acquaintance' } },
      { name: 'Jess', role: 'friend', persona: 'Bold.', group: { age: 30, gender: 'female', talkativeness: 6, speech: 'Fast.', wants: 'Fun.', start_bond: 'acquaintance' } },
    ],
    base_stats_template: {},
    flag_definitions: {},
    scene_tags: [],
    model_preferences: {},
    max_context_memories: 20,
    max_lore_results: 5,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...overrides,
  }
}

function instanceDocument(template: Row, overrides: Row = {}): Row {
  const now = new Date('2026-11-30T12:00:00Z')
  return {
    _id: new ObjectId(),
    template_id: template._id,
    group_template_id: template._id,
    template_version: 1,
    seed_cast_snapshot: template.seed_cast.map((member: Row) => clone(member)),
    player_id: clone(PLAYER),
    world_state: {},
    active_flags: {},
    current_scene: { tag: 'dialogue', turn_count: 0, summary_pending: false },
    narration_pov: 'third',
    mode: 'free_play',
    message_length: 'medium',
    narrative_style_override: null,
    narration_tone: 'modern',
    focus_character_id: null,
    persona_id: null,
    persona_snapshot: null,
    current_location: null,
    current_time_anchor: null,
    active_timeline_id: 'main',
    default_calendar_id: null,
    meta: { total_events: 0, total_memories: 0, total_tokens_consumed: 0, last_active_at: now, is_archived: false },
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

function resetWorld(options: { language?: string | null; template?: Row } = {}) {
  resetStore()
  clearCalls()
  logged.length = 0
  redisValue = null
  redisKeys.clear()
  scripts.clear()
  auditEnv.REPLY_LANGUAGES = ['pt', 'es']
  auditEnv.GROUP_REPLY_LANGUAGES = ['pt', 'es']
  const tpl = options.template ?? groupTemplate()
  coll('world_templates').rows.push(clone(tpl))
  coll('users').rows.push({ _id: clone(PLAYER), preferences: options.language ? { reply_language: options.language } : {} })
  return tpl
}

/** The characters a group needs: one row per cast member, matched by name. */
function seedCharacters(instance: Row, offset = 0) {
  const members = (instance.seed_cast_snapshot || []).map((member: Row, index: number) => ({
    _id: new ObjectId((offset + index + 1).toString(16).padStart(24, '0')),
    instance_id: clone(instance._id),
    player_id: clone(PLAYER),
    canonical_name: member.name,
    role: member.role,
    relationship: { trust: 50, affection: 50, fear: 0, rivalry: 0 },
  }))
  coll('characters').rows.push(...members)
  return members
}

function scriptFor(lang: 'pt' | 'es') {
  setScript('group_authored_language', () => answerFor(textsFromRequest(calls.at(-1)?.messages ?? []), lang))
}

/** A group save already opened: its seed event and group_context are written. */
async function seedSave(language: 'pt' | 'es' | null, overrides: Row = {}) {
  const tpl = resetWorld({ language })
  const instance = instanceDocument(tpl, {
    ...(language ? { reply_language: language, reply_language_source: 'player' } : {}),
    ...overrides,
  })
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  scriptFor(language === 'es' ? 'es' : 'pt')
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()
  return { tpl, instance }
}

const seedEventOf = (instanceId: ObjectId) =>
  coll('events').rows.find((row) => row.instance_id instanceof ObjectId && row.instance_id.equals(instanceId) && row.sequence === 1)!
const savedInstanceOf = (instanceId: ObjectId) =>
  coll('world_instances').rows.find((row) => row._id instanceof ObjectId && row._id.equals(instanceId))!

// ── harness ──────────────────────────────────────────────────────────────────
let pass = 0
let fail = 0
async function check(label: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    pass++
    console.log(`  ok   ${label}`)
  } catch (err) {
    fail++
    console.log(`  FAIL ${label}\n       ${(err as Error).message}`)
  }
}

// ── A. the pure helpers ─────────────────────────────────────────────────────
await check('A reading is cache-first: a stored rendering wins, a miss is the authored text', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  // A miss: no wait, the authored English comes back.
  assert.equal(await svc.localizedAuthoredText({ entry: pt, text: EN_DESCRIPTION }), EN_DESCRIPTION)
  // Store a rendering under the exact key the translate path writes.
  setScript('group_authored_language', () => answerFor([EN_DESCRIPTION], 'pt'))
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  assert.equal(await svc.localizedAuthoredText({ entry: pt, text: EN_DESCRIPTION }), PT_DESCRIPTION)
  // A different language is a different key.
  const es = effectiveGroupReplyLanguage({ reply_language: 'es' }, ['es'], ['es'])
  assert.equal(await svc.localizedAuthoredText({ entry: es, text: EN_DESCRIPTION }), EN_DESCRIPTION)
})

await check('A reading never makes a model call and never throws on a store failure', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  const before = calls.length
  await svc.localizedAuthoredText({ entry: pt, text: EN_DESCRIPTION })
  assert.equal(calls.length, before, 'a read is lookup only')
  assert.equal(await svc.localizedAuthoredText({ entry: null, text: EN_DESCRIPTION }), EN_DESCRIPTION)
})

await check('A warm store shares a lookup across one payload', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  setScript('group_authored_language', () => answerFor([EN_DESCRIPTION], 'pt'))
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  const warm = svc.newAuthoredWarm()
  const first = await svc.localizedAuthoredText({ entry: pt, text: EN_DESCRIPTION, warm })
  const second = await svc.localizedAuthoredText({ entry: pt, text: EN_DESCRIPTION, warm })
  assert.equal(first, PT_DESCRIPTION)
  assert.equal(second, PT_DESCRIPTION)
  assert.equal(warm.values.size, 1)
})

await check('A the template turns description and roles, English is untouched', async () => {
  resetWorld()
  const tpl = groupTemplate()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  scriptFor('pt')
  await svc.translateGroupAuthored({ entry: pt, description: tpl.description, seedCast: tpl.seed_cast })
  // A different purpose name (the tests use one purpose for both text kinds).
  assert.equal(await svc.localizedAuthoredText({ entry: pt, text: EN_DESCRIPTION }), PT_DESCRIPTION)
  // English (null entry) returns the very same object.
  const english = await svc.localizedGroupTemplate(tpl as never, null)
  assert.equal(english, tpl)
})

await check('A a payload reads every text with one find, never one per text', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  scriptFor('pt')
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  await svc.translateAuthored({ entry: pt, text: EN_ROLE })
  const template = groupTemplate()
  const characters = [
    { role: EN_ROLE, status: EN_STATUS, first_texts: ['One more line.', 'And another one.'] },
    { role: 'friend', status: EN_STATUS },
    { role: EN_ROLE, status: EN_STATUS },
  ]
  const store = coll('world_derivations')
  const beforeReads = store.queries
  const beforeCalls = calls.length
  const localized = await svc.localizeGroupPayload({ template: template as never, characters: characters as never, entry: pt })
  assert.equal(store.queries - beforeReads, 1, `one cache read for the whole payload, got ${store.queries - beforeReads}`)
  assert.equal(calls.length, beforeCalls, 'a payload never makes a model call')
  assert.equal((localized.template as Row).description, PT_DESCRIPTION, 'the cached description is shown')
  assert.equal((localized.characters as Row[])[0].role, PT_ROLE, 'the cached role is shown')
  assert.equal((localized.characters as Row[])[0].status, EN_STATUS, 'an uncached status is English, never a wait')
  assert.equal((localized.characters as Row[])[1].role, 'friend', 'an uncached role is English, never a wait')
})

// ── B. the translate path ─────────────────────────────────────────────────
await check('B one structured batch call at temperature 0 on the witness model, 8 s budget', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  scriptFor('pt')
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION, people: ['Elena', 'Jess'] })
  const call = callsOf('group_authored_language')[0]
  assert.equal(call.model, 'audit-witness')
  assert.equal(call.temperature, 0)
  assert.equal(call.structured, true)
  assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 8000, `8 s budget: ${call.timeoutMs}`)
  assert.ok(call.messages[1].content.includes(EN_DESCRIPTION), 'the authored text is sent')
  assert.ok(call.messages[0].content.includes('REQUESTED LANGUAGE: Brazilian Portuguese'), 'the language is named')
  assert.ok(call.messages[0].content.includes('Elena') && call.messages[0].content.includes('Jess'), 'the names are sent')
  assert.ok(call.messages[0].content.includes('same length and the same order'), 'the batch contract is stated')
})

await check('B the request names the language’s registry variety, and only when it has one', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  scriptFor('pt')
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  const withVariety = callsOf('group_authored_language')[0].messages[0].content
  // (d) the registry's own variety reaches the translator, never a copy of it.
  assert.ok(pt.variety && withVariety.includes(pt.variety), 'the pt variety is sent')
  assert.ok(withVariety.includes(`VARIETY (use it in every item): Use ${pt.variety}.`), 'the variety is its own instruction line')

  // An entry authored without a variety gets the prompt it got before: the same
  // text with only the variety line left out.
  resetWorld()
  const plain = { code: 'pt', name: 'Brazilian Portuguese', label: 'Português' }
  scriptFor('pt')
  await svc.translateAuthored({ entry: plain, text: EN_DESCRIPTION })
  const without = callsOf('group_authored_language')[0].messages[0].content
  assert.equal(without, withVariety.replace(`\nVARIETY (use it in every item): Use ${pt.variety}.`, ''))
  assert.ok(!without.includes('VARIETY'), 'no variety line without a registry variety')
})

await check('B several texts are ONE call and one row per accepted item', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  scriptFor('pt')
  const shown = await svc.translateAuthoredTexts({ entry: pt, texts: [EN_DESCRIPTION, EN_ROLE, 'friend'] })
  assert.equal(callsOf('group_authored_language').length, 1, 'one call for the batch')
  assert.equal(shown.get(EN_DESCRIPTION), PT_DESCRIPTION)
  assert.equal(shown.get(EN_ROLE), PT_ROLE)
  assert.equal(shown.get('friend'), 'amigo')
  assert.equal(coll('world_derivations').rows.length, 3, 'one row per accepted item')
})

// ── B2. the chunking (41 texts could not be written in one 8 s call) ────────
/** 41 authored texts, one per card item, and their pt renderings. */
const MANY_TEXTS = Array.from({ length: 41 }, (_, index) => `Text ${index + 1}.`)
const ptOf = (text: string) => (text.startsWith('Text ') ? `Texto ${text.slice(5)}` : (PT_TRANSLATIONS[text] ?? text))
/** Answers one request with one item per text, in order, pt. */
const answerChunk = (texts: readonly string[]) => ({
  content: JSON.stringify({ items: texts.map((text) => ({ written_in: 'en', text: ptOf(text) })) }),
})

await check('B the chunk size is 8 texts', () => {
  assert.equal(svc.GROUP_AUTHORED_LANGUAGE_CHUNK, 8, 'the exported chunk size')
})

await check('B 41 texts go out as ceil(41/8) = 6 calls, ALL before any answer arrives', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  const expected = 6
  const gate = deferred<void>()
  const arrivals: number[] = []
  let answeredAt = 0
  // Every answer waits for the gate: it opens only once all calls have arrived,
  // so a sequential implementation deadlocks and answers after the watchdog.
  setScript('group_authored_language', async () => {
    const texts = textsFromRequest(calls.at(-1)?.messages ?? [])
    arrivals.push(texts.length)
    if (arrivals.length >= expected) gate.resolve()
    await Promise.race([gate.promise, Bun.sleep(1500)])
    if (!answeredAt) answeredAt = arrivals.length
    return answerChunk(texts)
  })
  const shown = await svc.translateAuthoredTexts({ entry: pt, texts: MANY_TEXTS })
  const batchCalls = callsOf('group_authored_language')
  assert.equal(batchCalls.length, expected, `41 texts are ${expected} calls`)
  assert.equal(answeredAt, expected, 'every call had arrived before the first answer was returned')
  batchCalls.forEach((call) => {
    const size = textsFromRequest(call.messages).length
    assert.ok(size <= svc.GROUP_AUTHORED_LANGUAGE_CHUNK && size > 0, `a chunk of at most ${svc.GROUP_AUTHORED_LANGUAGE_CHUNK}, got ${size}`)
  })
  const sent = batchCalls.flatMap((call) => textsFromRequest(call.messages))
  assert.deepEqual(sent, MANY_TEXTS, 'each text is sent once, order kept')
  MANY_TEXTS.forEach((text) => assert.equal(shown.get(text), ptOf(text), `${text} is shown translated`))
  assert.equal(coll('world_derivations').rows.length, MANY_TEXTS.length, 'every accepted item is cached')
})

await check('B one chunk timing out keeps the others and leaves only its own texts authored, logged once', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  const chunk = svc.GROUP_AUTHORED_LANGUAGE_CHUNK
  const lost = MANY_TEXTS.slice(chunk * 2, chunk * 3)
  setScript('group_authored_language', () => {
    const texts = textsFromRequest(calls.at(-1)?.messages ?? [])
    if (texts.some((text) => lost.includes(text))) return new Promise<never>(() => undefined)
    return answerChunk(texts)
  })
  const shown = await svc.translateAuthoredTexts({ entry: pt, texts: MANY_TEXTS }, { budgetMs: 150 })
  const kept = MANY_TEXTS.filter((text) => !lost.includes(text))
  kept.forEach((text) => assert.equal(shown.get(text), ptOf(text), `${text} is still shown translated`))
  lost.forEach((text) => assert.equal(shown.get(text), text, `${text} stays authored, never a half answer`))
  const stored = coll('world_derivations').rows.map((row) => row.value.text)
  assert.equal(stored.length, kept.length, 'the other chunks are cached')
  lost.forEach((text) => assert.equal(stored.includes(ptOf(text)), false, `${text} is never pinned`))
  const failures = logged.filter((entry) => entry.msg === 'group_authored_language.failed')
  assert.equal(failures.length, 1, `one chunk logs once, got ${JSON.stringify(failures)}`)
  assert.equal(failures[0].data.reason, 'timeout')
  assert.equal(failures[0].data.count, lost.length, 'the log carries its own count')
})

await check('B a batch of at most 8 texts is exactly one call', async () => {
  for (const count of [1, 3, 8]) {
    resetWorld()
    const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
    const texts = MANY_TEXTS.slice(0, count)
    setScript('group_authored_language', () => {
      const sent = textsFromRequest(calls.at(-1)?.messages ?? [])
      return answerChunk(sent)
    })
    const shown = await svc.translateAuthoredTexts({ entry: pt, texts })
    assert.equal(callsOf('group_authored_language').length, 1, `${count} texts is one call`)
    texts.forEach((text) => assert.equal(shown.get(text), ptOf(text)))
  }
})

await check('B a blank answer is refused and the authored text is kept', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  setScript('group_authored_language', { content: JSON.stringify({ items: [{ written_in: 'en', text: '' }] }) })
  assert.equal(await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION }), EN_DESCRIPTION)
  assert.equal(callsOf('group_authored_language').length, 2, 'both attempts run')
  assert.equal(coll('world_derivations').rows.length, 0, 'a failure is never pinned')
})

await check('B a failure leaves English; the next call retries', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  setScript('group_authored_language', 'not json')
  assert.equal(await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION }), EN_DESCRIPTION)
  scriptFor('pt')
  assert.equal(await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION }), PT_DESCRIPTION)
})

await check('B the cache stores one row per (text, language)', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  scriptFor('pt')
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  assert.equal(coll('world_derivations').rows.length, 1)
  assert.equal(callsOf('group_authored_language').length, 1, 'the second write is a cache hit')
})

await check('B a wrong-length answer fails the whole call and caches nothing', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  // One item for two texts: a wrong length for the whole batch.
  const wrong = { content: JSON.stringify({ items: [{ written_in: 'en', text: PT_DESCRIPTION }] }) }
  setScript('group_authored_language', wrong)
  const shown = await svc.translateAuthoredTexts({ entry: pt, texts: [EN_DESCRIPTION, EN_ROLE] })
  assert.equal(shown.get(EN_DESCRIPTION), EN_DESCRIPTION, 'nothing accepted')
  assert.equal(shown.get(EN_ROLE), EN_ROLE, 'nothing accepted')
  assert.equal(callsOf('group_authored_language').length, 2, 'the whole call was retried')
  assert.equal(coll('world_derivations').rows.length, 0, 'a wrong-length answer is never pinned')
})

// ── C. the real seed: create ────────────────────────────────────────────────
await check('C create: the opening is shown in the chat\'s language, witness is the authored English', async () => {
  const { instance } = await seedSave('pt')
  const event = seedEventOf(instance._id)
  // The seed event shows the translated line.
  assert.equal(event.data.ai_response, `Elena: ${PT_OPENING_LINE}`)
  // Its witness is the authored English, in rl-gc-2's shape.
  assert.deepEqual(event.data.witness, {
    lang: 'pt',
    player_input: '',
    lines: [{ character_id: coll('characters').rows.find((c) => c.canonical_name === 'Elena')!._id.toHexString(), text: OPENING_TEXT }],
  })
  assert.equal(event.data.witness_status, undefined)
  // group_context.opening_lines carries the SHOWN text, names never translated.
  assert.deepEqual(instance.group_context.opening_lines, [{ name: 'Elena', text: PT_OPENING_LINE }])
})

await check('C create: the witness is what the engine reads through groupWitnessOf', async () => {
  const { instance } = await seedSave('pt')
  const event = seedEventOf(instance._id)
  const view = groupWitnessOf(event)
  assert.deepEqual(view.lines.map((line) => line.text), [OPENING_TEXT])
  assert.equal(view.player_input, '')
})

await check('C create: a failed opening translation shows the authored line and marks no witness copy', async () => {
  resetStore(); clearCalls(); logged.length = 0; scripts.clear()
  const tpl = resetWorld({ language: 'pt' })
  const instance = instanceDocument(tpl, { reply_language: 'pt', reply_language_source: 'player' })
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  setScript('group_authored_language', { content: 'garbage' })
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()
  const event = seedEventOf(instance._id)
  assert.equal(event.data.ai_response, `Elena: ${OPENING_TEXT}`, 'the authored line is shown')
  assert.equal(event.data.witness, undefined, 'a failed translation is not a fake English copy')
  assert.equal(event.data.witness_status, 'failed')
})

await check('C create, English: no call, no witness, byte-identical seed', async () => {
  const { instance } = await seedSave(null)
  const event = seedEventOf(instance._id)
  assert.equal(callsOf('group_authored_language').length, 0, 'an English chat makes no call')
  assert.equal(event.data.ai_response, `Elena: ${OPENING_TEXT}`)
  assert.equal('witness' in event.data, false)
  assert.equal('witness_status' in event.data, false)
  assert.deepEqual(instance.group_context.opening_lines, [{ name: 'Elena', text: OPENING_TEXT }])
})

await check('C reset: a reset re-seeds the opening in the chat\'s language and keeps its witness', async () => {
  // A second seed call on the same save (the reset path) re-shows the opening.
  const { tpl, instance } = await seedSave('pt')
  coll('events').rows.length = 0
  scriptFor('pt')
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()
  const event = seedEventOf(instance._id)
  assert.equal(event.data.ai_response, `Elena: ${PT_OPENING_LINE}`)
  assert.equal(event.data.witness.lang, 'pt')
  assert.equal(event.data.witness.lines[0].text, OPENING_TEXT)
})

await check('C create returns without waiting for the non-opening fill', async () => {
  resetStore(); clearCalls(); logged.length = 0; scripts.clear()
  const tpl = resetWorld({ language: 'pt' })
  const instance = instanceDocument(tpl, { reply_language: 'pt', reply_language_source: 'player' })
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  const gate = deferred<ScriptAnswer>()
  let markStarted!: () => void
  const fillStarted = new Promise<void>((resolve) => { markStarted = resolve })
  let pending: string[] = []
  setScript('group_authored_language', () => {
    const texts = textsFromRequest(calls.at(-1)?.messages ?? [])
    if (texts.includes(OPENING_TEXT)) return answerFor(texts, 'pt')
    pending = texts
    markStarted()
    return gate.promise
  })
  const outcome = await Promise.race([
    seedGroupOpening(instance as never, tpl as never, 'Test Player').then(() => 'returned' as const),
    Bun.sleep(300).then(() => 'held' as const),
  ])
  assert.equal(outcome, 'returned', 'create must not wait for the description/roles fill')
  const started = await Promise.race([fillStarted.then(() => true), Bun.sleep(1000).then(() => false)])
  assert.ok(started, 'the non-opening fill must still start in the background')
  gate.resolve(answerFor(pending, 'pt'))
  await svc.settleAuthoredBackground()
})

await check('C a fresh create makes exactly two calls; the same template again makes none', async () => {
  const { tpl } = await seedSave('pt')
  assert.equal(callsOf('group_authored_language').length, 2, 'one call for the opening lines, one for everything else')
  clearCalls()
  const second = instanceDocument(tpl, { reply_language: 'pt', reply_language_source: 'player' })
  coll('world_instances').rows.push(clone(second))
  seedCharacters(second, 10)
  await seedGroupOpening(second as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()
  assert.equal(callsOf('group_authored_language').length, 0, 'every text was already cached')
})

await check('C a wrong-length answer at create caches nothing', async () => {
  resetStore(); clearCalls(); logged.length = 0; scripts.clear()
  const tpl = resetWorld({ language: 'pt' })
  const instance = instanceDocument(tpl, { reply_language: 'pt', reply_language_source: 'player' })
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  // Two items for every batch: the opening has one text, everything else four.
  setScript('group_authored_language', { content: JSON.stringify({ items: [{ written_in: 'en', text: PT_OPENING_LINE }, { written_in: 'en', text: PT_DESCRIPTION }] }) })
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()
  assert.equal(coll('world_derivations').rows.length, 0, 'a wrong-length answer is never pinned')
  assert.equal(callsOf('group_authored_language').length, 4, 'each batch retried once')
  const event = seedEventOf(instance._id)
  assert.equal(event.data.ai_response, `Elena: ${OPENING_TEXT}`, 'the authored opening is shown')
  assert.equal(event.data.witness_status, 'failed')
})

// ── D. the settings route (a group save) ───────────────────────────────────
await check('D settings: a group save accepts a language and remembers the account preference', async () => {
  const { instance } = await seedSave(null)
  scriptFor('pt')
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
  const saved = coll('world_instances').rows.find((row) => row._id.equals(instance._id))!
  assert.equal(saved.reply_language, 'pt')
  assert.equal(saved.reply_language_source, 'player')
  assert.equal(coll('users').rows[0].preferences.reply_language, 'pt', 'the account remembers the choice')
  assert.equal(response.reply_language, 'pt')
  assert.equal(response.opening_changed, true, 'the chat was still on its opening, so it was rewritten')
  assert.equal('language_changed' in response, false, 'the group answers with the solo field only')
  await svc.settleAuthoredBackground()
})

await check('D settings en→pt: the seed event and group_context are rewritten in pt, witness is the authored English', async () => {
  const { instance } = await seedSave(null)
  scriptFor('pt')
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
  assert.equal(response.opening_changed, true)
  const event = seedEventOf(instance._id)
  assert.equal(event.data.ai_response, `Elena: ${PT_OPENING_LINE}`, 'the seed event shows pt')
  assert.equal(event.data.lines[0].text, PT_OPENING_LINE, 'the lines block is the shown text')
  assert.deepEqual(event.data.witness, {
    lang: 'pt', player_input: '',
    lines: [{ character_id: coll('characters').rows.find((c) => c.canonical_name === 'Elena')!._id.toHexString(), text: OPENING_TEXT }],
  }, 'the witness is the authored English')
  assert.equal(event.data.witness_status, undefined)
  assert.deepEqual(savedInstanceOf(instance._id).group_context.opening_lines, [{ name: 'Elena', text: PT_OPENING_LINE }])
  await svc.settleAuthoredBackground()
})

await check('D settings pt→en: the authored lines come back and the witness is removed', async () => {
  const { instance } = await seedSave('pt')
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'en' })
  assert.equal(response.opening_changed, true)
  const event = seedEventOf(instance._id)
  assert.equal(event.data.ai_response, `Elena: ${OPENING_TEXT}`, 'the authored line is back')
  assert.equal(event.data.lines[0].text, OPENING_TEXT)
  assert.equal('witness' in event.data, false, 'the English copy is gone')
  assert.equal('witness_status' in event.data, false)
  assert.deepEqual(savedInstanceOf(instance._id).group_context.opening_lines, [{ name: 'Elena', text: OPENING_TEXT }])
})

await check('D settings: the language change fills the cache the load reads', async () => {
  const { instance } = await seedSave(null)
  scriptFor('pt')
  await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
  await svc.settleAuthoredBackground()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  assert.equal(await svc.localizedAuthoredText({ entry: pt, text: EN_DESCRIPTION }), PT_DESCRIPTION, 'the description is warm')
})

await check('D settings: with the group switch off, reply_languages is empty', async () => {
  const { instance } = await seedSave(null)
  // The switch lists nothing for groups; solo lists both. The route's pair must
  // follow the GROUP switch, not the solo one.
  auditEnv.GROUP_REPLY_LANGUAGES = []
  try {
    // The switch is read on every call, so with nothing in the group list the
    // route answers an EMPTY list: the app hides the row.
    const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
    assert.deepEqual(response.reply_languages, [], 'the row is hidden while the group switch enables nothing')
    assert.equal(response.reply_language, 'en', 'and the code stays English')
    await svc.settleAuthoredBackground()
  } finally { auditEnv.GROUP_REPLY_LANGUAGES = ['pt', 'es'] }
})

await check('D load pair: a group frame carries no language fields while the switch is off', () => {
  auditEnv.GROUP_REPLY_LANGUAGES = []
  try {
    assert.equal(svc.groupFrameLanguageFields({ reply_language: 'pt' }), null, 'the load grows nothing')
  } finally { auditEnv.GROUP_REPLY_LANGUAGES = ['pt', 'es'] }
  assert.deepEqual(svc.groupFrameLanguageFields({ reply_language: 'pt' }), {
    reply_language: 'pt', reply_languages: [{ code: 'en', label: 'English' }, { code: 'pt', label: 'Português' }, { code: 'es', label: 'Español' }],
  })
})

await check('D settings: a chat past its opening leaves the seed untouched on a language change', async () => {
  const { instance } = await seedSave(null)
  // A player message: a newer event exists.
  coll('events').rows.push({ _id: new ObjectId(), instance_id: clone(instance._id), player_id: clone(PLAYER), sequence: 2, data: { player_input: 'Hi.', ai_response: '' } })
  const beforeSeed = clone(seedEventOf(instance._id).data)
  scriptFor('pt')
  const before = calls.length
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
  assert.equal(response.opening_changed, undefined, 'nothing is rewritten or filled once the chat has a message')
  await svc.settleAuthoredBackground()
  assert.equal(calls.length, before, 'and no call is made')
  assert.deepEqual(seedEventOf(instance._id).data, beforeSeed, 'the seed event is untouched')
  assert.deepEqual(savedInstanceOf(instance._id).group_context.opening_lines, [{ name: 'Elena', text: OPENING_TEXT }], 'and so is group_context')
})

await check('D settings: a running generation leaves the seed untouched', async () => {
  const { instance } = await seedSave(null)
  // Another turn holds this save's generation lock.
  redisKeys.set(`lock:gen:${PLAYER_ID}:${instance._id.toHexString()}`, JSON.stringify({ owner: 'job', phase: 'running' }))
  const beforeSeed = clone(seedEventOf(instance._id).data)
  scriptFor('pt')
  try {
    const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
    assert.equal(response.opening_changed, undefined, 'a running turn is never overwritten')
    await svc.settleAuthoredBackground()
    assert.deepEqual(seedEventOf(instance._id).data, beforeSeed, 'the seed event is untouched')
    assert.deepEqual(savedInstanceOf(instance._id).group_context.opening_lines, [{ name: 'Elena', text: OPENING_TEXT }])
  } finally {
    redisKeys.delete(`lock:gen:${PLAYER_ID}:${instance._id.toHexString()}`)
  }
})

await check('D settings: an opening the player edited is never rewritten', async () => {
  const { instance } = await seedSave(null)
  const seed = seedEventOf(instance._id)
  seed.is_user_edited = true
  const beforeSeed = clone(seed.data)
  scriptFor('pt')
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
  assert.equal(response.opening_changed, undefined, 'an edited opening is the player\'s')
  await svc.settleAuthoredBackground()
  assert.deepEqual(seedEventOf(instance._id).data, beforeSeed)
})

await check('D settings: a failed translation leaves the previous opening', async () => {
  const { instance } = await seedSave(null)
  const beforeSeed = clone(seedEventOf(instance._id).data)
  setScript('group_authored_language', 'garbage')
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
  assert.equal(response.reply_language, 'pt', 'the setting stands')
  assert.equal(response.opening_changed, undefined, 'but nothing was rewritten')
  await svc.settleAuthoredBackground()
  assert.deepEqual(seedEventOf(instance._id).data, beforeSeed, 'the earlier opening is kept')
  assert.deepEqual(savedInstanceOf(instance._id).group_context.opening_lines, [{ name: 'Elena', text: OPENING_TEXT }])
})

await check('D settings: a message sent during the translation leaves the seed untouched', async () => {
  const { instance } = await seedSave(null)
  const beforeSeed = clone(seedEventOf(instance._id).data)
  // The first player message lands while the opening is being translated.
  setScript('group_authored_language', () => {
    const texts = textsFromRequest(calls.at(-1)?.messages ?? [])
    if (texts.includes(OPENING_TEXT) && !coll('events').rows.some((row) => row.sequence === 2)) {
      coll('events').rows.push({ _id: new ObjectId(), instance_id: clone(instance._id), player_id: clone(PLAYER), sequence: 2, data: { player_input: 'Hi.', ai_response: '' } })
    }
    return answerFor(texts, 'pt')
  })
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' })
  assert.equal(response.opening_changed, undefined, 'the first message wins')
  await svc.settleAuthoredBackground()
  assert.deepEqual(seedEventOf(instance._id).data, beforeSeed, 'the seed event is untouched')
})

await check('D settings: an English choice stands even when a translation fails', async () => {
  const { instance } = await seedSave('pt')
  setScript('group_authored_language', 'garbage')
  const response = await instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'en' })
  assert.equal(response.reply_language, 'en')
  assert.equal(response.opening_changed, true, 'English restores the authored lines without any call')
  const saved = coll('world_instances').rows.find((row) => row._id.equals(instance._id))!
  assert.equal(saved.reply_language, undefined, 'English is stored as absence')
  assert.equal(saved.reply_language_source, 'player')
  assert.equal(seedEventOf(instance._id).data.ai_response, `Elena: ${OPENING_TEXT}`)
  await svc.settleAuthoredBackground()
})

await check('D settings: the opening rewrite returns before the description/roles fill', async () => {
  const { instance } = await seedSave(null)
  const gate = deferred<ScriptAnswer>()
  let markStarted!: () => void
  const fillStarted = new Promise<void>((resolve) => { markStarted = resolve })
  let pending: string[] = []
  // The opening batch answers at once; the non-opening batch is held open, so
  // only the background fill can still be pending after the route returns.
  setScript('group_authored_language', () => {
    const texts = textsFromRequest(calls.at(-1)?.messages ?? [])
    if (texts.includes(OPENING_TEXT)) return answerFor(texts, 'pt')
    pending = texts
    markStarted()
    return gate.promise
  })
  const outcome = await Promise.race([
    instanceService.updateSettings(instance._id.toHexString(), PLAYER_ID, { reply_language: 'pt' }).then(() => 'returned' as const),
    Bun.sleep(300).then(() => 'held' as const),
  ])
  assert.equal(outcome, 'returned', 'the settings route must not wait for the description/roles fill')
  const started = await Promise.race([fillStarted.then(() => true), Bun.sleep(1000).then(() => false)])
  assert.ok(started, 'the fill must start in the background')
  gate.resolve(answerFor(pending, 'pt'))
  await svc.settleAuthoredBackground()
})

// ── E. English byte identity ────────────────────────────────────────────────
await check('E english create: no model call at all and the seed event is the authored text', async () => {
  resetStore(); clearCalls(); logged.length = 0; scripts.clear()
  const tpl = resetWorld()
  const instance = instanceDocument(tpl)
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()
  const event = seedEventOf(instance._id)
  assert.equal(calls.length, 0, 'an English create makes no model call')
  assert.deepEqual(Object.keys(event.data).sort(), ['ai_response', 'flag_mutations', 'group_state_after', 'lines', 'model_used', 'player_input', 'state_mutations', 'tokens_in', 'tokens_out'])
})

await check('E an English re-seed keeps the save\'s own group_context opening lines', async () => {
  resetStore(); clearCalls(); logged.length = 0; scripts.clear()
  const tpl = resetWorld()
  const kept = {
    static_prompt: 'authored static', player: 'Test Player', topics: ['The weekend'],
    opening_lines: [{ name: 'Elena', text: 'A line the save already had.' }],
  }
  const instance = instanceDocument(tpl, { group_context: clone(kept) })
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()
  const event = seedEventOf(instance._id)
  assert.equal(event.data.ai_response, 'Elena: A line the save already had.', 'the save\'s line is shown')
  assert.equal(event.data.lines[0].text, 'A line the save already had.', 'the lines block keeps it too')
  assert.deepEqual(instance.group_context, kept, 'group_context is kept whole')
  assert.equal(calls.length, 0, 'English makes no call')
})

// ── F. the frames the app reads to draw its "Chat language" row (§9) ────────
// An English group chat has no `groupEntry` to translate, so before this fix it
// never carried `reply_languages` and the row never appeared. The pair must ride
// on every group frame while the group switch is on, and on none while it is off.
const GROUP_FIELDS_EN = {
  reply_language: 'en',
  reply_languages: [
    { code: 'en', label: 'English' },
    { code: 'pt', label: 'Português' },
    { code: 'es', label: 'Español' },
  ],
}

type Frame = { type?: string; data?: Record<string, unknown> }

function socketFixture() {
  const frames: Frame[] = []
  const socket = {
    raw: { send: () => undefined },
    data: { _user: { id: PLAYER_ID, tier: 'free' }, jwt: { verify: async () => false }, query: {} },
    send: (text: string) => { frames.push(JSON.parse(text) as Frame) },
    close: () => undefined,
  }
  return { frames, socket }
}

/** Drive the real socket handler with the save `loadInstance` would return. */
async function loadFrame(instance: Row, template: Row): Promise<Frame | undefined> {
  loadState = {
    instance, template, recentEvents: [], memories: [], characters: [],
    operation: null, eventWindow: { limit: 0, total: 0, hasOlder: false },
  }
  const { frames, socket } = socketFixture()
  await playWsService.handleMessage(socket as never, { action: 'load_instance', instance_id: instance._id.toHexString() })
  return frames.find((frame) => frame.type === 'instance_loaded')
}

await check('F load: an English group frame carries the pair while the group switch is on', async () => {
  const { tpl, instance } = await seedSave(null)
  try {
    const frame = await loadFrame(instance, tpl)
    assert.ok(frame, 'the load answered')
    assert.equal(frame!.data?.reply_language, 'en', 'the English chat names its language')
    assert.deepEqual(frame!.data?.reply_languages, GROUP_FIELDS_EN.reply_languages, 'the row has its list')
  } finally {
    loadState = null
  }
})

await check('F load: with the group switch off the frame carries no language pair', async () => {
  const { tpl, instance } = await seedSave(null)
  auditEnv.GROUP_REPLY_LANGUAGES = []
  try {
    const frame = await loadFrame(instance, tpl)
    assert.ok(frame, 'the load answered')
    assert.equal('reply_language' in (frame!.data ?? {}), false, 'no code is added')
    assert.equal('reply_languages' in (frame!.data ?? {}), false, 'no list is added, so the row stays hidden')
  } finally {
    auditEnv.GROUP_REPLY_LANGUAGES = ['pt', 'es']
    loadState = null
  }
})

await check('F create: an English group save carries the pair while the group switch is on', async () => {
  const tpl = resetWorld()
  const result = await instanceController.create({
    user: { id: PLAYER_ID, tier: 'free' } as never,
    body: { template_id: tpl._id.toHexString() },
  }) as unknown as Record<string, unknown>
  assert.equal(result.reply_language, 'en', 'the English chat names its language')
  assert.deepEqual(result.reply_languages, GROUP_FIELDS_EN.reply_languages, 'the row has its list')
  assert.equal(callsOf('group_authored_language').length, 0, 'an English create makes no call')
})

await check('F create: with the group switch off the frame carries no language pair', async () => {
  const tpl = resetWorld()
  auditEnv.GROUP_REPLY_LANGUAGES = []
  try {
    const result = await instanceController.create({
      user: { id: PLAYER_ID, tier: 'free' } as never,
      body: { template_id: tpl._id.toHexString() },
    }) as unknown as Record<string, unknown>
    assert.equal('reply_language' in result, false, 'no code is added')
    assert.equal('reply_languages' in result, false, 'no list is added, so the row stays hidden')
  } finally {
    auditEnv.GROUP_REPLY_LANGUAGES = ['pt', 'es']
  }
})

// ── G. subject gender (§8): a member's own texts follow that member ──────────
await check('G a member text is requested with its member\'s subject gender, a description without one', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  setScript('group_authored_language', () => genderAnswer(itemsFromRequest(calls.at(-1)?.messages ?? [])))
  await svc.translateGroupAuthored({
    entry: pt,
    description: EN_DESCRIPTION,
    seedCast: [
      { name: 'Hulda', role: EN_GENDERED_ROLE, group: { gender: 'female' } },
      { name: 'Salko', role: EN_GENDERED_ROLE, group: { gender: 'male' } },
    ],
  })
  const call = callsOf('group_authored_language')[0]
  const items = itemsFromRequest(call.messages)
  const description = items.find((item) => item.text === EN_DESCRIPTION)
  assert.ok(description && description.subject === undefined, 'the description carries no subject')
  assert.equal(items.filter((item) => item.text === EN_GENDERED_ROLE && item.subject === 'a woman').length, 1, 'the woman\'s role asks for a woman')
  assert.equal(items.filter((item) => item.text === EN_GENDERED_ROLE && item.subject === 'a man').length, 1, 'the man\'s role asks for a man')
  assert.ok(call.messages[0].content.includes('grammatical gender'), 'the rule names the subject gender')
})

await check('G the same role for a woman and a man is two cache keys and two renderings', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  setScript('group_authored_language', () => genderAnswer(itemsFromRequest(calls.at(-1)?.messages ?? [])))
  // Three members, two women and one man, all with the same role: the two women
  // are one item, the man is another.
  await svc.translateGroupAuthored({
    entry: pt,
    seedCast: [
      { name: 'Hulda', role: EN_GENDERED_ROLE, group: { gender: 'female' } },
      { name: 'Salko', role: EN_GENDERED_ROLE, group: { gender: 'male' } },
      { name: 'Mira', role: EN_GENDERED_ROLE, group: { gender: 'female' } },
    ],
  })
  const roleRows = coll('world_derivations').rows.filter((row) => row.value.text === PT_FEMALE_ROLE || row.value.text === PT_MALE_ROLE)
  assert.equal(roleRows.length, 2, 'two genders are two keys; the second woman shares the first')
  assert.equal(await svc.localizedAuthoredText({ entry: pt, text: EN_GENDERED_ROLE, gender: 'female' }), PT_FEMALE_ROLE, 'the woman reads her own rendering')
  assert.equal(await svc.localizedAuthoredText({ entry: pt, text: EN_GENDERED_ROLE, gender: 'male' }), PT_MALE_ROLE, 'the man reads his own rendering')
})

await check('G an ungendered text\'s cache input carries no gender segment', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  setScript('group_authored_language', () => answerFor(textsFromRequest(calls.at(-1)?.messages ?? []), 'pt'))
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  const row = coll('world_derivations').rows[0]
  const digest = createHash('sha256').update(`${pt.code}\n${EN_DESCRIPTION}`, 'utf8').digest('hex')
  assert.equal(row._id, `group_authored_language:${svc.GROUP_AUTHORED_LANGUAGE_PROMPT_VERSION}:${digest}`, 'the ungendered input is exactly code + text')
  assert.notEqual(svc.cacheInput(pt, EN_DESCRIPTION, 'female'), svc.cacheInput(pt, EN_DESCRIPTION), 'a gendered input differs from the ungendered one')
})

await check('G the prompt version is 4 and the cache key changes with it', async () => {
  resetWorld()
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  scriptFor('pt')
  await svc.translateAuthored({ entry: pt, text: EN_DESCRIPTION })
  const row = coll('world_derivations').rows[0]
  const digest = createHash('sha256').update(`${pt.code}\n${EN_DESCRIPTION}`, 'utf8').digest('hex')
  // (e) stored card and opening renderings made without the variety are remade.
  assert.equal(svc.GROUP_AUTHORED_LANGUAGE_PROMPT_VERSION, 4, 'the prompt version is 4')
  assert.equal(row._id, `group_authored_language:4:${digest}`, 'the stored key carries version 4')
  assert.notEqual(row._id, `group_authored_language:3:${digest}`, 'a version-3 key is never served for the new prompt')
})

await check('G the read path finds what the fill stored for each member (real fill → real read)', async () => {
  const tpl = groupTemplate({
    seed_cast: [
      { name: 'Hulda', role: EN_GENDERED_ROLE, group: { age: 41, gender: 'female', talkativeness: 4, speech: 'Dry.', wants: 'Sleep.', start_bond: 'acquaintance' } },
      { name: 'Salko', role: EN_GENDERED_ROLE, group: { age: 44, gender: 'male', talkativeness: 4, speech: 'Dry.', wants: 'Sleep.', start_bond: 'acquaintance' } },
    ],
  })
  resetWorld({ template: tpl })
  const pt = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ['pt'], ['pt'])
  setScript('group_authored_language', () => genderAnswer(itemsFromRequest(calls.at(-1)?.messages ?? [])))
  // The fill the seed and the settings route write.
  await svc.translateGroupAuthored({ entry: pt, description: tpl.description, seedCast: tpl.seed_cast })
  // The read the load does, with the member's identity only (no gender on the card).
  const characters = [
    { canonical_name: 'Hulda', role: EN_GENDERED_ROLE },
    { canonical_name: 'Salko', role: EN_GENDERED_ROLE },
  ]
  const localized = await svc.localizeGroupPayload({ template: tpl as never, characters, entry: pt })
  const cards = localized.characters ?? []
  assert.equal(cards[0].role, PT_FEMALE_ROLE, 'the woman\'s card reads her own rendering')
  assert.equal(cards[1].role, PT_MALE_ROLE, 'the man\'s card reads his own rendering')
})

// ── H. the opening lines carry their speaker's gender (§8) ──────────────────
/** A template whose opening has one English line spoken by a woman and by a man,
 *  plus a line by a member with no authored gender. */
function openingTemplate(): Row {
  const statuses = { morning: EN_STATUS, afternoon: EN_STATUS, evening: EN_STATUS, night: EN_STATUS }
  return groupTemplate({
    opening_lines: [
      { name: 'Elena', text: EN_OPENING_GENDERED },
      { name: 'Salko', text: EN_OPENING_GENDERED },
      { name: 'Jess', text: EN_OPENING_PLAIN },
    ],
    seed_cast: [
      { name: 'Elena', role: EN_ROLE, persona: 'Warm and teasing.', statuses, group: { age: 28, gender: 'female', talkativeness: 5, speech: 'Teasing.', wants: 'Closeness.', start_bond: 'acquaintance' } },
      { name: 'Salko', role: EN_ROLE, persona: 'Dry.', statuses, group: { age: 31, gender: 'male', talkativeness: 4, speech: 'Dry.', wants: 'Sleep.', start_bond: 'acquaintance' } },
      { name: 'Jess', role: 'friend', persona: 'Bold.', group: { age: 30, talkativeness: 6, speech: 'Fast.', wants: 'Fun.', start_bond: 'acquaintance' } },
    ],
  })
}

/** A cast member as `groupOpeningShown` reads it: its name and its authored gender. */
function memberOf(name: string, gender?: 'male' | 'female') {
  return {
    id: new ObjectId().toHexString(),
    name,
    group: { age: 30, talkativeness: 5, speech: 'Dry.', wants: 'Sleep.', start_bond: 'acquaintance', ...(gender ? { gender } : {}) },
  }
}

/** The request's item array exactly as sent: a member's item is `{text, subject}`. */
function rawItemsFromRequest(messages: Array<{ content: string }> | undefined): unknown[] {
  const match = String(messages?.[1]?.content ?? '').match(/<authored>\n([\s\S]*)\n<\/authored>/)
  if (!match) return []
  try {
    const parsed: unknown = JSON.parse(match[1])
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

await check('H create: each opening line is requested with its speaker\'s subject and shown its own rendering', async () => {
  resetWorld({ template: openingTemplate() })
  const tpl = coll('world_templates').rows[0]
  const instance = instanceDocument(tpl, { reply_language: 'pt', reply_language_source: 'player' })
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  setScript('group_authored_language', () => openingAnswer(itemsFromRequest(calls.at(-1)?.messages ?? [])))
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()

  // (a) the woman's line carries "a woman", the man's line "a man".
  const openingCall = callsOf('group_authored_language')
    .find((call) => itemsFromRequest(call.messages).some((item) => item.text === EN_OPENING_GENDERED))
  assert.ok(openingCall, 'the opening is one of the calls')
  const items = itemsFromRequest(openingCall!.messages)
  assert.equal(items.filter((item) => item.text === EN_OPENING_GENDERED && item.subject === 'a woman').length, 1,
    'the woman\'s line asks for a woman')
  assert.equal(items.filter((item) => item.text === EN_OPENING_GENDERED && item.subject === 'a man').length, 1,
    'the man\'s line asks for a man')

  // Each shown line is its own rendering: the same English line is "acordada" for
  // Elena and "acordado" for Salko — the live bug (run 5) is here asserted on.
  const event = seedEventOf(instance._id)
  assert.equal(event.data.ai_response, `Elena: ${PT_OPENING_FEMALE}\nSalko: ${PT_OPENING_MALE}\nJess: ${PT_OPENING_PLAIN}`,
    'every line is shown in its own speaker\'s gender')
  assert.deepEqual(instance.group_context.opening_lines, [
    { name: 'Elena', text: PT_OPENING_FEMALE },
    { name: 'Salko', text: PT_OPENING_MALE },
    { name: 'Jess', text: PT_OPENING_PLAIN },
  ])
  // The witness stays the authored English, each line with its own character.
  assert.deepEqual(event.data.witness, {
    lang: 'pt',
    player_input: '',
    lines: [
      { character_id: coll('characters').rows.find((c) => c.canonical_name === 'Elena')!._id.toHexString(), text: EN_OPENING_GENDERED },
      { character_id: coll('characters').rows.find((c) => c.canonical_name === 'Salko')!._id.toHexString(), text: EN_OPENING_GENDERED },
      { character_id: coll('characters').rows.find((c) => c.canonical_name === 'Jess')!._id.toHexString(), text: EN_OPENING_PLAIN },
    ],
  }, 'the witness is the authored English, unchanged')
  assert.equal(event.data.witness_status, undefined)
})

await check('H the same text by a woman and by a man is two keys and two renderings; one gender still goes out once', async () => {
  resetWorld({ template: openingTemplate() })
  const tpl = coll('world_templates').rows[0]
  const instance = instanceDocument(tpl, { reply_language: 'pt', reply_language_source: 'player' })
  coll('world_instances').rows.push(clone(instance))
  seedCharacters(instance)
  setScript('group_authored_language', () => openingAnswer(itemsFromRequest(calls.at(-1)?.messages ?? [])))
  await seedGroupOpening(instance as never, tpl as never, 'Test Player')
  await svc.settleAuthoredBackground()

  // (b) the two renderings are stored under two keys.
  const rendered = coll('world_derivations').rows.map((row) => row.value.text)
  assert.ok(rendered.includes(PT_OPENING_FEMALE), 'the woman\'s rendering is cached')
  assert.ok(rendered.includes(PT_OPENING_MALE), 'the man\'s rendering is cached')
  assert.equal(coll('world_derivations').rows.filter(
    (row) => row.value.text === PT_OPENING_FEMALE || row.value.text === PT_OPENING_MALE,
  ).length, 2, 'two genders are two keys')

  // A second woman with the same line: ONE item for women, one for the man.
  resetWorld()
  const pt = effectiveReplyLanguage('pt', ['pt', 'es'])!
  setScript('group_authored_language', () => openingAnswer(itemsFromRequest(calls.at(-1)?.messages ?? [])))
  const authored = [
    { name: 'Elena', text: EN_OPENING_GENDERED },
    { name: 'Salko', text: EN_OPENING_GENDERED },
    { name: 'Mira', text: EN_OPENING_GENDERED },
  ]
  const opening = await groupOpeningShown(authored, [memberOf('Elena', 'female'), memberOf('Salko', 'male'), memberOf('Mira', 'female')] as never, pt)
  const items = itemsFromRequest(callsOf('group_authored_language')[0].messages)
  assert.equal(items.filter((item) => item.text === EN_OPENING_GENDERED).length, 2, 'two genders, two items; the second woman shares the first')
  assert.deepEqual(opening.shown.map((line) => line.text), [PT_OPENING_FEMALE, PT_OPENING_MALE, PT_OPENING_FEMALE],
    'each shown line is its own rendering')
})

await check('H a speaker with no authored gender keeps today\'s ungendered request and key', async () => {
  resetWorld()
  const pt = effectiveReplyLanguage('pt', ['pt', 'es'])!
  setScript('group_authored_language', () => openingAnswer(itemsFromRequest(calls.at(-1)?.messages ?? [])))
  // (c) nobody's line: a plain string in the request, today's key.
  const opening = await groupOpeningShown([{ name: 'Jess', text: EN_OPENING_PLAIN }], [memberOf('Jess')] as never, pt)
  assert.equal(opening.shown[0].text, PT_OPENING_PLAIN, 'the line is still translated')
  const raw = rawItemsFromRequest(callsOf('group_authored_language')[0].messages)
  assert.equal(typeof raw[0], 'string', 'an ungendered item is a plain string, as before')
  const digest = createHash('sha256').update(`${pt.code}\n${EN_OPENING_PLAIN}`, 'utf8').digest('hex')
  assert.equal(coll('world_derivations').rows[0]._id, `group_authored_language:${svc.GROUP_AUTHORED_LANGUAGE_PROMPT_VERSION}:${digest}`,
    'the key is exactly code + text, no gender segment')
})

if (fail > 0) {
  console.log(`\ngroup authored language audit: ${pass} passed, ${fail} failed`)
  process.exit(1)
}

if (process.argv.includes('--bites')) {
  await runBites()
} else {
  console.log(`\ngroup authored language audit: ${pass} passed, 0 failed`)
}

// ── bites ──────────────────────────────────────────────────────────────────
type Edit = [file: string, from: string, to: string]
type Mutation = { name: string; check: string; edits: Edit[] }

async function runBites() {
  const root = await mkdtemp(join(import.meta.dir, '.group-authored-language-bites-'))
  const server = new URL('..', import.meta.url).pathname
  const AUDIT = 'scripts/group-authored-language-audit.ts'
  const svcFile = 'src/services/group-chat/authored-language.ts'
  const instanceFile = 'src/services/group-chat/instance.ts'
  const instanceServiceFile = 'src/services/instance.service.ts'
  const controllerFile = 'src/controllers/instance.controller.ts'
  const wsFile = 'src/services/play-ws.service.ts'

  const mutations: Mutation[] = [
    { name: '1 a read waits for a model', check: 'A reading is cache-first: a stored rendering wins, a miss is the authored text',
      edits: [[svcFile, "  const stored = (await cachedAuthoredText(params.entry, text, params.gender))\n    ?? (params.gender ? await cachedAuthoredText(params.entry, text) : undefined)\n    ?? text", '  const stored = await translateAuthored({ entry: params.entry, text })']] },
    { name: '2 the requested language is not sent', check: 'B one structured batch call at temperature 0 on the witness model, 8 s budget',
      edits: [[svcFile, '`REQUESTED LANGUAGE: ${entry.name}`', '`REQUESTED LANGUAGE: English`']] },
    { name: '3 a blank answer is accepted', check: 'B a blank answer is refused and the authored text is kept',
      edits: [[svcFile, "{ player: '', prose: items[index].text },", "{ player: '', prose: '' },"]] },
    { name: '4 the cache key ignores the language', check: 'A reading is cache-first: a stored rendering wins, a miss is the authored text',
      edits: [[svcFile, 'return gender ? `${entry.code}\\n${gender}\\n${text}` : `${entry.code}\\n${text}`', 'return gender ? `${gender}\\n${text}` : text']] },
    { name: '5 the seed does not translate the opening', check: "C create: the opening is shown in the chat's language, witness is the authored English",
      edits: [[instanceFile, '  const translated = await translateAuthoredItems({ entry, items, people })', '  const translated = new Map<string, string>()']] },
    { name: '6 the witness is the shown text, not the authored English', check: "C create: the opening is shown in the chat's language, witness is the authored English",
      edits: [[instanceFile, 'lines: authored.map(line => ({ character_id:', 'lines: shown.map(line => ({ character_id:']] },
    { name: '7 a failure is written as a witness', check: 'C create: a failed opening translation shows the authored line and marks no witness copy',
      edits: [[instanceFile, "witnessFields: authored.length && shown.length ? { witness_status: 'failed' } : {},", "witnessFields: { witness: { lang: entry.code, player_input: '', lines: [] } },"]] },
    { name: '8 the settings route never fills the cache', check: 'D settings: the language change fills the cache the load reads',
      edits: [[instanceServiceFile, '        runAuthoredBackground(warmGroupAuthored(result, groupNext))', '        void groupNext']] },
    { name: '9 the settings route ignores whether the chat has a message', check: 'D settings: a chat past its opening leaves the seed untouched on a language change',
      edits: [[instanceServiceFile, 'if (groupPrevious?.code !== groupNext?.code && await groupHasNoPlayerMessage(result))', 'if (groupPrevious?.code !== groupNext?.code)']] },
    { name: '10 the group frame still shows the solo languages', check: 'D settings: with the group switch off, reply_languages is empty',
      edits: [['src/utils/reply-language.ts', 'return enabledGroupReplyLanguages(groupCodes, enabledCodes).find((entry) => entry.code === code)', 'return enabledReplyLanguages(enabledCodes).find((entry) => entry.code === code)']] },
    { name: '11 a payload reads one text at a time', check: 'A a payload reads every text with one find, never one per text',
      edits: [[svcFile,
        "    const rows = await mongoColl.worldDerivations().find({ _id: { $in: [...keys] } }).toArray()",
        "    const rows: any[] = []\n    for (const key of keys) { const row = await mongoColl.worldDerivations().findOne({ _id: key }); if (row) rows.push(row) }"]] },
    { name: '12 create awaits the non-opening fill', check: 'C create returns without waiting for the non-opening fill',
      edits: [[instanceFile, '    runAuthoredBackground(fill)', '    await fill']] },
    { name: '13 the settings route awaits the fill', check: 'D settings: the opening rewrite returns before the description/roles fill',
      edits: [[instanceServiceFile, '        runAuthoredBackground(warmGroupAuthored(result, groupNext))', '        await warmGroupAuthored(result, groupNext)']] },
    { name: '14 a wrong-length answer is accepted', check: 'C a wrong-length answer at create caches nothing',
      edits: [[svcFile, "if (!Array.isArray(rawItems) || rawItems.length !== items.length) return { reason: 'length' }", "if (!Array.isArray(rawItems)) return { reason: 'length' }"]] },
    { name: '15 an English re-seed shows the template lines', check: "E an English re-seed keeps the save's own group_context opening lines",
      edits: [[instanceFile, 'ai_response: group_context.opening_lines.map(line =>', 'ai_response: authoredLines.map(line =>']] },
    { name: '16 the fill goes back to one call per text', check: 'C a fresh create makes exactly two calls; the same template again makes none',
      edits: [[svcFile, '  await translateAuthoredItems({ entry, items, people }, params.deps ?? {})', '  await Promise.all(items.map((item) => translateAuthored({ entry, text: item.text, people }, params.deps ?? {})))']] },
    { name: '17 a cached text is asked again', check: 'C a fresh create makes exactly two calls; the same template again makes none',
      edits: [[svcFile, '      if (hit !== undefined) shown.set(itemKey(item), hit)', '      if (false && hit !== undefined) shown.set(itemKey(item), hit)']] },
    // The chunking (§8): each mutation sends the batch another way than in
    // parallel chunks, which is exactly what timed out on the live card.
    { name: '30 the chunks are sent one after another', check: 'B 41 texts go out as ceil(41/8) = 6 calls, ALL before any answer arrives',
      edits: [
        [svcFile, '    await Promise.all(chunkItems(missing, GROUP_AUTHORED_LANGUAGE_CHUNK).map(async (chunk) => {', '    for (const chunk of chunkItems(missing, GROUP_AUTHORED_LANGUAGE_CHUNK)) {'],
        [svcFile, '        await storeAuthored(entry, item, translation)\n      }))\n    }))', '        await storeAuthored(entry, item, translation)\n      }))\n    }'],
      ] },
    { name: '31 a failed chunk drops the whole batch', check: 'B one chunk timing out keeps the others and leaves only its own texts authored, logged once',
      edits: [[svcFile, '      const accepted = await renderAuthored(chunk, entry, people, deps)', '      const accepted = await renderAuthored(missing, entry, people, deps)']] },
    { name: '32 the whole batch is one call, the chunk size ignored', check: 'B 41 texts go out as ceil(41/8) = 6 calls, ALL before any answer arrives',
      edits: [[svcFile, '    await Promise.all(chunkItems(missing, GROUP_AUTHORED_LANGUAGE_CHUNK).map(async (chunk) => {', '    await Promise.all(chunkItems(missing, missing.length).map(async (chunk) => {']] },
    { name: '33 the chunk size is not 8', check: 'B the chunk size is 8 texts',
      edits: [[svcFile, 'export const GROUP_AUTHORED_LANGUAGE_CHUNK = 8', 'export const GROUP_AUTHORED_LANGUAGE_CHUNK = 16']] },
    { name: '34 a timed-out chunk logs more than once', check: 'B one chunk timing out keeps the others and leaves only its own texts authored, logged once',
      edits: [[svcFile, "      log.warn('group_authored_language.failed', { code: entry.code, reason: 'timeout', count: items.length - accepted.size })", "      log.warn('group_authored_language.failed', { code: entry.code, reason: 'timeout', count: items.length - accepted.size })\n      log.warn('group_authored_language.failed', { code: entry.code, reason: 'timeout', count: items.length - accepted.size })"]] },
    // The subject gender (§8): each mutation drops one half of the fix — the key,
    // the request, the read or the dedupe — and the matching check must reject it.
    { name: '40 the cache key ignores the gender', check: 'G the same role for a woman and a man is two cache keys and two renderings',
      edits: [[svcFile, 'return gender ? `${entry.code}\\n${gender}\\n${text}` : `${entry.code}\\n${text}`', 'return `${entry.code}\\n${text}`']] },
    { name: '41 the request carries no subject', check: 'G a member text is requested with its member\'s subject gender, a description without one',
      edits: [[svcFile, "function subjectOf(gender: AuthoredGender | undefined): string | undefined {\n  if (gender === 'male') return 'a man'\n  if (gender === 'female') return 'a woman'\n  if (gender === 'non_binary') return 'a non-binary person'\n  return undefined\n}", "function subjectOf(_gender: AuthoredGender | undefined): string | undefined {\n  return undefined\n}"]] },
    { name: '42 the read path computes the key without gender', check: 'G the read path finds what the fill stored for each member (real fill → real read)',
      edits: [[svcFile,
        "  const key = cacheInput(params.entry, text, params.gender)\n  if (params.warm?.values.has(key)) return params.warm.values.get(key) as string\n  const stored = (await cachedAuthoredText(params.entry, text, params.gender))\n    ?? (params.gender ? await cachedAuthoredText(params.entry, text) : undefined)\n    ?? text",
        "  const key = cacheInput(params.entry, text)\n  if (params.warm?.values.has(key)) return params.warm.values.get(key) as string\n  const stored = (await cachedAuthoredText(params.entry, text)) ?? text"]] },
    { name: '43 the dedupe merges two genders', check: 'G the same role for a woman and a man is two cache keys and two renderings',
      edits: [[svcFile,
        "    const key = itemKey(item)\n    if (seen.has(key)) continue\n    seen.add(key)\n    distinct.push(item)",
        "    if (seen.has(item.text)) continue\n    seen.add(item.text)\n    distinct.push(item)"]] },
    // The dialect (§8): the request names the registry's variety, and stored
    // renderings made without it are remade by the version bump.
    { name: '44 the translator drops the variety', check: 'B the request names the language’s registry variety, and only when it has one',
      edits: [[svcFile, '...(entry.variety ? [`VARIETY (use it in every item): Use ${entry.variety}.`] : []),', '...([]),']] },
    { name: '45 the prompt version stays at 3', check: 'G the prompt version is 4 and the cache key changes with it',
      edits: [[svcFile, 'export const GROUP_AUTHORED_LANGUAGE_PROMPT_VERSION = 4', 'export const GROUP_AUTHORED_LANGUAGE_PROMPT_VERSION = 3']] },
    // The settings rewrite (§8): each mutation breaks one guard or one write the
    // new behaviour rests on.
    { name: '18 a language change never rewrites the opening', check: 'D settings en→pt: the seed event and group_context are rewritten in pt, witness is the authored English',
      edits: [[instanceServiceFile, '        openingChanged = await rewriteGroupOpeningLanguage({ instance: result, entry: groupNext ?? null })', '        openingChanged = false']] },
    // Both the before and the after check must go: the write-time one alone
    // would still catch a lock held throughout the translation.
    { name: '19 the rewrite ignores the running generation lock', check: 'D settings: a running generation leaves the seed untouched',
      edits: [[instanceFile, '    if (await generationHoldsSave()) return false\n', '\n']] },
    // Only the second look: the first one runs before the translation, so it
    // cannot see a message that lands during it.
    { name: '20 the rewrite ignores a newer event', check: 'D settings: a message sent during the translation leaves the seed untouched',
      edits: [[instanceFile, '    if (await hasNewerEvent()) return false\n\n    const now = new Date()', '    const now = new Date()']] },
    // A failed translation leaves the authored lines in place, so both the
    // early return and the "nothing changed" test stand between it and a write.
    { name: '21 a failed translation is written anyway', check: 'D settings: a failed translation leaves the previous opening',
      edits: [
        [instanceFile, "    if (entry && opening.witnessFields.witness_status === 'failed') return false\n", '\n'],
        [instanceFile, '      ? witness?.lang === opening.witnessFields.witness!.lang', '      ? false'],
        [instanceFile, '    if (seedText === shownText && witnessMatches) return false', '    if (false) return false'],
      ] },
    { name: '22 English keeps the witness', check: 'D settings pt→en: the authored lines come back and the witness is removed',
      edits: [[instanceFile, "    else {\n      unset['data.witness'] = ''\n      unset['data.witness_status'] = ''\n    }", '    else {}']] },
    { name: '23 the rewrite leaves group_context alone', check: 'D settings en→pt: the seed event and group_context are rewritten in pt, witness is the authored English',
      edits: [[instanceFile, "{ $set: { 'group_context.opening_lines': opening.shown } },", "{ $set: { 'group_context.opening_lines': opening.authored } },"]] },
    { name: '24 the rewrite leaves the lines block untimed', check: 'D settings en→pt: the seed event and group_context are rewritten in pt, witness is the authored English',
      edits: [[instanceFile, '    lines: timeLines(openingLines, members, now),', '    lines: [],']] },
    // Both the read guard and the write fence stand between an edited opening
    // and the rewrite.
    { name: '25 the rewrite overwrites an edited opening', check: 'D settings: an opening the player edited is never rewritten',
      edits: [
        [instanceFile, "    if (!seed || seed.data?.model_used !== 'seed' || seed.is_user_edited) return false", "    if (!seed || seed.data?.model_used !== 'seed') return false"],
        [instanceFile, "sequence: 1, is_user_edited: { $ne: true }, 'data.ai_response': seedText },", "sequence: 1, 'data.ai_response': seedText },"],
      ] },
    { name: '26 the rewrite writes the seed event but not its text', check: 'D settings en→pt: the seed event and group_context are rewritten in pt, witness is the authored English',
      edits: [[instanceFile, "          'data.ai_response': ai_response,", "          'data.ai_response': seedText,"]] },
    { name: '27 the rewrite answers nothing when it rewrote', check: 'D settings: a group save accepts a language and remembers the account preference',
      edits: [[instanceServiceFile, '        openingChanged = await rewriteGroupOpeningLanguage({ instance: result, entry: groupNext ?? null })', '        await rewriteGroupOpeningLanguage({ instance: result, entry: groupNext ?? null })']] },
    // §9: the pair rides on every group frame. Each mutation restores the old
    // gate — the pair only inside the `groupEntry` branch — in one file.
    { name: '28 the load hides the pair from an English group', check: 'F load: an English group frame carries the pair while the group switch is on',
      edits: [
        [wsFile, "          if (isGroup) {\n            responseState = { ...responseState, ...(groupFrameLanguageFields(state.instance) ?? {}) }\n          }\n", ''],
        [wsFile, "              ...(localized.characters !== undefined ? { characters: localized.characters as never } : {}),\n            }\n", "              ...(localized.characters !== undefined ? { characters: localized.characters as never } : {}),\n              ...(groupFrameLanguageFields(state.instance) ?? {}),\n            }\n"],
      ] },
    // The opening's speaker gender (§8): each mutation drops one half of the fix.
    { name: '46 the opening drops its speaker\'s gender', check: 'H create: each opening line is requested with its speaker\'s subject and shown its own rendering',
      edits: [[instanceFile,
        '    const gender = memberGender(members.find(member => member.name === line.name))\n    return gender ? { text: line.text, gender } : { text: line.text }',
        '    return { text: line.text }']] },
    { name: '47 the opening reads its text back by plain text', check: 'H create: each opening line is requested with its speaker\'s subject and shown its own rendering',
      edits: [[instanceFile,
        '  const shown = authored.map((line, index) => ({ ...line, text: translated.get(authoredItemKey(items[index])) ?? line.text }))',
        '  const shown = authored.map(line => ({ ...line, text: new Map(authored.map((l, i) => [l.text, translated.get(authoredItemKey(items[i])) ?? l.text])).get(line.text) as string }))']] },
    { name: '29 create hides the pair from an English group', check: 'F create: an English group save carries the pair while the group switch is on',
      edits: [
        [controllerFile, "import { groupFrameLanguageFields, localizeGroupPayload } from '../services/group-chat/authored-language'", "import { groupFrameLanguage, groupFrameLanguageFields, localizeGroupPayload } from '../services/group-chat/authored-language'"],
        [controllerFile, '...(groupFrameLanguageFields(result.instance) ?? {})', '...(entry ? groupFrameLanguage(result.instance) : {})'],
      ] },
  ]

  try {
    await cp(join(server, 'src'), join(root, 'src'), { recursive: true })
    await cp(join(server, 'worker'), join(root, 'worker'), { recursive: true })
    await mkdir(join(root, 'scripts'), { recursive: true })
    await cp(join(server, AUDIT), join(root, AUDIT))
    await symlink(join(server, 'node_modules'), join(root, 'node_modules'), 'dir')

    const runAudit = async () => {
      const child = Bun.spawn(['bun', '--no-env-file', 'run', AUDIT], {
        cwd: root, env: { ...process.env, NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
      })
      const timer = setTimeout(() => child.kill(9), 240_000)
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      clearTimeout(timer)
      return { stdout, stderr, code }
    }

    const clean = await runAudit()
    assert.equal(clean.code, 0, `the unmutated copy must pass:\n${clean.stdout}\n${clean.stderr}`)
    console.log(`baseline: clean copy passes (${(clean.stdout.match(/^  ok /gm) ?? []).length} checks)`)

    let bitten = 0
    for (const mutation of mutations) {
      const originals = new Map<string, string>()
      const current = new Map<string, string>()
      try {
        for (const [file, from, to] of mutation.edits) {
          const path = join(root, file)
          const text = current.get(path) ?? originals.get(path) ?? (await readFile(path, 'utf8'))
          if (!originals.has(path)) originals.set(path, text)
          assert.ok(text.includes(from), `${mutation.name}: mutation anchor missing: ${from}`)
          // Each edit applies to the result of the previous one, so a mutation
          // may need more than one change in the same file.
          const next = text.replaceAll(from, to)
          current.set(path, next)
          await writeFile(path, next)
        }
        const result = await runAudit()
        assert.notEqual(result.code, 0, `${mutation.name}: the audit accepted the broken behaviour\n${result.stdout}`)
        assert.ok(
          `${result.stdout}${result.stderr}`.includes(`FAIL ${mutation.check}`),
          `${mutation.name}: failed outside the intended check\n${result.stdout}\n${result.stderr}`,
        )
        bitten++
        console.log(`BITE ${mutation.name}: exit ${result.code}; FAIL ${mutation.check}`)
      } finally {
        for (const [path, original] of originals) await writeFile(path, original)
      }
    }
    console.log(`group authored language bites: ${bitten}/${mutations.length} mutations rejected; scratch restored and removed`)
    if (bitten !== mutations.length) process.exit(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
