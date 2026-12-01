/**
 * NAME MATCHING: a name matches whole, whatever its accents.
 *
 * JavaScript's `\b` is ASCII-only, so the server's `\b…\b` name patterns miss
 * every accented name: "José" does not match in "José smiled", "Álvaro" does not
 * match at the start of a line. The shared matcher (src/utils/name-match.ts)
 * draws the boundary with `[\p{L}\p{N}_]` under the `u` flag instead.
 *
 * This audit pins:
 *   (a) the matcher finds accented, multi-word and punctuated names;
 *   (b) it does NOT find a name inside a longer word;
 *   (c) the old `\b` form fails (a), so the bug is real;
 *   (d) through the real exported validator, an accented name is now found
 *       where the old code missed it;
 *   (e) ASCII names match exactly as they did before.
 *
 * --bites runs three mutants of the real sources and requires each to be caught:
 * dropping the `u` flag, swapping the lookarounds back to `\b`, and breaking one
 * migrated call site in prose-hygiene.ts back to `\b`.
 *
 *   bun --no-env-file run scripts/name-match-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { escapeRegExp, nameRegex } from '../src/utils/name-match'
import { validateProseHygiene } from '../src/utils/prose-hygiene'
import { excerptNamesPlace } from '../worker/lib/location-citation'
import { choicesNameAnyone } from '../worker/lib/metadata-extractor'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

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

/** (a) Each name is found, with its exact characters, in the sentence. */
const ACCENTED: Array<[name: string, sentence: string]> = [
  ['José', 'José smiled'],
  ['Álvaro', '\nÁlvaro stood at the gate.'],
  ['Mercè', 'Mercè, turn around.'],
  ['Chloé', 'It was Chloé.'],
  ['Máté', 'She whispered, "Máté said it first."'],
  ['Ana Clara', 'Ana Clara laughed'],
  ["D'Arcy", "D'Arcy raised a hand."],
  ['Jean-Luc', 'Jean-Luc nodded.'],
]

/** (b) The same name must not match inside a longer word. */
const NEGATIVE: Array<[name: string, sentence: string]> = [
  ['Ana', 'Anabel opened the door.'],
  ['José', 'Joséfina waved.'],
  // The new boundary is also stricter than ASCII `\b` here: old `\bJohn\b`
  // matched inside this accented word because "é" is not an ASCII word char.
  ['John', 'Johné arrived.'],
]

/** (e) ASCII parity set: the old and new forms must agree on every one. */
const ASCII_NAMES = ['John', 'Mary', 'Ana Clara', "D'Arcy", 'Jean-Luc']
const ASCII_SENTENCES = [
  'John smiled.',
  'Johnny smiled.',
  'Anabel left.',
  'Mary, wait.',
  'I saw John.',
  'Ana Clara laughed.',
  "D'Arcy raised a hand.",
  'Jean-Luc nodded.',
  'JOHN is here.',
]

type NameMatchModule = typeof import('../src/utils/name-match')

function accentedAllFound(mod: NameMatchModule): boolean {
  return ACCENTED.every(([name, sentence]) => mod.nameRegex(name).test(sentence))
}

function negativeAllClear(mod: NameMatchModule): boolean {
  return NEGATIVE.every(([name, sentence]) => !mod.nameRegex(name).test(sentence))
}

function legacyCount(name: string, sentence: string): number {
  return (sentence.match(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'gi')) || []).length
}

function modernCount(name: string, sentence: string): number {
  return (sentence.match(nameRegex(name, 'gi')) || []).length
}

// ── (a) accented, multi-word and punctuated names ───────────────────────────
check('(a) the matcher finds every accented, multi-word and punctuated name', () => {
  for (const [name, sentence] of ACCENTED) {
    assert.ok(nameRegex(name).test(sentence), `"${name}" was not found in ${JSON.stringify(sentence)}`)
  }
})

// ── (b) never inside a longer word ──────────────────────────────────────────
check('(b) a name never matches inside a longer word', () => {
  for (const [name, sentence] of NEGATIVE) {
    assert.equal(nameRegex(name).test(sentence), false, `"${name}" matched inside ${JSON.stringify(sentence)}`)
  }
})

// ── (c) the old \b form fails, so the bug is real ───────────────────────────
check('(c) the old \\b form misses "José" and "Álvaro"', () => {
  assert.equal(new RegExp(`\\bJosé\\b`).test('José smiled'), false)
  assert.equal(new RegExp(`\\bÁlvaro\\b`).test('\nÁlvaro stood at the gate.'), false)
})

// ── (d) through the real validator, an accented name is now found ───────────
const ACCENTED_REPEAT =
  '*José lifts the lantern and steps into the rain. "We go now," he says. José does not look back, and José keeps walking.*'
