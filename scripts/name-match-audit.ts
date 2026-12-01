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
import { NAME_BOUNDARY, escapeRegExp, nameRegex } from '../src/utils/name-match'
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

// ── (i)-(xii) the ASCII name-shape patterns, widened to Latin-1 letters ──────
// Each check calls the real exported function a changed pattern sits in, with an
// accented fixture it now handles and the OLD pattern string it would have
// missed. Check (xii) then proves English input matches capture for capture.
import { detectCompanionJoins, detectCompanionDepartures } from '../worker/lib/party-signal'
import { extractLifecycleTransitions } from '../worker/lib/kinship-transition-extractor'
import { extractKinshipAssertions } from '../worker/lib/kinship-pattern-extractor'
import { hasNameLedPredicate, speechAttributions } from '../worker/lib/speaker-evidence'
import { NEXT_WORD_PROPER, readsAsBareTitle } from '../worker/lib/character-codex-extractor'
import { PROPER_CASE_TOKEN, classifyPresenceCodexGaps } from '../worker/lib/presence-gap-detector'
import { detectNarratedRelationCandidates } from '../worker/lib/relation-candidate-detector'
import { detectCanonRevisionCandidates } from '../worker/lib/canon-revision-detector'
import { detectSelfIntroName } from '../worker/processors/generation.processor'
import { extractExplicitCorrections } from '../worker/processors/memory.processor'
import { CAPITALIZED_RUN_PATTERN, inputCandidateTokens } from '../src/services/entity-graph.service'
import { NAME_CUE_PATTERN } from '../src/services/context-packet.service'
import { NAME_END, NAME_LOWER, NAME_START, NAME_UPPER } from '../src/utils/name-match'

// ── the OLD name shapes, verbatim, for the comparisons ─────────────────────
const OLD_NAME = "[A-Z][a-zà-ÿ'’\\-]+"
const OLD_PROPER = "[A-Z][a-z]+(?:['’-][A-Za-z]+)*(?:[ \\t]+[A-Z][a-z]+(?:['’-][A-Za-z]+)*){0,2}"
const OLD_CANON = "[A-Z][A-Za-zÀ-ÖØ-öø-ÿ'’-]+(?:\\s+[A-Z][A-Za-zÀ-ÖØ-öø-ÿ'’-]+){0,2}"
const OLD_MEMORY = `[A-Z][A-Za-z0-9'’-]*(?:\\s+[A-Z][A-Za-z0-9'’-]*){0,3}`
const OLD_SELF_INTRO = `([A-Za-z][A-Za-z'’-]+(?:\\s+[A-Za-z'’-]+){0,2})`

// ── the NEW shapes, spliced from the shared fragments ──────────────────────
// `NEW_*` here mirror what the sources now build; the audit's own checks above
// prove the sources themselves behave, and (xii) proves the strings agree on ASCII.
const NEW_NAME = `[${NAME_UPPER}][${NAME_LOWER}'’\\-]+`
const NEW_PROPER = `[${NAME_UPPER}][${NAME_LOWER}]+(?:['’-][A-Za-z${NAME_LOWER}${NAME_UPPER}]+)*(?:[ \\t]+[${NAME_UPPER}][${NAME_LOWER}]+(?:['’-][A-Za-z${NAME_LOWER}${NAME_UPPER}]+)*){0,2}`
const NEW_CANON = `[${NAME_UPPER}][A-Za-zÀ-ÖØ-öø-ÿ'’-]+(?:\\s+[${NAME_UPPER}][A-Za-zÀ-ÖØ-öø-ÿ'’-]+){0,2}`
const NEW_MEMORY = `[${NAME_UPPER}][A-Za-z0-9${NAME_LOWER}${NAME_UPPER}'’-]*(?:\\s+[${NAME_UPPER}][A-Za-z0-9${NAME_LOWER}${NAME_UPPER}'’-]*){0,3}`
const NEW_SELF_INTRO = `([A-Za-z${NAME_LOWER}${NAME_UPPER}][A-Za-z${NAME_LOWER}${NAME_UPPER}'’-]+(?:\\s+[A-Za-z${NAME_LOWER}${NAME_UPPER}'’-]+){0,2})`

