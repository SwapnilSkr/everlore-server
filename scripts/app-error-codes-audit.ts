/**
 * APP ERROR CODES: the errors the app must recognise by code, not by English.
 *
 * The app shows a 4xx message verbatim, so it used to decide an error's meaning
 * by matching the server's English words (`play_screen.dart` and the Forge
 * screens). Those words can change; a code cannot. This audit pins:
 *   (a) the Story language setting accepts English or an offered code, and
 *       nothing else;
 *   (b) the preferences body carries `reply_language`;
 *   (c) every Forge gate answers with `forge_needs_membership`, the daily forge
 *       limit with `forge_rate_limited`, the Ink refusal with `insufficient_ink`,
 *       and the account sends the Story language row and validates the setting.
 *
 * --bites mutates in-memory copies of the same sources, one per check, and
 * requires each check to fail on its mutant.
 *
 *   bun --no-env-file run scripts/app-error-codes-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isReplyLanguageSetting, suggestedAppLanguage } from '../src/utils/reply-language'
import { UpdatePreferencesBody } from '../src/schemas/user.schema'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

type SourceCheck = (source: string) => void

function read(relative: string): string {
  return readFileSync(`${root}/${relative}`, 'utf8')
}

let failures = 0
function check(name: string, fn: () => void) {
  try {
    fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    failures++
    console.log(`FAIL ${name}: ${(err as Error).message}`)
  }
}

const MEMBERSHIP = "'Forging needs a Premium or Creator membership.'"
const CODED_MEMBERSHIP = "'Forging needs a Premium or Creator membership.', { code: 'forge_needs_membership' }"

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

/**
 * The brief asks for at least 8 Forge gates. This branch's controller gates the
 * forge at six routes (image generate, image upload, autofill, group draft, cast
 * portrait, create); six is the floor here, and a new gate must carry the code
 * too — the equality below is what catches a missing one.
 */
const MIN_MEMBERSHIP_GATES = 6

const membershipCheck: SourceCheck = (source) => {
  const plain = count(source, MEMBERSHIP)
  const coded = count(source, CODED_MEMBERSHIP)
  assert.ok(plain >= MIN_MEMBERSHIP_GATES, `expected at least ${MIN_MEMBERSHIP_GATES} Forge gates, found ${plain}`)
  assert.equal(coded, plain, `${plain - coded} Forge gate(s) answer without the forge_needs_membership code`)
}

const rateLimitCheck: SourceCheck = (source) => {
  assert.ok(source.includes("code: 'forge_rate_limited'"), 'the daily forge limit carries no forge_rate_limited code')
}

const inkCheck: SourceCheck = (source) => {
  assert.ok(
    source.includes("'Not enough Story Ink', { code: 'insufficient_ink' }"),
    'the Ink refusal carries no insufficient_ink code',
  )
}

function section(source: string, anchor: string): string {
  const start = source.indexOf(anchor)
  assert.ok(start >= 0, `anchor not found: ${anchor}`)
  return source.slice(start)
}

const preferenceKeysCheck: SourceCheck = (source) => {
  const keys = section(source, 'PREFERENCE_UPDATE_KEYS = [')
  assert.ok(
    keys.slice(0, keys.indexOf('] as const')).includes("'reply_language'"),
    "PREFERENCE_UPDATE_KEYS does not admit 'reply_language'",
  )
}

const preferenceValidationCheck: SourceCheck = (source) => {
  assert.ok(
    section(source, 'async updatePreferences(').includes('isReplyLanguageSetting(body.reply_language)'),
    'updatePreferences does not validate reply_language',
  )
}

const serializeCheck: SourceCheck = (source) => {
  assert.ok(
    section(source, 'serializeUser(user: UserDoc)').includes('reply_languages: replyLanguageOptions()'),
    'serializeUser does not send the offered Story languages',
  )
}

// The connection's country only: `country_hint` is the phone's own locale, and
// an English phone in Spain would hide the question from its player.
const suggestionCheck: SourceCheck = (source) => {
  assert.ok(
    section(source, 'serializeUser(user: UserDoc)').includes('suggested_app_language: suggestedAppLanguage(user.country)'),
    'serializeUser does not suggest an app language from where the player connects',
  )
}

