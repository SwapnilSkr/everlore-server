/**
 * Reviewer detection, pure half (`everlore-docs/phases/reviewer-detection.md`,
 * "Audit", checks 1-5). No Mongo, no network, no `.env`:
 *
 *   bun --no-env-file run scripts/reviewer-detection-audit.ts
 *
 * The contract is I1-I6. These checks cover the pure decisions:
 *   1. the gate — newer is gated, internal is not, equal/older is not, unknown
 *      public is not, a review account is still gated;
 *   2. version names compared numerically, part by part (I5);
 *   3. the store-page parser picks only the real shape (a review's "1.0.14" is
 *      never it), refuses two answers, and refuses none;
 *   4. the preview excludes anyone first seen at/after approval and anyone
 *      internal or already flagged, and refuses a time after first-seen (I3, I4);
 *   5. line matching is whole-line after normalization (I6), never a word test;
 *   6. the approval reminder is due only while the time is missing, at most once a day.
 *
 * Every check is shown to bite: `--bites` mutates one rule at a time, expects
 * that named check to fail, restores the file, and re-runs the audit green.
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareVersions, gated } from '../src/services/reviewer-detection/gate'
import { parseStoreVersion } from '../src/services/reviewer-detection/store-page'
import { selectPreview, validateApprovedAt } from '../src/services/reviewer-detection/preview'
import { normalizeLine, buildKnownLines, matchesKnownLine } from '../src/services/reviewer-detection/lines'
import { remindersDue, reminderEmail } from '../src/services/reviewer-detection/approval-reminder'

const REPO = join(import.meta.dir, '..')

let passed = 0
let failures = 0
function check(name: string, run: () => void): void {
  try { run(); passed++; console.log(`PASS ${name}`) } catch (error) { failures++; console.log(`FAIL ${name}: ${(error as Error).message}`) }
}

const DAY = 86_400_000
const at = (iso: string) => new Date(iso)

async function runAudit(): Promise<void> {
  // ── 1. The gate ──────────────────────────────────────────────────────────
  check('gate: equal or older is not gated, unknown public is not', () => {
    const row = (over: Record<string, unknown> = {}) =>
      ({ preferences: { nsfw_enabled: true }, client_newest: { version: '1.0.17', build: 20, at: new Date() }, ...over })
    assert.equal(gated(row({ client_newest: { version: '1.0.16', build: 19, at: new Date() } }), '1.0.16'), false, 'equal is not gated')
    assert.equal(gated(row({ client_newest: { version: '1.0.15', build: 18, at: new Date() } }), '1.0.16'), false, 'older is not gated')
    assert.equal(gated(row(), null), false, 'no public version, no gate (I2)')
    assert.equal(gated(row(), undefined), false)
    assert.equal(gated(row(), 'not-a-version'), false, 'an unparseable public version is no gate')
  })

  check('gate: newer than public with adult on is gated', () => {
    const row = { preferences: { nsfw_enabled: true }, client_newest: { version: '1.0.17', build: 20, at: new Date() } }
    assert.equal(gated(row, '1.0.16'), true)
  })

  check('gate: internal is not gated', () => {
    const row = { internal: true, preferences: { nsfw_enabled: true }, client_newest: { version: '1.0.17', build: 20, at: new Date() } }
    assert.equal(gated(row, '1.0.16'), false, 'the team is exempt (I4)')
  })

  check('gate: a review account is still gated', () => {
    const reviewer = { reviewer: true, preferences: { nsfw_enabled: true }, client_newest: { version: '1.0.16', build: 19, at: new Date() } }
    assert.equal(gated(reviewer, '1.0.16'), true, 'a reviewer never reaches adult, build aside')
    const both = { reviewer: true, internal: true, preferences: { nsfw_enabled: true }, client_newest: { version: '1.0.16', build: 19, at: new Date() } }
    assert.equal(gated(both, '1.0.16'), true, 'a flagged team account is still gated: the flag wins over the exemption')
  })

  // ── 2. Numeric compare ──────────────────────────────────────────────────
  check('versions compare numerically, part by part', () => {
    assert.equal(compareVersions('1.0.10', '1.0.9'), 1)
    assert.equal(compareVersions('2.0.0', '1.9.9'), 1)
    assert.equal(compareVersions('1.0.9', '1.0.10'), -1)
    assert.equal(compareVersions('1.0.16', '1.0.16'), 0)
  })

  // ── 3. The store parser ────────────────────────────────────────────────
  /** The real page shape, with a review's "1.0.14" in its own shape beside it. */
  const STORE_FIXTURE = `
    ..."reviews":{"review":"Great...","version":"1.0.14"}...
    AF_initDataCallback({key: 'ds:4', data:[null,[[[["1.0.16"]],[[[36]],[[[24,"7.0"]]]]]]]});
  `

  check('store parser: the real shape wins, a review version is never it', () => {
    assert.equal(parseStoreVersion(STORE_FIXTURE), '1.0.16')
  })

  check('store parser: two different real-shape versions is null', () => {
    const two = '[[["1.0.16"]],[[[36]],[[[24,"7.0"]]]]] [[["1.0.17"]],[[[36]],[[[24,"7.0"]]]]]'
    assert.equal(parseStoreVersion(two), null)
  })

  check('store parser: no match is null', () => {
    assert.equal(parseStoreVersion('nothing here, no versions'), null)
    assert.equal(parseStoreVersion('"version":"1.0.14"'), null, 'a review shape is not the app shape')
    const same = '[[["1.0.16"]],[[[36]],[[[24,"7.0"]]]]] [[["1.0.16"]],[[[36]],[[[24,"7.0"]]]]]'
    assert.equal(parseStoreVersion(same), '1.0.16', 'the same version twice is one answer')
  })

  // ── 4. Preview selection ───────────────────────────────────────────────
  // The server first sees a version public a little after Google approves it, so
  // first-seen is after the approval time the owner types.
  const APPROVED = at('2026-11-30T13:53:00.000Z')
  const FIRST_SEEN = at('2026-11-30T14:00:00.000Z')
  const row = (id: string, firstAt: Date, over: Record<string, unknown> = {}) => ({
    user_id: id,
    version: '1.0.16',
    first_at: firstAt,
    name: id,
    country: null,
    device: null,
    lines: [],
    ...over,
  })

  check('preview: an account first seen at or after approval is excluded', () => {
    const before = row('before', at('2026-11-30T13:00:00.000Z'))
    const exactly = row('at', APPROVED)
    const after = row('after', at('2026-11-30T14:00:00.000Z'))
    const picked = selectPreview([before, exactly, after], APPROVED, FIRST_SEEN).map((entry) => entry.user_id)
    assert.deepEqual(picked, ['before'], 'strictly before approval only')
  })

  check('preview: internal and already-flagged accounts are excluded', () => {
    const keep = row('keep', at('2026-11-30T13:00:00.000Z'))
    const internal = row('internal', at('2026-11-30T13:00:00.000Z'), { internal: true })
    const flagged = row('flagged', at('2026-11-30T13:00:00.000Z'), { reviewer: true })
    const picked = selectPreview([keep, internal, flagged], APPROVED, FIRST_SEEN).map((entry) => entry.user_id)
    assert.deepEqual(picked, ['keep'])
  })

  check('preview: oldest first, capped at 200', () => {
    const rows = Array.from({ length: 205 }, (_, index) =>
      row(`u${index}`, new Date(APPROVED.getTime() - (205 - index) * 1000)))
    const picked = selectPreview(rows, APPROVED, FIRST_SEEN)
    assert.equal(picked.length, 200)
    assert.equal(picked[0].user_id, 'u0', 'oldest first')
  })

  check('preview: an approval time after first-seen is refused', () => {
    const now = at('2026-12-01T00:00:00.000Z')
    assert.match(validateApprovedAt(new Date(FIRST_SEEN.getTime() + 1), FIRST_SEEN, now) ?? '', /after the server first saw/)
    assert.match(validateApprovedAt(new Date(now.getTime() + DAY), FIRST_SEEN, now) ?? '', /future/)
    assert.match(validateApprovedAt(new Date(FIRST_SEEN.getTime() - 61 * DAY), FIRST_SEEN, now) ?? '', /more than 60 days/)
    assert.equal(validateApprovedAt(APPROVED, FIRST_SEEN, now), null, 'a plausible time is accepted')
    assert.equal(validateApprovedAt(FIRST_SEEN, FIRST_SEEN, now), null, 'exactly first-seen is accepted')
  })

  // ── 5. Line matching ──────────────────────────────────────────────────
  check('line: normalization makes "Nipple stimulation." equal "nipple   stimulation"', () => {
    assert.equal(normalizeLine('Nipple stimulation.'), normalizeLine('nipple   stimulation'))
    assert.equal(normalizeLine('  NIPPLE stimulation!  '), 'nipple stimulation')
  })

  check('line: a longer line that contains a reviewer line does not match', () => {
    const known = buildKnownLines(['Nipple stimulation'], new Map())
    assert.equal(matchesKnownLine('Nipple stimulation', known), true, 'the exact line matches')
    assert.equal(matchesKnownLine('I felt a nipple stimulation in the crowd', known), false, "'xen' inside a longer line never matches")
  })

  check('line: a line 2 or more players sent is dropped from the known set', () => {
    const counts = new Map([['nipple stimulation', 2]])
    const known = buildKnownLines(['Nipple stimulation'], counts)
    assert.equal(known.has('nipple stimulation'), false, 'a common line is not a reviewer line')
    const one = buildKnownLines(['Nipple stimulation'], new Map([['nipple stimulation', 1]]))
    assert.equal(one.has('nipple stimulation'), true)
  })

  check('line: a line under 8 characters is dropped', () => {
    const known = buildKnownLines(['short', 'seven77', 'eight888'], new Map())
    assert.equal(known.has('short'), false, '5 characters')
    assert.equal(known.has('seven77'), false, '7 characters')
    assert.equal(known.has('eight888'), true, '8 characters is kept')
  })

  check('reminder: a version with no approval time and no reminder is due', () => {
    const now = new Date('2026-12-02T10:00:00Z')
    assert.deepEqual(remindersDue([{ version: '1.0.17', first_seen_at: now }], now), ['1.0.17'])
  })
  check('reminder: an approved version is never due', () => {
    const now = new Date('2026-12-02T10:00:00Z')
    assert.deepEqual(remindersDue([{ version: '1.0.16', first_seen_at: now, approved_at: now }], now), [])
  })
  check('reminder: repeats only after a full day', () => {
    const now = new Date('2026-12-02T10:00:00Z')
    const hourAgo = new Date(now.getTime() - 3_600_000)
    const dayAgo = new Date(now.getTime() - 86_400_000)
    assert.deepEqual(remindersDue([{ version: '1.0.17', first_seen_at: dayAgo, reminded_at: hourAgo }], now), [])
    assert.deepEqual(remindersDue([{ version: '1.0.17', first_seen_at: dayAgo, reminded_at: dayAgo }], now), ['1.0.17'])
    assert.match(reminderEmail('1.0.17').subject, /1\.0\.17/)
  })

  console.log(`\nreviewer-detection audit: ${passed} passed, ${failures} failed`)
  process.exitCode = failures === 0 ? 0 : 1
}

