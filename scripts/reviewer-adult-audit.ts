/**
 * Review accounts never reach the adult writer (owner, 2026-11-29: "not a
 * single one of them"). Play rejected 1.0.15 over an adult group line a review
 * account got, with its toggle on.
 *
 *  (a) No live code reads the adult toggle except through `adultAllowed`, which
 *      also checks the review flag. A new read that tests
 *      `preferences.nsfw_enabled` directly, or projects it without the flag,
 *      fails here. Admin reporting and the writes are the only exceptions.
 *  (b) The route itself: a review account with its toggle on, in the adult
 *      story mode, on a turn the router calls sexual, is routed normal.
 *  (c) Reviewer detection (`everlore-docs/phases/reviewer-detection.md`,
 *      "The gate"): `adultAllowed` also reads the unreleased-build gate, so a
 *      read must project `client_newest` and `internal` or it cannot gate. A read
 *      that projects the toggle and the flag but leaves those out fails here.
 *
 * Pure: no database, no network. The unreleased-build gate reads the public
 * version from memory; it is null here, so this audit never exercises it — only
 * that the projection carries the fields it needs.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { adultAllowed, ADULT_CONSENT_PROJECTION } from '../src/utils/adult-consent'
import { NSFW_MODE } from '../src/utils/chat-modes'
import { decideIntentRoute } from '../worker/lib/intent-router'

const ROOT = join(import.meta.dir, '..')
let passed = 0
let failures = 0
function check(name: string, run: () => void): void {
  try { run(); passed++; console.log(`PASS ${name}`) } catch (error) { failures++; console.log(`FAIL ${name}: ${(error as Error).message}`) }
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return path.endsWith('.ts') ? [path] : []
  })
}

/** Files allowed to touch the toggle directly: the rule itself, types, the writes, admin reporting. */
const ALLOWED = new Set([
  'src/utils/adult-consent.ts',
  'src/models/user.model.ts',
  'src/schemas/user.schema.ts',
  'src/services/auth.service.ts',
  'src/services/reviewer-accounts.ts',
  // A write, not a read: the approval-time preview and the repeated-line alert
  // set the toggle off with the flag, exactly as the sweep does.
  'src/services/reviewer-detection/flag.ts',
  'src/services/admin-audience.ts',
  'src/services/admin-insights.ts',
  'src/services/admin-insights-players.ts',
  'src/services/admin-onboarding.ts',
])

check('every live read of the adult toggle goes through adultAllowed', () => {
  const offenders: string[] = []
  for (const file of [...sources(join(ROOT, 'src')), ...sources(join(ROOT, 'worker'))]) {
    const rel = relative(ROOT, file)
    if (ALLOWED.has(rel)) continue
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      // A direct test of the stored toggle, or a projection that leaves out the flag.
      if (/preferences\??\.nsfw_enabled/.test(line) || /'preferences\.nsfw_enabled'/.test(line)) offenders.push(`${rel}:${index + 1}`)
    })
  }
  assert.deepEqual(offenders, [], `read the toggle with adultAllowed and ADULT_CONSENT_PROJECTION: ${offenders.join(', ')}`)
})

check('a review account in the adult mode, on a sexual turn, is routed normal', () => {
  const sexualRouter = { decide: () => ({ settled: true, fallback: false, sexual: true }) } as unknown as Parameters<typeof decideIntentRoute>[0]['router']
  const route = (row: Parameters<typeof adultAllowed>[0], mode: string) => decideIntentRoute({
    router: sexualRouter, capable: true, enabled: adultAllowed(row), mode, text: 'a sexual line', recentEvents: [],
  }).sceneClassification
  const reviewer = { reviewer: true, preferences: { nsfw_enabled: true } }
  assert.equal(route(reviewer, NSFW_MODE), 'sfw', 'the adult mode')
  assert.equal(route(reviewer, 'default'), 'sfw', 'a sexual turn')
  // The same turn for a player who switched it on still goes adult, so the check can't pass by routing nobody.
  assert.equal(route({ preferences: { nsfw_enabled: true } }, NSFW_MODE), 'nsfw')
})

/**
 * The projection carries every field `adultAllowed` decides on. Without
 * `client_newest` a read cannot see the build, and without `internal` the gate
 * cannot exempt the team — either one leaves the call site silently ungated.
 */
check('the projection carries client_newest and internal, so the gate can read them', () => {
  assert.deepEqual(
    Object.keys(ADULT_CONSENT_PROJECTION).sort(),
    ['client_newest', 'internal', 'preferences.nsfw_enabled', 'reviewer'],
  )
})

/**
 * Every `ADULT_CONSENT_PROJECTION` call site is a real read the gate can use. A
 * hand-rolled projection that projects the toggle and the flag but not the build
 * fields is exactly the bug the contract names — this catches one that forgot.
 */
check('no call site builds its own projection without the gate fields', () => {
  const offenders: string[] = []
  for (const file of [...sources(join(ROOT, 'src')), ...sources(join(ROOT, 'worker'))]) {
    const rel = relative(ROOT, file)
    if (ALLOWED.has(rel)) continue
    const text = readFileSync(file, 'utf8')
    // A `projection: { ... }` whose body names keys but does not spread
    // ADULT_CONSENT_PROJECTION is re-inventing it by hand; it must carry the gate
    // fields too. `$set` writes name the same dotted key and are not a projection.
    const pattern = /projection:\s*\{[^}]*\}/gu
    for (const match of text.matchAll(pattern)) {
      const body = match[0]
      if (/ADULT_CONSENT_PROJECTION/.test(body)) continue
      const namesToggle = /preferences\.nsfw_enabled|'preferences\.nsfw_enabled'/.test(body)
      if (!namesToggle) continue
      if (!/client_newest/.test(body) || !/internal/.test(body)) offenders.push(rel)
    }
  }
  assert.deepEqual([...new Set(offenders)], [],
    `a projection names the toggle without ADULT_CONSENT_PROJECTION's client_newest/internal: ${[...new Set(offenders)].join(', ')}`)
})

console.log(`reviewer-adult audit: ${passed} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
