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
 *
 * Pure: no database, no network.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { adultAllowed } from '../src/utils/adult-consent'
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

console.log(`reviewer-adult audit: ${passed} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