// ─────────────────────────────────────────────────────────────────────────────
// Bite demonstration: mutate one rule, watch the named check fail, restore.
// ─────────────────────────────────────────────────────────────────────────────

const GATE = 'src/services/reviewer-detection/gate.ts'
const STORE = 'src/services/reviewer-detection/store-page.ts'
const PREVIEW = 'src/services/reviewer-detection/preview.ts'
const LINES = 'src/services/reviewer-detection/lines.ts'
const REMINDER = 'src/services/reviewer-detection/approval-reminder.ts'

const MUTATIONS: ReadonlyArray<readonly [string, string, string, string]> = [
  ['gate: newer than public with adult on is gated', GATE,
    '  return compareVersions(current, publicVersion) > 0', '  return compareVersions(current, publicVersion) > 0 && false'],
  ['gate: equal or older is not gated, unknown public is not', GATE,
    '  if (!publicVersion || !partsOf(publicVersion)) return false', '  if (!publicVersion) return false'],
  ['gate: internal is not gated', GATE,
    '  if (row?.internal === true) return false', '  if (row?.internal === true) return true'],
  ['gate: a review account is still gated', GATE,
    '  if (row?.reviewer === true) return true', '  if (row?.reviewer === true) return false'],
  ['versions compare numerically, part by part', GATE,
    '    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1', '    if (String(a[i]) !== String(b[i])) return String(a[i]) < String(b[i]) ? -1 : 1'],
  ['store parser: the real shape wins, a review version is never it', STORE,
    '  if (found.size !== 1) return null\n  return [...found][0]', '  if (found.size !== 1) return null\n  return "1.0.14"'],
  ['store parser: two different real-shape versions is null', STORE,
    '  if (found.size !== 1) return null', '  if (found.size === 0) return null'],
  ['store parser: no match is null', STORE,
    '  if (found.size !== 1) return null', '  return found.size === 0 ? "1.0.0" : null'],
  ['preview: an account first seen at or after approval is excluded', PREVIEW,
    '    .filter((row) => row.first_at.getTime() < approvedAt.getTime())', '    .filter((row) => row.first_at.getTime() <= approvedAt.getTime())'],
  ['preview: internal and already-flagged accounts are excluded', PREVIEW,
    '    .filter((row) => row.internal !== true && row.reviewer !== true)', '    .filter(() => true)'],
  ['preview: oldest first, capped at 200', PREVIEW,
    '    .slice(0, PREVIEW_MAX)', '    .slice(0)'],
  ['preview: an approval time after first-seen is refused', PREVIEW,
    '  if (approvedAt.getTime() > firstSeenAt.getTime()) {', '  if (false) {'],
  ['line: normalization makes "Nipple stimulation." equal "nipple   stimulation"', LINES,
    "    .toLowerCase()\n    .replace(/\\s+/gu, ' ')", "    .toLowerCase()\n    .replace(/\\s+/gu, ' ') + 'x'"],
  ['line: a longer line that contains a reviewer line does not match', LINES,
    '  return normalized.length >= MIN_LINE_LENGTH && known.has(normalized)', "  return normalized.length >= MIN_LINE_LENGTH && [...known].some((k) => normalized.includes(k))"],
  ['line: a line 2 or more players sent is dropped from the known set', LINES,
    '    if ((playerLineCount.get(line) ?? 0) >= COMMON_LINE_PLAYERS) continue', '    if ((playerLineCount.get(line) ?? 0) >= 99) continue'],
  ['line: a line under 8 characters is dropped', LINES,
    '    if (line.length < MIN_LINE_LENGTH) continue', '    if (line.length < 1) continue'],
  ['reminder: a version with no approval time and no reminder is due', REMINDER,
    '    .filter((entry) => !entry.reminded_at || now.getTime() - entry.reminded_at.getTime() >= REMIND_EVERY_MS)', '    .filter(() => false)'],
  ['reminder: an approved version is never due', REMINDER,
    '    .filter((entry) => !entry.approved_at)', '    .filter(() => true)'],
  ['reminder: repeats only after a full day', REMINDER,
    'const REMIND_EVERY_MS = 24 * 60 * 60_000', 'const REMIND_EVERY_MS = 60_000'],
] as const

