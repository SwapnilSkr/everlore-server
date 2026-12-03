/**
 * PLAYER ERRORS CARRY A CODE (§5 of `everlore-docs/phases/app-language.md`, #23).
 *
 * A pt/es app never shows the server's English error text: it words the error
 * itself from a machine code, and falls back to the screen's own line for any
 * error without one. So the errors a player acts on must carry their code. This
 * audit pins, with no Mongo:
 *   (a) every `HttpError(` whose message is one of the table's carries that
 *       row's code inside the same call, and every table message is still
 *       thrown somewhere (a reworded message fails here, not on a phone);
 *   (b) every `PLAYER_ERROR_CODES` entry is thrown, and the table assigns no
 *       code the list lacks;
 *   (c) the socket passes the code on as `reason`, and a code-less error has
 *       no `reason` key.
 *
 * --bites mutates the same source, one rule at a time, and requires each mutant
 * to make its check fail.
 *
 *   bun --no-env-file run scripts/error-codes-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

const { PLAYER_ERROR_CODES } = await import('../src/utils/player-error-codes')
const { HttpError } = await import('../src/utils/http-error')
const { toClientError } = await import('../src/utils/ws-error')
type ToClientError = typeof toClientError

/** The player's message → the code it must carry. Exact literals. */
const TABLE: Record<string, readonly string[]> = {
  story_busy: ['Your story is being saved. Please try again.', 'Your story is still settling. Please try again.',
    'Another story operation is still in progress. Please wait for it to finish.', 'This chat is opening. Try again in a moment.',
    'This chat is finishing a reply. Try again in a moment.', 'The chat is still settling. Try again in a moment.'],
  try_shortly: ['The draft needs a moment. Try again shortly.', 'The portrait needs a moment. Try again shortly.',
    'Too many image uploads. Try again shortly.', 'Please wait before beginning another story.',
    'Too many login attempts. Please try again later.', 'You have filed a lot of reports recently. Try again later.'],
  voices_resting: ['Their voices rest until tomorrow.'],
  painter_resting: ['The painter rests until tomorrow.'],
  world_limit: ['You are already keeping as many worlds as this membership allows.'],
  group_needs_faces: ['Every person needs a face before this group can be shared.'],
  group_lines_refused: ["Some lines in this group can't be saved. Change them and try again."],
  names_must_differ: ['Each person needs a different name.'],
  world_changed: ['This world changed while you were editing. Please reopen it.', 'This world changed while you were sharing it. Please reopen it.'],
  image_invalid: ['Choose a PNG, JPEG, WebP, or HEIC image up to 15 MB', 'Choose a PNG, JPEG, WebP, or HEIC image',
    'That image could not be read. Choose a PNG, JPEG, WebP, or HEIC image'],
  report_needs_detail: ['Tell us what is wrong so we can act on this report.'],
  report_too_long: ['Report details must be at most 1000 characters.'],
  action_length: ['Write an action between 1 and 4000 characters.'],
  line_quiet: ['This line stays quiet.'],
  moment_unseen: ['This moment stays unseen.'],
  // Worded per theme in utils/input-guard.ts, so no literal sits in the call.
  line_minor: [], line_family: [], picture_minor: [], picture_family: [],
  purchase_other_account: ['This Google Play purchase belongs to another Everlore account'],
}
/**
 * Calls whose message is shared with a code that already existed before this
 * table (the guest transfer fence). The app words that code too; it counts as
 * carrying a code.
 */
const EARLIER_CODES = new Set(['guest_transfer_pending'])

function sources(dir = join(root, 'src')): Array<{ path: string; text: string }> {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return sources(full)
    return name.endsWith('.ts') ? [{ path: relative(root, full), text: readFileSync(full, 'utf8') }] : []
  })
}

/** Each `HttpError(` call's full text, from the open paren to its match. */
function httpErrorCalls(text: string): string[] {
  const calls: string[] = []
  for (let at = text.indexOf('HttpError('); at >= 0; at = text.indexOf('HttpError(', at + 1)) {
    let depth = 0
    let quote: string | undefined
    for (let i = at + 'HttpError'.length; i < text.length; i++) {
      const c = text[i]!
      if (quote) {
        if (c === '\\') i++
        else if (c === quote) quote = undefined
        continue
      }
      if (c === "'" || c === '"' || c === '`') quote = c
      else if (c === '(') depth++
      else if (c === ')' && --depth === 0) { calls.push(text.slice(at, i + 1)); break }
    }
  }
  return calls
}