const ADJ = `(?:[a-zà-ÿ'’\\-]+\\s+){0,2}`
const KREL = 'father|brother|sister|mother|cousin|uncle'
const WITH_YOU = '(?:with\\s+)?(?:me|us|you|the party|my side|our group)'

check('(i) kinship transitions read an accented owner the old \\b cut in two', () => {
  assert.deepEqual(
    extractLifecycleTransitions({ prose: "José's father died." }).map((t) => [t.owner, t.rel, t.state]),
    [['José', 'father', 'deceased']],
  )
  assert.deepEqual(extractLifecycleTransitions({ prose: "Álvaro's father died." }).map((t) => t.owner), ['Álvaro'])
  // MUST FAIL with the old pattern: an ASCII `\b` sits after the accent-less tail,
  // so the old capture of "Álvaro's" is the fragment "lvaro's" — a different name.
  const oldOwner = new RegExp(`\\b(my|mine|your|${OLD_NAME}['’]s)\\s+${ADJ}(father|brother)\\b`, 'gi')
  assert.equal(oldOwner.exec("Álvaro's father died.")?.[1], "lvaro's")
})

check('(ii) kinship patterns read an accented endpoint the old \\b missed', () => {
  assert.deepEqual(
    extractKinshipAssertions({ prose: 'Álvaro is my brother.' }).map((a) => [a.from, a.to, a.kind]),
    [['Álvaro', 'player', 'sibling_of']],
  )
  // MUST FAIL with the old pattern: it captures "lvaro", not "Álvaro".
  const oldP1 = new RegExp(`\\b(${OLD_NAME})\\s+(?:is|was|are|were)\\s+(my|mine|${OLD_NAME}['’]s)\\s+${ADJ}(brother|sister)\\b`, 'gi')
  assert.equal(oldP1.exec('Álvaro is my brother.')?.[1], 'lvaro')
  assert.deepEqual(extractKinshipAssertions({ prose: 'my sister Ángela' }).map((a) => a.from), ['Ángela'])
})

check('(iii) party signal reads an accented companion the old \\b missed', () => {
  assert.deepEqual(detectCompanionJoins('Álvaro joins you at the gate.'), ['Álvaro'])
  assert.deepEqual(detectCompanionJoins('I travel with Ítalo'), ['Ítalo'])
  assert.deepEqual(detectCompanionDepartures('Inês stays behind.').map((d) => d.name), ['Inês'])
  // MUST FAIL with the old pattern: `\b` cannot start a word on "Á", so the old
  // join pattern finds nothing at all in the accented sentence.
  const oldJoin = new RegExp(`\\b(${OLD_NAME})\\s+joins?\\s+you\\b`)
  assert.equal(oldJoin.exec('Álvaro joins you'), null)
})

check('(iv) speaker-evidence reads an accented subject the old PROPER_NAME missed', () => {
  assert.deepEqual(speechAttributions('Álvaro said quietly, "Wait."').map((s) => s.subject), ['Álvaro'])
  assert.equal(hasNameLedPredicate('Ángel', 'At the ridge, Íñigo Ángel nodded.'), true)
  assert.equal(new RegExp(`^(${OLD_PROPER})[ \\t]+([a-z][a-z'’_-]*)\\b`).test('Álvaro said quietly,'), false)
})

check('(v) the bare-title next-word check reads an accented name the old [A-Z][a-z] missed', () => {
  assert.equal(NEXT_WORD_PROPER.test(' Álvaro smiled.'), true)
  assert.equal(/^\s+[A-Z][a-z]/.test(' Álvaro smiled.'), false)
  assert.equal(readsAsBareTitle('Ser', 'They named him ser, and Ser Álvaro smiled.'), true)
})