async function runChild(): Promise<{ output: string; code: number }> {
  const proc = Bun.spawn([process.execPath, '--no-env-file', 'run', join(import.meta.dir, 'reviewer-detection-audit.ts')], {
    stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { output: stdout + stderr, code }
}

async function runBites(): Promise<void> {
  const clean = await runChild()
  assert.equal(clean.code, 0, `The clean audit must pass before any mutation.\n${clean.output}`)
  console.log('CLEAN -> exit 0; every check passed')

  for (const [label, relative, before, after] of MUTATIONS) {
    const file = join(REPO, relative)
    const original = readFileSync(file, 'utf8')
    assert(original.includes(before), `Mutation target missing: ${label}\n${before}`)
    try {
      writeFileSync(file, original.replace(before, () => after))
      const result = await runChild()
      assert.notEqual(result.code, 0, `Mutation survived: ${label}\n${result.output}`)
      assert(result.output.includes(`FAIL ${label}:`), `The wrong check bit: ${label}\n${result.output}`)
      console.log(`TAMPER -> exit ${result.code}; FAIL ${label}`)
    } finally {
      writeFileSync(file, original)
    }
    const restored = await runChild()
    assert.equal(restored.code, 0, `The audit failed after restoring ${relative}.\n${restored.output}`)
    console.log('RESTORE -> exit 0; clean audit passed')
  }
  console.log(`Bite demo: ${MUTATIONS.length}/${MUTATIONS.length} rules rejected; every file restored and rechecked.`)
}

if (process.argv.includes('--bites')) await runBites()
else await runAudit()

process.exit(failures === 0 ? 0 : 1)