/** The message literal of a call, when its second argument is a plain string. */
function messageOf(call: string): string | undefined {
  const m = /^HttpError\(\s*\d+\s*,\s*(['"])((?:\\.|(?!\1).)*)\1/u.exec(call)
  return m ? m[2]!.replace(/\\(.)/gu, '$1') : undefined
}

let failures = 0
const pending: Array<[string, () => void | Promise<void>]> = []
function check(name: string, fn: () => void | Promise<void>) { pending.push([name, fn]) }

function checkSource(files: Array<{ path: string; text: string }>) {
  const byMessage = new Map<string, string>()
  for (const [code, messages] of Object.entries(TABLE)) for (const m of messages) byMessage.set(m, code)
  const seen = new Set<string>()
  const missing: string[] = []
  for (const file of files) {
    for (const call of httpErrorCalls(file.text)) {
      const message = messageOf(call)
      const code = message === undefined ? undefined : byMessage.get(message)
      if (!code) continue
      seen.add(message!)
      const carried = /\bcode:\s*'([a-z_]+)'/u.exec(call)?.[1]
      if (carried !== code && !(carried && EARLIER_CODES.has(carried))) missing.push(`${file.path}: "${message}" lacks code '${code}'`)
    }
  }
  assert.deepEqual(missing, [], missing.join('\n'))
  const unthrown = [...byMessage.keys()].filter((m) => !seen.has(m))
  assert.deepEqual(unthrown, [], `table messages never thrown: ${unthrown.join(' | ')}`)
}

function checkCodes(files: Array<{ path: string; text: string }>) {
  const all = files.map((f) => f.text).join('\n')
  for (const code of PLAYER_ERROR_CODES) assert.ok(all.includes(`code: '${code}'`), `${code} is never thrown`)
  for (const code of Object.keys(TABLE)) assert.ok((PLAYER_ERROR_CODES as readonly string[]).includes(code), `${code} missing from PLAYER_ERROR_CODES`)
}

function checkSocket(fn: ToClientError) {
  assert.deepEqual(fn(new HttpError(409, 'x', { code: 'story_busy' })), { code: 'CONFLICT', message: 'x', reason: 'story_busy' })
  const plain = fn(new HttpError(409, 'x'))
  assert.deepEqual(plain, { code: 'CONFLICT', message: 'x' })
  assert.ok(!('reason' in plain), 'a code-less error grew a reason key')
  assert.deepEqual(fn(new HttpError(403, 'y', { code: 'sign_in_required' })), { code: 'SIGN_IN_REQUIRED', message: 'y', reason: 'sign_in_required' })
}

const files = sources()
check('(a) every table message carries its code, and each is still thrown', () => checkSource(files))
check('(b) the codes list and the thrown codes agree', () => checkCodes(files))
check('(c) the socket passes the code on as reason', () => checkSocket(toClientError))

async function bite(name: string, fn: () => void | Promise<void>) {
  try { await fn() } catch { console.log(`BITE ok ${name}`); return }
  failures++
  console.log(`BITE MISSED ${name}`)
}

if (process.argv.includes('--bites')) {
  await bite('a story_busy call loses its code', () => {
    const target = 'src/services/llm-trace.service.ts'
    const mutant = files.map((f) => f.path !== target ? f
      : { ...f, text: f.text.replace("'Your story is being saved. Please try again.', { code: 'story_busy' })", "'Your story is being saved. Please try again.')") })
    assert.notDeepEqual(mutant, files, 'mutation did not apply')
    checkSource(mutant)
  })
  await bite('the socket drops reason', async () => {
    const original = readFileSync(join(root, 'src/utils/ws-error.ts'), 'utf8')
    const mutated = original.replace("{ reason: err.details.code }", '{}')
    assert.notEqual(mutated, original, 'mutation did not apply')
    const temp = join(root, 'src/utils/.ws-error-bite.ts')
    writeFileSync(temp, mutated)
    try {
      const mutant = await import(temp) as { toClientError: ToClientError }
      checkSocket(mutant.toClientError)
    } finally { rmSync(temp, { force: true }) }
  })
} else {
  for (const [name, fn] of pending) {
    try { await fn(); console.log(`PASS ${name}`) } catch (err) { failures++; console.log(`FAIL ${name}: ${(err as Error).message}`) }
  }
}

if (failures) { console.log(`${failures} failure(s)`); process.exit(1) }
console.log('error codes audit: ok')