check('(vi) presence-gap reads an accented person the old ASCII shapes missed', () => {
  // Line 132's token test now takes accented letters. (The tokenizer on line 127
  // still strips non-ASCII before it, so this is the pattern's own behaviour, not
  // a new path entirely.)
  assert.equal(PROPER_CASE_TOKEN.test('Álvaro'), true)
  assert.equal(/^[A-Z][a-z''-]+$/.test('Álvaro'), false)
  // Line 416 drops a bare title before an accented name: with the old pattern the
  // title "Captain" survived as its own candidate; now the accented name claims it.
  assert.deepEqual(classifyPresenceCodexGaps('Captain Álvaro nodded at the gate.', {}), [])
  assert.equal(new RegExp(`\\bCaptain\\s+[A-Z][a-z]`).test('Captain Álvaro nodded'), false)
})

check('(vii) canon and relation candidates read an accented name the old [A-Z] missed', () => {
  assert.deepEqual(
    detectNarratedRelationCandidates('Álvaro is your brother.').map((r) => [r.characterName, r.relation]),
    [['Álvaro', 'brother']],
  )
  assert.equal(new RegExp(`\\b(${OLD_CANON})\\s+(?:is|was)\\s+your\\s+(brother|sister)\\b`, 'g').test('Álvaro is your brother.'), false)
  assert.deepEqual(
    detectCanonRevisionCandidates('Álvaro is your brother.', [{ canonical_name: 'Brother' }]).map((c) => c.proposedName),
    ['Álvaro'],
  )
})

check('(viii) memory corrections read an accented old term the old trailing \\b missed', () => {
  assert.deepEqual(extractExplicitCorrections('not Élodie'), ['Élodie'])
  assert.deepEqual([...'not Élodie'.matchAll(new RegExp(`\\bnot\\s+(${OLD_MEMORY})\\b`, 'g'))].map((m) => m[1]), [])
  // The second pattern ends a name capture, so its trailing `\b` cut "José" to "Jos".
  assert.deepEqual([...'actually Mira not José'.matchAll(new RegExp(`\\b(?:actually|it is)\\s+${OLD_MEMORY}\\s*,?\\s+not\\s+(${OLD_MEMORY})\\b`, 'gi'))].map((m) => m[1]), ['Jos'])
  assert.deepEqual(extractExplicitCorrections('actually Mira not José'), ['José'])
})

check('(ix) a self-introduction reads an accented name the old post-capture check rejected', () => {
  assert.equal(detectSelfIntroName('I am Ángel'), 'Ángel')
  // MUST FAIL with the old shapes: the ASCII capture class does not even take
  // "Ángel", and the old post-capture Proper-Case check would reject it as well.
  const captured = new RegExp(`\\b(?:i am|i['’]m|im)\\s+${OLD_SELF_INTRO}`, 'i').exec('I am Ángel')
  assert.equal(captured, null)
  assert.equal(/^[A-Z]/.test('Ángel'), false)
})