const ACCENTED_CAST =
  '*Álvaro steps in. Mercè follows him. Chloé waits by the door. Máté says nothing.*'

check('(d) prose hygiene counts an accented name the old \\b missed', () => {
  assert.equal((ACCENTED_REPEAT.match(/José/g) || []).length, 3, 'fixture must mention José three times')
  assert.equal(legacyCount('José', ACCENTED_REPEAT), 0, 'the old \\b form must miss José here')

  const issues = validateProseHygiene({ narrative: ACCENTED_REPEAT, characterNames: ['José'] })
  const repeated = issues.find((issue) => issue.code === 'repeated_full_character_name')
  assert.ok(repeated, `expected repeated_full_character_name, got ${issues.map((i) => i.code).join(', ')}`)
  assert.equal(repeated!.detail, 'José: 3')
})

check('(d) prose hygiene sees four accented codex names the old \\b missed', () => {
  const names = ['Álvaro', 'Mercè', 'Chloé', 'Máté']
  for (const name of names) assert.equal(legacyCount(name, ACCENTED_CAST), 0)

  const issues = validateProseHygiene({ narrative: ACCENTED_CAST, characterNames: names })
  assert.ok(
    issues.some((issue) => issue.code === 'many_codex_names_mentioned'),
    `expected many_codex_names_mentioned, got ${issues.map((i) => i.code).join(', ')}`,
  )
})

// ── (e) ASCII names match exactly as before ─────────────────────────────────
check('(e) ASCII names give identical matches before and after', () => {
  for (const name of ASCII_NAMES) {
    for (const sentence of ASCII_SENTENCES) {
      assert.equal(
        modernCount(name, sentence),
        legacyCount(name, sentence),
        `"${name}" differs on ${JSON.stringify(sentence)}`,
      )
    }
  }
})

check('(e) an ASCII name still counts the same through prose hygiene', () => {
  const narrative =
    '*John lifts the lantern and steps into the rain. "We go now," he says. John does not look back, and John keeps walking.*'
  const issues = validateProseHygiene({ narrative, characterNames: ['John'] })
  const repeated = issues.find((issue) => issue.code === 'repeated_full_character_name')
  assert.ok(repeated, `expected repeated_full_character_name, got ${issues.map((i) => i.code).join(', ')}`)
  assert.equal(repeated!.detail, 'John: 3')
})

// ── (f) the place-citation check (location-citation.ts) ─────────────────────
check('(f) a place is cited by its accented name and by a distinctive word', () => {
  assert.equal(excerptNamesPlace('Café Lumière', 'they met at the café lumière at dusk'), true)
  assert.equal(excerptNamesPlace('Mercado Central', 'el mercado central estaba lleno'), true)
  assert.equal(excerptNamesPlace('Ana', 'Anabel waited'), false)
  // These two fail on the old `\b`: a name ending in an accent, and a prefix
  // cut before one.
  assert.equal(excerptNamesPlace('Café', 'they met at the café at dusk'), true)
  assert.equal(excerptNamesPlace('Lumi', 'the lumière glowed'), false)
})

// ── (g) the deaths-wait choice check (metadata-extractor.ts) ────────────────
check('(g) a choice names a person whole, accented or not', () => {
  assert.equal(choicesNameAnyone([{ label: 'Ask José about the map' }], undefined, ['José']), true)
  assert.equal(choicesNameAnyone([{ label: 'Ask Joséphine' }], undefined, ['José']), false)
  assert.equal(choicesNameAnyone([{ label: 'Ask John' }], undefined, ['John']), true)
  assert.equal(choicesNameAnyone([{ label: 'Ask Johnson' }], undefined, ['John']), false)
})

// ── (h) no worker name pattern is still drawn with ASCII `\b` ───────────────
const NAME_MATCH_FILES = [
  'worker/lib/presence-gap-detector.ts',
  'worker/lib/character-codex-extractor.ts',
  'worker/lib/canon-revision-detector.ts',
  'worker/lib/entity-adjudicator.ts',
  'worker/lib/travel-intent.ts',
  'worker/lib/metadata-extractor.ts',
  'worker/lib/choice-grounding.ts',
  'worker/lib/location-citation.ts',
]

const LEGACY_NAME_PREFIXES = [
  '\\\\b${n}',
  '\\\\b${escaped}',
  '\\\\b${escapeRe(display)}',
  '\\\\b${escapeRe(c.display)}',
  '\\\\b${escapeRegex(referent)}',
  '\\\\b${escapeRe(name)}',
  '\\\\b${escapeRe(part)}',
  '\\\\b${escaped(name)}',
  '\\\\b${first.',
]

function legacyNamePrefixesIn(source: string): string[] {
  return LEGACY_NAME_PREFIXES.filter((prefix) => source.includes(prefix))
}