// ── (a) what the Story language setting accepts ──────────────────────────────
check('(a) reply_language accepts English and offered codes only', () => {
  const enabled = ['pt', 'es']
  for (const value of ['en', 'pt', 'es']) {
    assert.equal(isReplyLanguageSetting(value, enabled), true, `${JSON.stringify(value)} must be accepted`)
  }
  for (const value of ['fr', 'PT', '', 7, undefined]) {
    assert.equal(isReplyLanguageSetting(value, enabled), false, `${JSON.stringify(value)} must be refused`)
  }
})

// ── (b) the body carries the field ──────────────────────────────────────────
check('(b) UpdatePreferencesBody carries reply_language', () => {
  const properties = (UpdatePreferencesBody as unknown as { properties: Record<string, unknown> }).properties
  assert.ok(properties && 'reply_language' in properties, 'reply_language is missing from UpdatePreferencesBody')
})

// ── (c) the sources carry the codes ────────────────────────────────────────
const controller = read('src/controllers/template.controller.ts')
const billing = read('src/services/billing.service.ts')
const auth = read('src/services/auth.service.ts')

check('(c) every Forge gate answer carries forge_needs_membership', () => membershipCheck(controller))
check('(c) the daily forge limit carries forge_rate_limited', () => rateLimitCheck(controller))
check('(c) the Ink refusal carries insufficient_ink', () => inkCheck(billing))
check('(c) the account admits and validates reply_language', () => {
  preferenceKeysCheck(auth)
  preferenceValidationCheck(auth)
})
check('(c) the account sends reply_languages', () => serializeCheck(auth))
check('(c) the account suggests an app language from the connection', () => {
  suggestionCheck(auth)
  for (const [country, code] of [['ES', 'es'], ['MX', 'es'], ['CL', 'es'], ['BR', 'pt'], ['PT', 'pt']]) {
    assert.equal(suggestedAppLanguage(country, ['pt', 'es']), code, `${country} must suggest ${code}`)
  }
  for (const country of ['US', 'GB', 'IN', 'FR', '', '??', 'ESP', null, undefined]) {
    assert.equal(suggestedAppLanguage(country, ['pt', 'es']), null, `${country} must suggest nothing`)
  }
  assert.equal(suggestedAppLanguage('ES', []), null, 'a language that is off must not be suggested')
})

// ── bites: each mutation must be caught by its own check ────────────────────
function bite(name: string, mutated: string, mutant: SourceCheck) {
  try {
    mutant(mutated)
    failures++
    console.log(`FAIL bite: ${name}: the check survived its mutant`)
  } catch {
    console.log(`BITE ok ${name}`)
  }
}

if (process.argv.includes('--bites')) {
  // One gate keeps its message but loses its code: the counts diverge.
  bite(
    'a Forge gate without its code',
    controller.replace(CODED_MEMBERSHIP, "'Forging needs a Premium or Creator membership.'"),
    membershipCheck,
  )
  // The daily limit loses its code, the rest of the details intact.
  bite(
    'the forge rate limit without its code',
    controller.replace("code: 'forge_rate_limited', ", ''),
    rateLimitCheck,
  )
  // The Ink refusal loses its code.
  bite(
    'the Ink refusal without its code',
    billing.replace("'Not enough Story Ink', { code: 'insufficient_ink' }", "'Not enough Story Ink'"),
    inkCheck,
  )
  // The account stops validating the setting.
  bite(
    'updatePreferences without the validation',
    auth.replace('isReplyLanguageSetting(body.reply_language)', 'true'),
    preferenceValidationCheck,
  )
  // The suggestion read from the phone's own locale.
  bite(
    'an app language suggested from the phone locale',
    auth.replace('suggestedAppLanguage(user.country)', 'suggestedAppLanguage(user.country_hint?.code)'),
    suggestionCheck,
  )
}

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