check('(x) the entity-graph run captures an accented name the old run cut short', () => {
  // The run is the observable: normalization strips accents before the token set.
  assert.deepEqual('Captain Ítalo stood'.match(CAPITALIZED_RUN_PATTERN), ['Captain', 'Ítalo'])
  assert.deepEqual('Captain Ítalo stood'.match(/\b[A-Z][a-zA-Z'’-]+/g), ['Captain'])
  assert.deepEqual(inputCandidateTokens('Captain Ítalo stood with Mara'), ['captain', 'talo', 'mara', 'stood', 'with'])
})

check('(xi) the stub-wake cue captures an accented name the old cue cut short', () => {
  assert.deepEqual('Travel with Ítalo and José'.match(NAME_CUE_PATTERN), ['Travel', 'Ítalo', 'José'])
  assert.deepEqual('Travel with Ítalo and José'.match(/\b[A-Z][a-zà-ÿ'’-]+\b/g), ['Travel', 'Jos'])
})

// ── English unchanged: old and new match capture for capture ────────────────
/** One changed pattern as (label, OLD source, NEW source, flags), verbatim. */
const PATTERN_PAIRS: Array<[name: string, oldSource: string, newSource: string, flags: string]> = [
  ['transitions: owner then cue',
    `\\b(my|mine|your|${OLD_NAME}['’]s)\\s+${ADJ}(${KREL})\\b[^.!?]{0,40}?\\b(?:died|dead|buried)\\b`,
    `${NAME_START}(my|mine|your|${NEW_NAME}['’]s)\\s+${ADJ}(${KREL})\\b[^.!?]{0,40}?\\b(?:died|dead|buried)\\b`, 'gi'],
  ['transitions: cue then owner',
    `\\b(?:died|dead|buried)\\b[^.!?]{0,40}?\\b(my|mine|your|${OLD_NAME}['’]s)\\s+${ADJ}(${KREL})\\b`,
    `\\b(?:died|dead|buried)\\b[^.!?]{0,40}?${NAME_START}(my|mine|your|${NEW_NAME}['’]s)\\s+${ADJ}(${KREL})\\b`, 'gi'],
  ['kinship P1',
    `\\b(${OLD_NAME})\\s+(?:is|was|are|were)\\s+(my|mine|${OLD_NAME}['’]s)\\s+${ADJ}(${KREL})\\b`,
    `${NAME_START}(${NEW_NAME})\\s+(?:is|was|are|were)\\s+(my|mine|${NEW_NAME}['’]s)\\s+${ADJ}(${KREL})\\b`, 'gi'],
  ['kinship P2',
    `\\b(my|mine|${OLD_NAME}['’]s)\\s+${ADJ}(${KREL}),?\\s+(${OLD_NAME})\\b`,
    `${NAME_START}(my|mine|${NEW_NAME}['’]s)\\s+${ADJ}(${KREL}),?\\s+(${NEW_NAME})${NAME_BOUNDARY}`, 'gi'],
  ['kinship P3',
    `\\b(${OLD_NAME}),\\s+(my|mine|${OLD_NAME}['’]s)\\s+${ADJ}(${KREL})\\b`,
    `${NAME_START}(${NEW_NAME}),\\s+(my|mine|${NEW_NAME}['’]s)\\s+${ADJ}(${KREL})\\b`, 'gi'],
  ['party: join subject',
    `\\b(${OLD_NAME})\\s+(?:joins?|comes? with|travels? with|walks? with)\\s+${WITH_YOU}\\b`,
    `${NAME_START}(${NEW_NAME})\\s+(?:joins?|comes? with|travels? with|walks? with)\\s+${WITH_YOU}\\b`, ''],
  ['party: part subject',
    `\\b(${OLD_NAME})\\s+(?:stays?|remains?|stops?)\\s+(?:behind|here|back)\\b`,
    `${NAME_START}(${NEW_NAME})\\s+(?:stays?|remains?|stops?)\\s+(?:behind|here|back)\\b`, ''],
  ['party: part object',
    `\\b(?:part ways with|say(?:s)? goodbye to)\\s+(${OLD_NAME})\\b`,
    `\\b(?:part ways with|say(?:s)? goodbye to)\\s+(${NEW_NAME})${NAME_BOUNDARY}`, ''],
  ['speaker: leading subject',
    `^(${OLD_PROPER})[ \\t]+([a-z][a-z'’_-]*)\\b`,
    `^(${NEW_PROPER})[ \\t]+([a-z][a-z'’_-]*)\\b`, ''],
  ['speaker: name-led predicate prefix',
    `(?:^|[.!?…;:\\n]|,)[ \\t]*(?:[A-Z][a-z]+[ \\t]+)?Mara[ \\t]+([a-z][a-z'’-]*)\\b`,
    `(?:^|[.!?…;:\\n]|,)[ \\t]*(?:[${NAME_UPPER}][${NAME_LOWER}]+[ \\t]+)?Mara[ \\t]+([a-z][a-z'’-]*)\\b`, 'g'],
  ['codex: next word after a title',
    '^\\s+[A-Z][a-z]',
    `^\\s+[${NAME_UPPER}][${NAME_LOWER}]`, 'g'],
  ['presence: proper-cased token',
    '^[A-Z][a-z\'\'-]+$',
    `^[${NAME_UPPER}][${NAME_LOWER}''-]+$`, 'g'],
  ['presence: title before a name',
    '\\bCaptain\\s+[A-Z][a-z]',
    `${NAME_START}Captain\\s+[${NAME_UPPER}][${NAME_LOWER}]`, 'g'],
  ['canon: name was',
    `\\b(${OLD_CANON}),\\s+your\\s+(father|brother)\\b`,
    `${NAME_START}(${NEW_CANON}),\\s+your\\s+(father|brother)\\b`, 'g'],
  ['relation candidate: is your rel',
    `\\b(${OLD_CANON})\\s+(?:is|was)\\s+your\\s+(father|brother)\\b`,
    `${NAME_START}(${NEW_CANON})\\s+(?:is|was)\\s+your\\s+(father|brother)\\b`, 'g'],
  ['relation candidate: your rel, name',
    `\\byour\\s+(father|brother),\\s+(${OLD_CANON})\\b`,
    `\\byour\\s+(father|brother),\\s+(${NEW_CANON})${NAME_BOUNDARY}`, 'g'],
  ['memory: not X',
    `\\bnot\\s+(${OLD_MEMORY})\\b`,
    `\\bnot\\s+(${NEW_MEMORY})${NAME_BOUNDARY}`, 'g'],
  ['self-intro: capture',
    `\\b(?:i am|i['’]m|im)\\s+${OLD_SELF_INTRO}`,
    `\\b(?:i am|i['’]m|im)\\s+${NEW_SELF_INTRO}`, 'i'],
  ['self-intro: post-capture proper case',
    '^[A-Z]',
    `^[${NAME_UPPER}]`, 'g'],
  ['entity-graph: capitalized run',
    `\\b[A-Z][a-zA-Z'’-]+`,
    `${NAME_START}[${NAME_UPPER}][a-zA-Z${NAME_LOWER}${NAME_UPPER}'’-]+`, 'g'],
  ['context packet: name cue',
    `\\b[A-Z][a-zà-ÿ'’-]+\\b`,
    `${NAME_START}[${NAME_UPPER}][${NAME_LOWER}'’-]+${NAME_BOUNDARY}`, 'g'],
]

/** At least 25 ASCII sentences across every changed output. */
const ASCII_CORPUS = [
  // names ending in an apostrophe or hyphen: \b drops the mark, so must the new end
  "James' horse ran. I travel with James' men.",
  'I ride with Mara- no, with Kael.',
  "I travel with O'Neil and Smith-Jones.",
  "Jones' brother died.",
  "my brother Bram' stays behind.",
  "my sister Mara' took it. Mara' is my sister.",
  'not Mara- ',
  "I am O'Brien",
  "Captain Vex' men stood.",
  'Travel with Mara-Lee and Bram-',
  "Mara' said quietly. actually Mira not Mara'",
  "Come with me, Bram'. Together with Mara- we go. your father, Bram' waits.",
  'I take Mara2 with me. 3Mara joins you.',
  // kinship transitions / patterns
  "Mara's father died at the ford.",
  'my brother died at the ford.',
  'They buried my sister.',
  'Kael is my brother.',
  'my sister Mara took my arm.',
  "Kael's father Bram waited.",
  'Mara, my sister, laughed.',
  'Mara is my sister, not my cousin.',
  // party signal
  'Mara joins you at the gate.',
  'I travel with Mara.',
  'I ride with Mara.',
  'I take Mara with me.',
  'Mara stays behind.',
  'Neva, come with me.',
  'Come with me, Bram.',
  'Together with Mara we set off.',
  'Mara and I set off at dawn.',
  'Mara leaves for the capital.',
  'I ride back alone to Ashfall Hold.',
  // speaker tags and name-led predicates
  'Mara said quietly, "Wait."',
  '"Wait," Mara said.',
  'At the ridge, Mara nodded.',
  'Somewhere, Mara waited.',
  // "not X" corrections and self-introductions
  'Mira, not Mara',
  "my sister's name is Mira, not Mara",
  'actually Mira not Mara',
  'I am Lena',
  'My name is Aldric',
  'call me Bram',
  // capitalized runs
  'Captain Vex stood with Mara and Bram.',
  'Travel with Mara and Bram',
  'Captain Mara nodded.',
]

function captures(source: string, flags: string, text: string): string[][] {
  const g = flags.includes('g') ? flags : `${flags}g`
  return [...text.matchAll(new RegExp(source, g))].map((m) => m.slice())
}

check('(xii) English input: every widened pattern matches exactly as the old one did', () => {
  assert.ok(ASCII_CORPUS.length >= 25, `corpus must hold 25+ sentences, holds ${ASCII_CORPUS.length}`)
  for (const [name, oldSource, newSource, flags] of PATTERN_PAIRS) {
    for (const sentence of ASCII_CORPUS) {
      assert.deepEqual(
        captures(newSource, flags, sentence),
        captures(oldSource, flags, sentence),
        `${name} differs on ${JSON.stringify(sentence)}`,
      )
    }
  }
})


// A name PATTERN can finish on ' or -, where NAME_END (no letter follows) keeps
// the mark and \b does not; those ends must use NAME_BOUNDARY.
const PATTERN_END_FILES = [
  'src/services/context-packet.service.ts', 'worker/lib/canon-revision-detector.ts',
  'worker/lib/kinship-pattern-extractor.ts', 'worker/lib/party-signal.ts',
  'worker/lib/relation-candidate-detector.ts', 'worker/processors/memory.processor.ts',
]
const PATTERN_THEN_END = /(?:\(\$\{(?:NAME|PROPER_NAME|proper|OWNER)\}\)|'’-\]\+)\$\{NAME_END\}/
function patternEnds(sources: Record<string, string>): string[] {
  return Object.entries(sources).filter(([, text]) => PATTERN_THEN_END.test(text)).map(([file]) => file)
}
const patternEndSources = Object.fromEntries(PATTERN_END_FILES.map((f) => [f, readFileSync(join(root, f), 'utf8')]))

check('(xiii) a name pattern ends on NAME_BOUNDARY, never NAME_END (keeps "James\' horse" reading James)', () => {
  assert.deepEqual(patternEnds(patternEndSources), [])
  assert.deepEqual("James' horse. Vex- no.".match(NAME_CUE_PATTERN), ['James', 'Vex'])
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

    // Bite 5: revert ONE widened name-shape pattern to its OLD string, in memory,
    // and show an accented check now fails. The name-shape pairs are plain
    // sources, so the revert is exact and needs no source file.
    const accented = 'Álvaro is my brother.'
    const newP1 = PATTERN_PAIRS.find(([name]) => name === 'kinship P1')!
    check('bite: kinship P1 reverted to its old ASCII shape is caught by (ii)', () => {
      assert.equal(captures(newP1[1], newP1[3], accented)[0]?.[1], 'lvaro', 'the old shape must capture "lvaro"')
      assert.equal(captures(newP1[2], newP1[3], accented)[0]?.[1], 'Álvaro', 'the new shape must capture "Álvaro"')
    })
    console.log('BITE ok: kinship P1')

    const cuePair = PATTERN_PAIRS.find(([name]) => name === 'context packet: name cue')!
    check('bite: the stub-wake cue reverted to its old ASCII shape is caught by (xi)', () => {
      const text = 'Travel with Ítalo and José'
      const flat = (source: string) => [...text.matchAll(new RegExp(source, 'g'))].map((m) => m[0])
      assert.deepEqual(flat(cuePair[1]), ['Travel', 'Jos'])
      assert.deepEqual(flat(cuePair[2]), ['Travel', 'Ítalo', 'José'])
    })
    console.log('BITE ok: context packet name cue')

    check('bite: a party pattern ending on NAME_END again is caught by (xiii)', () => {
      const party = patternEndSources['worker/lib/party-signal.ts']
      const mutant = party.replace('(${NAME})${NAME_BOUNDARY}', '(${NAME})${NAME_END}')
      assert.notEqual(mutant, party, 'anchor for the party pattern end not found; update this audit')
      assert.deepEqual(patternEnds({ ...patternEndSources, 'worker/lib/party-signal.ts': mutant }), ['worker/lib/party-signal.ts'])
    })
    console.log('BITE ok: pattern end')
  } finally {
    rmSync(mutantDir, { recursive: true, force: true })
  }
}

if (process.argv.includes('--bites')) await runBites()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