check('(h) every worker name pattern uses the Unicode boundary', () => {
  const offenders: string[] = []
  for (const file of NAME_MATCH_FILES) {
    for (const prefix of legacyNamePrefixesIn(readFileSync(join(root, file), 'utf8'))) {
      offenders.push(`${file}: ${prefix}`)
    }
  }
  assert.deepEqual(offenders, [], `legacy \\b name prefixes remain: ${offenders.join(', ')}`)
})

// ── bites: each mutation must be rejected ───────────────────────────────────
function replaceOnce(source: string, from: string, to: string, label: string): string {
  const parts = source.split(from)
  assert.equal(parts.length, 2, `anchor for "${label}" not found exactly once; update this audit`)
  return parts.join(to)
}

async function runBites(): Promise<void> {
  const mutantDir = mkdtempSync(join(tmpdir(), 'name-match-'))
  try {
    const nameMatchSource = readFileSync(join(root, 'src/utils/name-match.ts'), 'utf8')

    // Bite 1: drop the `u` flag. `\p{L}` stops being a property escape, so the
    // boundary set no longer contains letters and a name matches inside a word.
    const noU = replaceOnce(
      nameMatchSource,
      "flags.includes('u') ? flags : `${flags}u`",
      "flags.includes('u') ? flags : flags",
      'drop the u flag',
    )
    const noUFile = join(mutantDir, 'no-u.ts')
    writeFileSync(noUFile, noU)
    const noUModule = (await import(noUFile)) as NameMatchModule
    check('bite: dropping the u flag is caught by (b)', () => {
      assert.equal(negativeAllClear(noUModule), false, 'the (b) checks survived a matcher without the u flag')
    })

    // Bite 2: swap the lookarounds back to `\b`.
    const backToBoundary = replaceOnce(
      nameMatchSource,
      "(?<![\\\\p{L}\\\\p{N}_])(?:${escapedSource})(?![\\\\p{L}\\\\p{N}_])",
      '\\\\b(?:${escapedSource})\\\\b',
      'swap lookarounds for \\b',
    )
    const boundaryFile = join(mutantDir, 'word-boundary.ts')
    writeFileSync(boundaryFile, backToBoundary)
    const boundaryModule = (await import(boundaryFile)) as NameMatchModule
    check('bite: swapping the lookarounds back to \\b is caught by (a)', () => {
      assert.equal(accentedAllFound(boundaryModule), false, 'the (a) checks survived an ASCII-only boundary')
    })

    // Bite 3: break one migrated call site in prose-hygiene.ts back to `\b`.
    const hygienePath = join(root, 'src/utils/prose-hygiene.ts')
    const hygieneSource = readFileSync(hygienePath, 'utf8')
    const legacyCallSite = replaceOnce(
      hygieneSource,
      'matcher().nameRegex(needle, "gi")',
      'new RegExp(`\\\\b${matcher().escapeRegExp(needle)}\\\\b`, "gi")',
      'revert one migrated call site',
    )
      .replace('"../ai/client"', `"${root}/src/ai/client"`)
      .replace('"./narrative-styles"', `"${root}/src/utils/narrative-styles"`)
      .replaceAll('"./name-match"', `"${root}/src/utils/name-match"`)
    const hygieneFile = join(mutantDir, 'prose-hygiene.ts')
    writeFileSync(hygieneFile, legacyCallSite)
    const hygieneModule = (await import(hygieneFile)) as { validateProseHygiene: typeof validateProseHygiene }
    check('bite: a migrated call site back on \\b is caught by (d)', () => {
      const issues = hygieneModule.validateProseHygiene({
        narrative: ACCENTED_REPEAT,
        characterNames: ['José'],
      })
      assert.equal(
        issues.some((issue) => issue.code === 'repeated_full_character_name'),
        false,
        'the (d) check survived a call site reverted to \\b',
      )
    })
    // Bite 4: put one migrated worker name pattern back on `\b`.
    check('bite: a worker name pattern back on \\b is caught by (h)', () => {
      const presenceSource = readFileSync(join(root, 'worker/lib/presence-gap-detector.ts'), 'utf8')
      const legacyName = replaceOnce(
        presenceSource,
        '${NAME_START}${n},\\\\s+',
        '\\\\b${n},\\\\s+',
        'one migrated worker name pattern',
      )
      assert.ok(
        legacyNamePrefixesIn(legacyName).length > 0,
        '(h) survived a name pattern reverted to \\b',
      )
      console.log('BITE ok: a presence-gap name pattern back on \\b is caught by (h)')
    })
  } finally {
    rmSync(mutantDir, { recursive: true, force: true })
  }
}

if (process.argv.includes('--bites')) await runBites()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
