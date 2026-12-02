/**
 * GROUP REPLY LANGUAGE (rl-gc-1): the group switch, the writer rule, detection
 * on typed turns, the line functions on Portuguese and Spanish, and reply ideas
 * as English/local pairs.
 *
 * Pure: no network, no DB. The detector's model call is injected.
 *
 *   bun --no-env-file run scripts/group-reply-language-audit.ts
 *   bun --no-env-file run scripts/group-reply-language-audit.ts --bites
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  effectiveGroupReplyLanguage,
  enabledGroupReplyLanguages,
  groupReplyLanguageRule,
  type ReplyLanguageEntry,
} from '../src/utils/reply-language'
import { buildPrompt, groupReplyLanguageAndGenderRule, playerGenderWording } from '../src/utils/prompt-builder'
import { buildAddressedStatic, buildDirectStatic, buildGroupDynamic, buildGroupStatic } from '../src/services/group-chat/prompt'
import { emptyLineCounts, filterLines, parseLines, stripStageDirections, timeLines, trimReply } from '../src/services/group-chat/lines'
import {
  GROUP_IDEAS_ADULT_RULE,
  GROUP_IDEAS_PAIRS_SCHEMA,
  GROUP_IDEAS_PROMPT,
  GROUP_IDEAS_SCHEMA,
  groupIdeaPairTexts,
  groupIdeaTexts,
  groupIdeasPairsInstruction,
} from '../worker/lib/group-reply-ideas'
import {
  decideReplyLanguage,
  shouldStartReplyLanguageCheck,
  startReplyLanguageCheck,
} from '../worker/lib/reply-language-check'
import { buildGroupWitnessRequest, groupWitnessEventFields, groupWitnessProblem, runGroupWitness, startGroupPickupCopy } from '../src/services/group-chat/witness'
import { decideIntentRoute } from '../worker/lib/intent-router'
import { choiceGenderInstruction } from '../worker/lib/metadata-extractor'
import { SIGNAL_THRESHOLD } from '../worker/lib/nsfw-classifier'

const ALL = ['pt', 'es']
const PT = effectiveGroupReplyLanguage({ reply_language: 'pt' }, ALL, ALL) as ReplyLanguageEntry
const ES = effectiveGroupReplyLanguage({ reply_language: 'es' }, ALL, ALL) as ReplyLanguageEntry
/** An entry as authored before `variety` existed: a language name and nothing more. */
const NO_VARIETY: ReplyLanguageEntry = { code: 'es', name: 'Spanish', label: 'Español' }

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

const sha = (value: unknown) => createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')

const members = [
  { id: 'm1', name: 'Elena', role: 'barista', persona: 'Warm.', group: { age: 28, gender: 'female' as const, talkativeness: 5, speech: 'Teasing.', wants: 'Closeness.', start_bond: 'acquaintance' as const } },
  { id: 'm2', name: 'Jess', role: 'friend', persona: 'Bold.', group: { age: 30, gender: 'female' as const, talkativeness: 6, speech: 'Fast.', wants: 'Fun.', start_bond: 'acquaintance' as const } },
]
const player = 'Test Player'
const template = { seed_prompt: 'A cafe in Lisbon.', global_lore: 'It is autumn.', members, player }
const dynamicBase = {
  memories: ['A memory.'], openThreads: ['A thread.'], summaries: ['A summary.'],
  history: [{ name: 'Elena', text: 'Ola.' }, { name: player, text: 'Hi.' }],
  now: new Date('2026-11-30T12:00:00Z'), offsetMinutes: 60, speakers: ['Elena'],
  situation: 'Test Player says hi.', messageRule: 'Each writes one short message.',
}
const ideaInput = { members: [{ name: 'Elena' }, { name: 'Jess' }], player, playerLines: ['Oi.'] }

// ── 1. the switch ────────────────────────────────────────────────────────────
await check('switch: only a language in both switches is on for a group', () => {
  assert.deepEqual(enabledGroupReplyLanguages(ALL, ALL).map(entry => entry.code), ['pt', 'es'])
  assert.deepEqual(enabledGroupReplyLanguages(['pt'], ALL).map(entry => entry.code), ['pt'])
  assert.deepEqual(enabledGroupReplyLanguages([], ALL), [])
  assert.deepEqual(enabledGroupReplyLanguages(ALL, []), [])
})

await check('switch: one helper decides and no group file reads the switch', async () => {
  assert.equal(effectiveGroupReplyLanguage({ reply_language: 'pt' }, ALL, ALL)?.code, 'pt')
  assert.equal(effectiveGroupReplyLanguage({ reply_language: 'es' }, ['pt'], ALL), undefined)
  assert.equal(effectiveGroupReplyLanguage({ reply_language: 'pt' }, ALL, []), undefined)
  assert.equal(effectiveGroupReplyLanguage({ reply_language: 'pt' }, [], ALL), undefined)
  assert.equal(effectiveGroupReplyLanguage({ reply_language: 'en' }, ALL, ALL), undefined)
  assert.equal(effectiveGroupReplyLanguage({}, ALL, ALL), undefined)
  assert.equal(effectiveGroupReplyLanguage(null, ALL, ALL), undefined)
  assert.equal(effectiveGroupReplyLanguage({ reply_language: 'fr' }, ALL, ALL), undefined)
  const replyLanguage = await readFile(new URL('../src/utils/reply-language.ts', import.meta.url), 'utf8')
  assert.ok(replyLanguage.includes('env.GROUP_REPLY_LANGUAGES'), 'the group switch is never read')
  for (const file of ['src/services/group-chat/prompt.ts', 'src/services/group-chat/lines.ts',
    'worker/processors/group-turn.processor.ts', 'worker/lib/group-reply-ideas.ts']) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.ok(!source.includes('GROUP_REPLY_LANGUAGES'), `${file} reads the switch itself`)
  }
  // The processor never decides the language on its own: no direct registry read.
  const processor = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  assert.ok(!processor.includes('enabledReplyLanguages('), 'the processor must ask the group helper')
})

// ── 2. the writer rule ───────────────────────────────────────────────────────
await check('rule: present only for a non-English chat and last in the dynamic message', () => {
  const rule = groupReplyLanguageRule(PT)
  const plain = buildGroupDynamic(dynamicBase as never)
  assert.ok(!plain.includes('REPLY LANGUAGE'))
  const dynamic = buildGroupDynamic({ ...dynamicBase, replyLanguageRule: rule } as never)
  assert.equal(dynamic.split('\n\n').at(-1), rule)
  assert.equal(dynamic.slice(0, dynamic.length - rule.length), `${plain}\n\n`)
  assert.equal((dynamic.match(/REPLY LANGUAGE/g) ?? []).length, 1)
})

await check('rule: English writer message is byte-identical', () => {
  const plain = buildGroupDynamic(dynamicBase as never)
  assert.equal(sha(plain), '038fb34faad4dc52da8f37428ee3345dd207030c5a7a0bb8d053781ed8a9a9f5')
  assert.equal(plain, buildGroupDynamic({ ...dynamicBase, replyLanguageRule: undefined } as never))
})

await check('rule: static prompts are byte-identical and never carry it', () => {
  const staticGroup = buildGroupStatic(template as never)
  const addressed = buildAddressedStatic(template as never, members[0] as never)
  const direct = buildDirectStatic(staticGroup, members[0] as never, player)
  assert.equal(sha(staticGroup), '538c34fc7af5ad9d84374f3c1ee1aae6e6a6db538aca1ff5a4745a6d6c8a930f')
  assert.equal(sha(addressed), '00009d98b094deae33ff743594b455b5904dcff7fd245806ac0966644dbc0aa9')
  assert.equal(sha(direct), '960c85186470333a38a11b3e7a5b1b7ea5c03485e65f129bf82345dce2f2541e')
  for (const prompt of [staticGroup, addressed, direct]) assert.ok(!prompt.includes('REPLY LANGUAGE'))
})

await check("rule: names the chat's language, its variety and the Name: message format", () => {
  assert.equal(groupReplyLanguageRule(PT), 'REPLY LANGUAGE (hard rule): write every message in Brazilian Portuguese, the way people really text in Brazilian Portuguese. Use Brazilian Portuguese: address the player as "você", never "tu" or its verb forms. The example lines above show each person\'s voice, not the language. Keep every person\'s and place\'s name exactly as given, and keep the "Name: message" format; the name before the colon is never translated.')
  assert.equal(groupReplyLanguageRule(ES), 'REPLY LANGUAGE (hard rule): write every message in Spanish, the way people really text in Spanish. Use Latin American Spanish: "ustedes" for the plural, never "vosotros" or its verb forms. The example lines above show each person\'s voice, not the language. Keep every person\'s and place\'s name exactly as given, and keep the "Name: message" format; the name before the colon is never translated.')
  for (const entry of [PT, ES]) {
    const rule = groupReplyLanguageRule(entry)
    // (a) the registry's own variety reaches the writer rule, never a copy of it.
    assert.ok(entry.variety && rule.includes(entry.variety), `${entry.code} must name the registry variety`)
    assert.ok(rule.includes('"Name: message"'))
    assert.ok(rule.includes('never translated'))
  }
  // No technical copy: the rule names the language and the people, nothing internal.
  assert.ok(!/flag|model|AI\b/.test(groupReplyLanguageRule(PT)))
})

await check('rule: an entry without a variety gives the exact text it gave before', () => {
  assert.equal(groupReplyLanguageRule(NO_VARIETY), 'REPLY LANGUAGE (hard rule): write every message in Spanish, the way people really text in Spanish. The example lines above show each person\'s voice, not the language. Keep every person\'s and place\'s name exactly as given, and keep the "Name: message" format; the name before the colon is never translated.')
})

await check("rule: every writer call gets the turn's language and gender", async () => {
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  assert.equal((source.match(/buildGroupDynamic\(/g) ?? []).length, 1, 'more than one dynamic message builder')
  // §bug (rl-gc-6): the dynamic carries the language line and, last, the player's
  // gender in the same helper, built from the turn's own `knownGender`.
  assert.ok(source.includes('replyLanguageRule: turnGroupLanguage ? groupReplyLanguageAndGenderRule(turnGroupLanguage, knownGender ?? \'unknown\') : undefined'))
  assert.ok(source.includes('const turnGroupLanguage = groupLanguage'))
  assert.ok(source.includes('const groupLanguage = effectiveGroupReplyLanguage') || source.includes('let groupLanguage = effectiveGroupReplyLanguage'))
})

await check('rule: the adult heat rule is not weakened', () => {
  const addressed = buildAddressedStatic(template as never, members[0] as never)
  assert.ok(addressed.includes('no word for genitals or breasts'))
  assert.ok(addressed.includes('Everyone here is a consenting adult.'))
  const rule = groupReplyLanguageRule(PT)
  const dynamic = buildGroupDynamic({ ...dynamicBase, replyLanguageRule: rule } as never)
  assert.equal(dynamic.split('\n\n').at(-1), rule)
  assert.ok(!addressed.includes('REPLY LANGUAGE'))
})

// ── 3. lines on Portuguese and Spanish ───────────────────────────────────────
const ptCast = [
  members[0],
  { id: 'm2', name: 'João', role: 'friend', persona: 'Bold.', group: { age: 30, gender: 'male' as const, talkativeness: 6, speech: 'Fast.', wants: 'Fun.', start_bond: 'acquaintance' as const } },
]
const esCast = [
  members[0],
  { id: 'm2', name: 'María', role: 'friend', persona: 'Bold.', group: { age: 30, gender: 'female' as const, talkativeness: 6, speech: 'Fast.', wants: 'Fun.', start_bond: 'acquaintance' as const } },
]
const jogador = 'Jogador'

await check('lines: Portuguese lines parse, filter and time', () => {
  const raw = ['Elena: Oi! Como foi seu dia?', 'João: *riu* Longo. E o seu?', 'Jogador: Foi bem.',
    'João: Quero continuar de onde paramos. Você vem?'].join('\n')
  const counts = emptyLineCounts()
  const parsed = parseLines(raw, ptCast as never, jogador, counts)
  const filteredCounts = emptyLineCounts()
  const filtered = filterLines(parsed, { members: ptCast as never, speakers: ['m1', 'm2'], origin: 'player',
    previous: [], openings: [], blocked: () => false, player: jogador }, filteredCounts)
  assert.equal(counts.player, 1)
  assert.equal(counts.unknown, 0)
  assert.equal(filteredCounts.stage_directions, 1)
  assert.deepEqual(filtered, [
    { name: 'Elena', text: 'Oi! Como foi seu dia?' },
    { name: 'João', text: 'Longo. E o seu?' },
    { name: 'João', text: 'Quero continuar de onde paramos. Você vem?' },
  ])
  const timed = timeLines(filtered, ptCast as never, new Date('2026-11-30T12:00:00Z'), undefined, () => 0.5)
  assert.deepEqual(timed.map(line => ({ id: line.character_id, at: line.shown_at.toISOString() })), [
    { id: 'm1', at: '2026-11-30T12:00:00.000Z' },
    { id: 'm2', at: '2026-11-30T12:00:02.750Z' },
    { id: 'm2', at: '2026-11-30T12:00:05.500Z' },
  ])
})

await check('lines: Spanish lines survive inverted marks, accents and emoji', () => {
  const raw = ['María: ¡Hola! ¿Cómo te fue hoy?', 'Elena: *se ríe* Largo. ¿Y tú?', 'Jogador: Bien, gracias.',
    'María: No te preocupes por el niño, está bien.'].join('\n')
  const counts = emptyLineCounts()
  const filtered = filterLines(parseLines(raw, esCast as never, jogador, counts), {
    members: esCast as never, speakers: ['m1', 'm2'], origin: 'player', previous: [], openings: [],
    blocked: () => false, player: jogador,
  }, emptyLineCounts())
  assert.equal(counts.player, 1)
  assert.deepEqual(filtered, [
    { name: 'María', text: '¡Hola! ¿Cómo te fue hoy?' },
    { name: 'Elena', text: 'Largo. ¿Y tú?' },
    { name: 'María', text: 'No te preocupes por el niño, está bien.' },
  ])
  assert.deepEqual(parseLines('Elena: Oi 😊 tudo bem?', esCast as never, jogador, emptyLineCounts()),
    [{ name: 'Elena', text: 'Oi 😊 tudo bem?' }])
  assert.deepEqual(parseLines('María: ¡Eres increíble!', esCast as never, jogador, emptyLineCounts()),
    [{ name: 'María', text: '¡Eres increíble!' }])
  assert.equal(trimReply('Elena: ¿Cómo estás?', true, false), 'Elena: ¿Cómo estás?')
})

await check('lines: trimming and stage directions hold in Portuguese and Spanish', () => {
  assert.equal(stripStageDirections('*se ríe* Hola ¿qué tal?'), 'Hola ¿qué tal?')
  assert.equal(trimReply('Elena: ¿Cómo estás?', true, false), 'Elena: ¿Cómo estás?')
  assert.equal(trimReply('Elena: Uma frase. Outra frase! ¿Terceira?', true, false), 'Elena: Uma frase. Outra frase! ¿Terceira?')
  const long = trimReply(`Elena: ${'palavra '.repeat(60)}`, false, true)
  assert.ok(Array.from(long).length <= 280, 'the adult cap must hold')
  assert.ok(!long.endsWith(' '), 'a cut must not leave a trailing space')
  assert.ok(long.includes(' '), 'a cut must not split every word')
})

await check('lines: the self-named, opener and duplicate checks work in Portuguese', () => {
  const counts = emptyLineCounts()
  const filtered = filterLines(parseLines([
    'Elena: Você vem hoje?',
    'Elena: Você vem amanhã?',
    'João: João chegou agora.',
    'Elena: Oi, tudo bem.',
    'Elena: Oi, tudo bem.',
  ].join('\n'), ptCast as never, jogador, emptyLineCounts()), {
    members: ptCast as never, speakers: ['m1', 'm2'], origin: 'player', previous: [], openings: [],
    blocked: () => false, player: jogador, addressed: 'm1', repeatedOpener: true,
  }, counts)
  assert.equal(counts.repeated_opener, 1)
  assert.equal(counts.self_named, 1)
  assert.equal(counts.duplicate, 1)
  assert.deepEqual(filtered.map(line => line.text), ['Você vem hoje?', 'Oi, tudo bem.'])
})

await check('lines: English fixtures are byte-identical', () => {
  const raw = ['Elena: Hey, how was your day?', 'Jess: Long. You?', 'Test Player: Fine.', 'Elena: *laughs* Same.'].join('\n')
  const counts = emptyLineCounts()
  const parsed = parseLines(raw, members as never, player, counts)
  const filtered = filterLines(parsed, { members: members as never, speakers: ['m1', 'm2'], origin: 'player',
    previous: [], openings: [], blocked: () => false, player }, emptyLineCounts())
  const timed = timeLines(filtered, members as never, new Date('2026-11-30T12:00:00Z'), undefined, () => 0.5)
  assert.equal(sha(JSON.stringify({ counts, filtered, timed: timed.map(line => ({
    character_id: line.character_id, text: line.text, shown_at: line.shown_at.toISOString(),
  })) })), '1bc12bf2b839d1beb599ab6c134199e2cb922f099fb1b57492aae3611f34065b')
})

// ── 4. detection by writing ──────────────────────────────────────────────────
const answer = (written: string, asks: string | null) => ({
  status: 200,
  body: { answers: {
    written_in: { choice: written, probabilities: { [written]: 0.95 } },
    asks_for: { choice: asks, probabilities: { [asks ?? 'none']: 0.9 } },
  } },
})

await check('detection: only a typed player turn starts the check', async () => {
  const base = { enabledCodes: ALL, isTyped: true, checks: 0, text: 'Oi, tudo bem?' }
  assert.equal(shouldStartReplyLanguageCheck(base), true)
  assert.equal(shouldStartReplyLanguageCheck({ ...base, isTyped: false }), false)
  assert.equal(shouldStartReplyLanguageCheck({ ...base, source: 'player' }), false)
  assert.equal(shouldStartReplyLanguageCheck({ ...base, enabledCodes: [] }), false)
  assert.equal(shouldStartReplyLanguageCheck({ ...base, text: '   ' }), false)
  assert.equal(shouldStartReplyLanguageCheck({ ...base, checks: 3, text: 'hi' }), false)
  assert.equal(shouldStartReplyLanguageCheck({ ...base, checks: 3, text: 'olá' }), true)

  let calls = 0
  const transport = async () => { calls++; return answer('pt', null) }
  const typed = startReplyLanguageCheck(base, { enabledCodes: ALL, transport })
  const quiet = startReplyLanguageCheck({ ...base, isTyped: false }, { enabledCodes: ALL, transport })
  const off = startReplyLanguageCheck({ ...base, enabledCodes: [] }, { enabledCodes: [], transport })
  await Promise.all([typed.promise, quiet.promise, off.promise])
  assert.equal(typed.started, true)
  assert.equal(quiet.started, false)
  assert.equal(off.started, false)
  assert.equal(calls, 1, 'only a typed turn may ask')
  assert.equal(typed.result()?.written_in, 'pt')
  typed.cancel(); quiet.cancel(); off.cancel()
})

await check('detection: only the first typed message waits, for the part of 700 ms left', async () => {
  let clock = 1_000
  const never = () => new Promise<never>(() => {})
  const first = startReplyLanguageCheck({ enabledCodes: ALL, isTyped: true, checks: 0, text: 'Oi' },
    { enabledCodes: ALL, transport: never, timeoutMs: 5, now: () => clock, sleep: async () => {} })
  assert.equal(first.started, true)
  assert.equal(first.waitMs(1_000), 700)
  clock = 1_250
  assert.equal(first.waitMs(1_000), 450)
  // The router wait already spent the whole cap.
  clock = 2_900
  assert.equal(first.waitMs(2_000), 0)
  const later = startReplyLanguageCheck({ enabledCodes: ALL, isTyped: true, checks: 1, text: 'Oi' },
    { enabledCodes: ALL, transport: never, timeoutMs: 5, now: () => clock, sleep: async () => {} })
  assert.equal(later.waitMs(1_000), 0)

  const slept: number[] = []
  clock = 1_000
  await first.waitAtPrompt(1_000)
  assert.deepEqual(slept, [])
  const waiting = startReplyLanguageCheck({ enabledCodes: ALL, isTyped: true, checks: 0, text: 'Oi' },
    { enabledCodes: ALL, transport: never, timeoutMs: 5, now: () => clock, sleep: async (ms) => { slept.push(ms) } })
  await waiting.waitAtPrompt(1_000)
  assert.deepEqual(slept, [700])
  await later.waitAtPrompt(1_000)
  assert.deepEqual(slept, [700], 'a later turn must never wait')
  await Promise.all([first.promise, later.promise, waiting.promise])
  first.cancel(); later.cancel(); waiting.cancel()

  // A settled or failed answer never waits; the decision is solo's own.
  assert.deepEqual(decideReplyLanguage({ result: { written_in: 'pt', asks_for: null }, checks: 0 }), { code: 'pt' })
  assert.equal(decideReplyLanguage({ result: { written_in: 'pt', asks_for: null }, checks: 0, replyLanguage: 'pt' }), null)
  assert.deepEqual(decideReplyLanguage({ result: { written_in: 'other', asks_for: 'en' }, checks: 0, replyLanguage: 'pt' }), {})
  assert.equal(decideReplyLanguage({ result: { written_in: 'pt', asks_for: null }, checks: 5, replyLanguage: 'es' }), null)
})

await check('detection: a settled answer writes the save and the account memory', async () => {
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  for (const text of ["'preferences.reply_language_written'", "$unset: { reply_language: '' }",
    "reply_language_source: { $ne: 'player' }", '$inc: { reply_language_checks: 1 }', "reply_language_source: 'writing'"]) {
    assert.ok(source.includes(text), `missing ${text}`)
  }
  assert.ok(source.includes('if (!result) return groupLanguageWrite'), 'a failed check must change nothing')
})

await check('detection: starts beside the router, applies before the writers, lands next turn otherwise', async () => {
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  const router = source.indexOf('const router = startIntentRouter')
  const start = source.indexOf('const groupLanguageCheck = startReplyLanguageCheck')
  const wait = source.indexOf('await groupLanguageCheck.waitAtPrompt(groupLanguageStartedAt)')
  const routerWait = source.indexOf("await router.wait(2000)")
  const snapshot = source.indexOf('const turnGroupLanguage = groupLanguage')
  const writers = source.indexOf('const reply = await writeGroupReply')
  assert.ok(start > router && router > 0, 'the check must start beside the router')
  assert.ok(wait > routerWait && wait > 0, 'the wait must follow the router wait')
  assert.ok(snapshot > wait, 'the writers must see the settled language')
  assert.ok(writers > snapshot, 'the writers must come after the snapshot')
  assert.ok(source.includes('isTyped: groupTurnIsTyped(origin, job.data.fromIdea)'))
  assert.ok(source.includes('enabledCodes: enabledGroupReplyLanguages().map(entry => entry.code)'))
  assert.ok(source.includes('groupLanguageCheck.cancel()'), 'the check must be cancelled at turn end')
  const completion = source.indexOf("type: 'generation_complete'")
  const lateApply = source.indexOf('await groupLanguageWrite')
  const ideas = source.indexOf('const ideas = startGroupReplyIdeas')
  assert.ok(completion > 0 && lateApply > completion, 'a late answer must land after the completion frame')
  assert.ok(ideas > lateApply, 'the ideas call must read the settled language from the save')
})

// ── 4a. routing the native line, like solo ──────────────────────────────────
// The router is started on the player's native line (~129). Handing `decide` the
// English pickup copy instead compares a different text, and the router throws
// its answer away (`intent-router.ts` `fallback = 'gated'`). The turn therefore
// routes the native line and the chat's language, exactly as solo does.
type RouteRouter = Parameters<typeof decideIntentRoute>[0]['router']
const fakeRouter = (settled: boolean, sexual?: boolean) => ({
  decide: () => ({ settled, ...(sexual === undefined ? {} : { sexual }) }),
}) as unknown as RouteRouter
const routeOf = (text: string, router: RouteRouter, language?: string) => decideIntentRoute({
  router, capable: true, enabled: true, mode: undefined, text, recentEvents: [],
  ...(language ? { language } : {}),
})

await check('routing: the processor routes the native line and the chat’s language, never the pickup copy', async () => {
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  const start = source.indexOf('const route = decideIntentRoute(')
  const end = source.indexOf('const routerYes', start)
  assert.ok(start > 0 && end > start, 'the route call must sit before the router verdict')
  const call = source.slice(start, end)
  assert.ok(call.includes("text: origin === 'player' ? userMessage : ''"), 'the router must judge the player’s native line')
  assert.ok(call.includes('...(turnGroupLanguage ? { language: turnGroupLanguage.code } : {})'),
    'the chat’s own language must reach the pt/es fallback, omitted for English')
  assert.ok(!call.includes('pickupEnglish') && !call.includes('routeEnglish'),
    'the English pickup copy must not decide the route')
  assert.ok(!source.includes('routeEnglish'), 'the routing copy is gone from the processor')
})

await check('routing: an on-time router answer counts, a late one falls back to the pt/es branch', () => {
  // §bug: settled `true` on a native pt line is an adult turn, never gated away.
  const settled = routeOf('quero transar com você agora', fakeRouter(true, true), 'pt')
  assert.equal(settled.routerSettled, true)
  assert.equal(settled.sceneClassification, 'nsfw')
  // Late: the English lexicon scores the pt line at zero, so the pt branch reads
  // the native act and carries it.
  const lateAct = routeOf('quero transar com você agora', fakeRouter(false), 'pt')
  assert.equal(lateAct.routerSettled, false)
  assert.equal(lateAct.currentTurnScore, SIGNAL_THRESHOLD)
  assert.equal(lateAct.sceneClassification, 'nsfw')
  // A pt line with no act, no momentum, is sfw.
  const latePlain = routeOf('Oi, tudo bem?', fakeRouter(false), 'pt')
  assert.equal(latePlain.sceneClassification, 'sfw')
})

// ── 4b. the idea tap (§9) ───────────────────────────────────────────────────
// The app marks an idea tap on the group message payload (`from_idea: true`),
// and §3 skips the writing check for it. These checks drive the REAL socket
// handler and the REAL dispatch (chat frame → queued job) and the REAL gate, so
// a dropped or widened field is caught by behaviour, not by a comment.
{
  const { mock } = await import('bun:test')
  const { ObjectId } = await import('mongodb')
  const iid = new ObjectId().toHexString()
  const pid = new ObjectId().toHexString()
  const groupTemplateId = new ObjectId()
  const worldTemplateId = new ObjectId()
  const tables: Record<string, Array<Record<string, unknown>>> = {
    // Both saves answer to this player; `kind` off the template decides which
    // dispatch path the socket takes.
    worldInstances: [
      { _id: new ObjectId(iid), player_id: new ObjectId(pid), template_id: groupTemplateId, group_state: {}, group_context: { player: 'Test Player' } },
      { _id: new ObjectId(iid), player_id: new ObjectId(pid), template_id: worldTemplateId },
    ],
    users: [{ _id: new ObjectId(pid), guest: false }],
    worldTemplates: [{ _id: groupTemplateId, kind: 'group' }, { _id: worldTemplateId, kind: 'world' }],
  }
  let group = true
  const queued: Array<Record<string, unknown>> = []
  const collection = (name: string) => ({
    async findOne() { return group ? tables[name]?.[0] ?? null : tables[name]?.at(-1) ?? null },
    async updateOne() { return { matchedCount: 1, modifiedCount: 1 } },
    find() { const cursor = { sort() { return cursor }, limit() { return cursor }, async toArray() { return [] } }; return cursor },
  })
  mock.module('../src/config/mongo', () => ({ mongoColl: new Proxy({}, { get: (_t, key) => () => collection(String(key)) }) }))
  const redis = { async get() { return null }, async set() { return 'OK' }, async del() { return 1 }, async eval() { return 1 },
    async publish() { return 1 }, async subscribe() { return 1 }, async ping() { return 'PONG' } }
  mock.module('../src/config/redis', () => ({ getRedisClient: () => redis, getQueueRedisClient: () => redis, getRedisSubscriber: () => redis }))
  mock.module('../src/queues', () => ({
    getGenerationQueue: () => ({ add: async (_name: string, data: Record<string, unknown>, options?: { jobId?: string }) => {
      queued.push(data); return { id: options?.jobId }
    } }),
    // The socket's load path reaches these; this audit never does.
    getMediaQueue: () => ({ add: async () => ({ id: 'media' }) }), getMemoryCurationQueue: () => ({ add: async () => ({ id: 'memory' }) }),
    getSceneSummaryQueue: () => ({ add: async () => ({ id: 'summary' }) }), getMaintenanceQueue: () => ({ add: async () => ({ id: 'maintenance' }) }),
    removeQueuedJobsForInstance: async () => {}, QUEUE_RETENTION: { generation: { removeOnComplete: 10, removeOnFail: 10 } },
  }))
  mock.module('../src/services/billing.service', () => ({
    billingService: { reserve: async () => ({ reservation_id: 'fixture-reservation', cost: 0, balance: null }), release: async () => {} },
  }))
  mock.module('../src/services/auth.service', () => ({ authService: { getLiveAccess: async () => ({ tier: 'creator', account_status: 'active' }) } }))
  // The socket pulls in the notification stack for paths this audit never takes;
  // every export it can ask for is a no-op, so nothing tries to reach FCM.
  mock.module('../src/services/notifications.service', () => {
    const noop = async () => undefined
    return {
      recordNotification: noop, recordWhatsNewRows: noop, recordDirectMessage: noop, recordSelfieReady: noop,
      recordFilmReady: noop, recordStoryReply: noop, attachDirectRowEvent: noop, purgeNotificationsForEvents: noop,
      markWatching: noop, clearWatching: noop, markPlayerOnline: noop, clearPlayerOnline: noop, markThreadRead: noop,
      markSaveStoryRepliesRead: noop, listNotifications: async () => ({ items: [], unread: 0 }),
      markNotificationsRead: async () => ({ unread: 0 }), isWatching: async () => false, isPlayerOnline: async () => false,
      isStoryTurn: () => false, notificationWords: () => [], publicNotification: (row: unknown) => row,
      shownTitle: async (_code: unknown, title: string) => title,
    }
  })
  mock.module('../src/services/last-active.service', () => ({ recordLastActive: () => {} }))
  mock.module('../src/middleware/rate-limit', () => ({ rateLimit: async () => ({ allowed: true }) }))

  const { playWsService } = await import('../src/services/play-ws.service')
  const { groupTurnIsTyped } = await import('../worker/processors/group-turn.processor')

  /** One `chat` frame exactly as the app sends it → the job the queue holds. */
  const chatFrame = async (payload: Record<string, unknown>) => {
    queued.length = 0
    const frames: Array<Record<string, unknown>> = []
    await playWsService.handleMessage({ send: (text: string) => frames.push(JSON.parse(text)), close: () => {},
      data: { _user: { id: pid, tier: 'creator' }, jwt: { verify: async () => false } } } as never,
      { action: 'chat', instance_id: iid, payload })
    assert.equal(frames[0]?.type, 'ack', JSON.stringify(frames))
    return queued[0] as Record<string, unknown>
  }

  await check('idea tap: only a literal `true` in the payload reaches the job', async () => {
    // Exactly what the app sends on a tap (everlore: `sendChat(..., fromIdea: true)`).
    assert.equal((await chatFrame({ message: 'Oi.', from_idea: true })).fromIdea, true)
    for (const value of [undefined, false, 'yes', 'true', 1, 0, {}, [], null]) {
      const job = await chatFrame({ message: 'Oi.', from_idea: value })
      assert.ok(!('fromIdea' in job), `from_idea: ${JSON.stringify(value)} must count as typed`)
    }
    // Only a group save gets it: a solo turn is untouched by the app's marker.
    group = false
    try { assert.ok(!('fromIdea' in await chatFrame({ message: 'Oi.', from_idea: true }))) } finally { group = true }
    // The dispatch's own rule, independent of the socket: only `true`, only a group.
    const { fromIdeaTap, groupIdeaTapJobFields } = await import('../src/services/generation.service')
    assert.equal(fromIdeaTap(true), true)
    for (const value of [false, 'yes', 'true', 1, 0, {}, null, undefined]) assert.equal(fromIdeaTap(value), undefined)
    assert.deepEqual(groupIdeaTapJobFields(true, true), { fromIdea: true })
    assert.deepEqual(groupIdeaTapJobFields(false, true), {})
    assert.deepEqual(groupIdeaTapJobFields(true, 'yes'), {})
  })

  await check('idea tap: a typed turn’s job is byte-identical to before the marker', async () => {
    const typed = await chatFrame({ message: 'Oi.' })
    assert.ok(!('fromIdea' in typed))
    // A tap carries the same job plus exactly one key, and nothing else differs.
    const tap = await chatFrame({ message: 'Oi.', from_idea: true })
    assert.deepEqual(Object.keys(tap).sort(), [...Object.keys(typed), 'fromIdea'].sort())
    const stable = (job: Record<string, unknown>) => Object.fromEntries(Object.entries(job).filter(([key]) => key !== 'requestedAt' && key !== 'fromIdea'))
    assert.deepEqual(stable(tap), stable(typed))
    // The keys the queue always had on this path, so a widened job would show here.
    assert.deepEqual(Object.keys(typed).sort(), ['billingReservationId', 'guestSession', 'instanceId', 'isContinuation',
      'playerId', 'priorTurnId', 'requestedAt', 'session', 'timeAdvance', 'userMessage', 'userNsfwEnabled', 'worldAction'].sort())
    assert.equal(typed.billingReservationId, 'fixture-reservation')
  })

  await check('idea tap: no language check on a tap; the same text typed checks', async () => {
    // The exact input the processor builds, for a job the socket actually queued.
    const reason = (job: Record<string, unknown>) => {
      let calls = 0
      const started = startReplyLanguageCheck({ enabledCodes: ALL, isTyped: groupTurnIsTyped('player', job.fromIdea as true | undefined),
        checks: 0, text: String(job.userMessage) }, { enabledCodes: ALL, transport: async () => { calls++; return answer('pt', null) } })
      started.cancel()
      return { started: started.started, calls }
    }
    assert.deepEqual(reason(await chatFrame({ message: 'Oi.', from_idea: true })), { started: false, calls: 0 })
    assert.deepEqual(reason(await chatFrame({ message: 'Oi.' })), { started: true, calls: 1 })
    // `from_idea: "yes"` is no marker: it checks, exactly as before the app existed.
    assert.deepEqual(reason(await chatFrame({ message: 'Oi.', from_idea: 'yes' })), { started: true, calls: 1 })
    // Only a player line is typed at all; the marker never makes another origin typed.
    assert.equal(groupTurnIsTyped('unprompted', undefined), false)
    assert.equal(groupTurnIsTyped('catchup', true), false)
    assert.equal(groupTurnIsTyped('player', undefined), true)
    assert.equal(groupTurnIsTyped('player', true), false)
  })

  await check('idea tap: the processor gates on the job’s own marker', async () => {
    const processor = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
    assert.equal((processor.match(/isTyped: groupTurnIsTyped\(origin, job\.data\.fromIdea\)/g) ?? []).length, 1,
      'the check must read this job’s fromIdea')
    assert.ok(!/isTyped: origin === 'player'\b/.test(processor), 'the marker must be part of the gate')
    const socket = await readFile(new URL('../src/services/play-ws.service.ts', import.meta.url), 'utf8')
    assert.equal((socket.match(/payload\.from_idea === undefined \? \{\} : \{ fromIdea: payload\.from_idea \}/g) ?? []).length, 1,
      'the socket must forward the payload marker')
  })
}

// ── 5. reply ideas ───────────────────────────────────────────────────────────
await check('ideas: pairs give the player local only', () => {
  const raw = JSON.stringify({ ideas: [
    { en: 'Ask how her day went.', local: 'Pergunte como foi o dia dela.' },
    { en: 'Send a photo back.', local: 'Mande uma foto de volta.' },
  ] })
  assert.deepEqual(groupIdeaPairTexts(raw, ideaInput), ['Pergunte como foi o dia dela.', 'Mande uma foto de volta.'])
})

await check('ideas: the grounding guard reads the English half', () => {
  const raw = JSON.stringify({ ideas: [
    { en: 'Ask your brother to come.', local: 'Peça ao seu irmão para vir.' },
    { en: 'Say goodnight.', local: 'Diga boa noite.' },
  ] })
  assert.deepEqual(groupIdeaPairTexts(raw, ideaInput), ['Diga boa noite.'])
})

await check('ideas: a verbatim local is dropped at three words', () => {
  const raw = JSON.stringify({ ideas: [
    { en: 'Send a photo back', local: 'Send a photo back' },
    { en: 'Ask how her day went.', local: 'Pergunte como foi o dia dela.' },
  ] })
  assert.deepEqual(groupIdeaPairTexts(raw, ideaInput), ['Pergunte como foi o dia dela.'])
  assert.deepEqual(groupIdeaPairTexts(JSON.stringify({ ideas: [{ en: 'Thank her', local: 'Thank her' }] }), ideaInput), ['Thank her'])
})

await check('ideas: the repeat key reads the English half', () => {
  const raw = JSON.stringify({ ideas: [
    { en: 'Ask how her day went.', local: 'Pergunte sobre o dia.' },
    { en: 'ask how her day went', local: 'Outra coisa.' },
  ] })
  assert.deepEqual(groupIdeaPairTexts(raw, ideaInput), ['Pergunte sobre o dia.'])
})

await check('ideas: bad, long, spoken or unpaired output is dropped', () => {
  const bad = { ideas: [
    'Ask how her day went.',
    { en: 'Elena: hi', local: 'Oi' },
    { en: 'x'.repeat(121), local: 'ok' },
    { en: 'Say goodnight.', local: 'Diga boa noite.' },
    null,
  ] }
  assert.deepEqual(groupIdeaPairTexts(JSON.stringify(bad), ideaInput), ['Diga boa noite.'])
  assert.deepEqual(groupIdeaPairTexts('not json', ideaInput), [])
})

await check('ideas: English request and output are byte-identical', () => {
  assert.equal(sha(GROUP_IDEAS_PROMPT), 'fdf70b02fc206b472c7c687b048d9723226ba1b22398164d02cc60794a1986f1')
  assert.equal(sha([GROUP_IDEAS_PROMPT, GROUP_IDEAS_ADULT_RULE].join('\n')), '0ce242737dd8de6d315ffb2502ca3b80377e3292b40d90068b71801da89f1613')
  assert.equal(sha(GROUP_IDEAS_SCHEMA), '35110f75607dd6e9af64ce79383ff479af55b864e357fa7bdda2ccc075b5fbd2')
  assert.equal(sha(JSON.stringify(groupIdeaTexts(JSON.stringify({ ideas: ['Ask how her day went.', 'Send a photo back.'] }), ideaInput))),
    'f3b066cc99128387c690904a3e2000f24927ecca5253939ed0f04f5f66801a21')
  assert.notDeepEqual(GROUP_IDEAS_PAIRS_SCHEMA, GROUP_IDEAS_SCHEMA)
})

await check('ideas: the pairs instruction names the language, its variety and the shape', () => {
  for (const entry of [PT, ES]) {
    const line = groupIdeasPairsInstruction(entry, 'unknown')
    assert.ok(line.includes(`This chat writes in ${entry.name}`), `${entry.code} must name the language in the lead`)
    // (b) the registry's own variety reaches the ideas request, never a copy of it.
    assert.ok(entry.variety && line.includes(entry.variety), `${entry.code} must name the registry variety`)
    assert.ok(line.includes('{"ideas":[{"en":'))
    assert.ok(line.includes('"local"'))
  }
})

await check('ideas: an entry without a variety gives the exact text it gave before', () => {
  assert.equal(groupIdeasPairsInstruction(NO_VARIETY, 'unknown'), 'This chat writes in Spanish: return every idea as a pair, {"ideas":[{"en":"the idea in English","local":"the same idea in Spanish"}]}, instead of plain strings.\nPLAYER GENDER (canon): the player character\'s gender is not stated; never assign one. Write local without gendered words for the player — no gendered adjectives, participles or nouns (this matters in languages with grammatical gender). The English en stays as the rules teach.')
})

await check('ideas: the turn hands its settled language to the call', async () => {
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  const ideas = await readFile(new URL('../worker/lib/group-reply-ideas.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('noteGroupIdeaLanguage(event, turnGroupLanguage)'))
  assert.ok(source.indexOf('noteGroupIdeaLanguage(event, turnGroupLanguage)') < source.indexOf('const ideas = startGroupReplyIdeas'))
  assert.ok(ideas.includes('const language = ideaLanguage.get(event)'))
  assert.ok(ideas.includes('language ? groupIdeaPairTexts(content, ideaInput) : groupIdeaTexts(content, ideaInput)'))
})

// ── 5a. the player's gender in a group chat (brief rl-gc-6) ──────────────────
// Solo words the player's gender in `playerGenderLine`; its wording must be ONE
// source, so `playerGenderWording` is what solo and a group both build from.
const GENDERS = ['male', 'female', 'non_binary', 'unknown'] as const
const SOLO_BASE: Parameters<typeof buildPrompt>[0] = {
  seedPrompt: 'A lamplit harbour inn where the tide decides who stays.', isSentient: false,
  worldState: {}, activeFlags: {}, globalLore: 'The harbour trades salt, rope and rumour.',
  retrievedLore: [], retrievedMemories: [], sceneSummary: null, recentEvents: [],
  userMessage: 'I wait by the bar.', userSpokenInput: 'I wait by the bar.', maxTokens: 9000,
  proseOnly: true, narrationPov: 'third', chatMode: 'saga', narrativeStyle: 'noir',
  narrationTone: 'cinematic', toneExampleSeed: 'fixture-instance', messageLength: 'medium',
}
const writerRuleOf = (entry: ReplyLanguageEntry, gender: (typeof GENDERS)[number]) =>
  buildGroupDynamic({ ...dynamicBase, replyLanguageRule: groupReplyLanguageAndGenderRule(entry, gender) } as never)
const lastParagraph = (text: string) => text.split('\n\n').at(-1) ?? ''

await check('gender: one helper is the only source of the player-gender sentence', async () => {
  // (6c) Solo's `playerGenderLine` produces exactly the helper's text for all four.
  for (const gender of GENDERS) {
    const dynamic = buildPrompt({ ...SOLO_BASE, playerGender: gender }).messages[1].content
    assert.ok(dynamic.includes(playerGenderWording(gender)), `${gender}: solo does not carry the helper's sentence`)
    assert.equal((dynamic.match(/PLAYER GENDER/g) ?? []).length, 1, `${gender}: solo emits more than one line`)
  }
  // The bytes a solo prompt carries are pinned: a refactor must not move them.
  const shaOf = (value: string) => sha(value)
  for (const [gender, pin] of [
    ['male', 'd9129d0dd6a7fe39d9edb945c9511b416b640d6c6a7f8dd3c8b93e9a20e0416a'],
    ['female', '78acb95e2b66431f6836bbcf249caa07df5c091aac70fc3c386d76095419b752'],
    ['non_binary', '91d57a148396c77d67930fa62780f75b4fcbe58d2ba649b241d5d05ce27c00e6'],
    ['unknown', '91d57a148396c77d67930fa62780f75b4fcbe58d2ba649b241d5d05ce27c00e6'],
  ] as const) {
    assert.equal(shaOf(buildPrompt({ ...SOLO_BASE, playerGender: gender }).messages[1].content), pin, `${gender}: solo's dynamic moved`)
  }
  // And the helper is the one place that says it: `reply-language.ts` holds no
  // copy, and solo builds its line through the helper.
  const replyLanguage = await readFile(new URL('../src/utils/reply-language.ts', import.meta.url), 'utf8')
  assert.equal((replyLanguage.match(/the player character is (male|female);/g) ?? []).length, 0, 'the group file must not hold a copy')
  const builder = await readFile(new URL('../src/utils/prompt-builder.ts', import.meta.url), 'utf8')
  assert.equal((builder.match(/the player character is (male|female);/g) ?? []).length, 4, 'the helper must be the only known-gender sentences (narrator + fields)')
  assert.ok(builder.includes('return playerGenderWording(gender)'), 'solo must build its line through the helper')
  assert.equal((builder.match(/\(canon\): the player character is male; use masculine/g) ?? []).length, 1, 'the narrator sentence must exist once in the helper')
})

await check('gender: pt and es writers carry the line last, for each gender (6a)', () => {
  for (const entry of [PT, ES]) {
    for (const gender of GENDERS) {
      const rule = groupReplyLanguageAndGenderRule(entry, gender)
      assert.ok(rule.startsWith(groupReplyLanguageRule(entry)), `${entry.code}/${gender}: the language rule must come first`)
      assert.equal(lastParagraph(writerRuleOf(entry, gender)), rule, `${entry.code}/${gender}: the gender rule must be the last paragraph`)
      assert.ok(rule.endsWith(playerGenderWording(gender)), `${entry.code}/${gender}: the player-gender line must be the last word`)
      assert.equal((buildGroupDynamic({ ...dynamicBase, replyLanguageRule: rule } as never).match(/PLAYER GENDER/g) ?? []).length, 1, `${entry.code}/${gender}: exactly one gender line`)
      // (6a) A known gender must not leave the static "isn't stated" bold sentence uncontradicted.
      if (gender === 'male' || gender === 'female') {
        assert.ok(rule.includes('(canon)') && /use (masculine|feminine) wording/.test(rule), `${entry.code}/${gender}: the dynamic must contradict "isn't stated"`)
        assert.ok(rule.includes(gender === 'male' ? 'is male' : 'is female'), `${entry.code}/${gender}: the line must plainly state the gender`)
      } else {
        assert.ok(rule.includes("'s gender is not stated"), `${entry.code}/${gender}: the neutral line must say it is not stated`)
        assert.ok(!/is (a man|a woman)\b/.test(rule), `${entry.code}/${gender}: no gender may be assigned`)
      }
    }
  }
})

await check('gender: English writer messages and statics are byte-identical (6b)', () => {
  // An English turn never builds the rule: `turnGroupLanguage` is undefined. The
  // plain dynamic and the pinned statics are the ones the group audit owns.
  const plain = buildGroupDynamic(dynamicBase as never)
  assert.equal(sha(plain), '038fb34faad4dc52da8f37428ee3345dd207030c5a7a0bb8d053781ed8a9a9f5')
  assert.equal(plain, buildGroupDynamic({ ...dynamicBase, replyLanguageRule: undefined } as never))
  for (const prompt of [buildGroupStatic(template as never), buildAddressedStatic(template as never, members[0] as never),
    buildDirectStatic(buildGroupStatic(template as never), members[0] as never, player)]) {
    assert.ok(!prompt.includes('REPLY LANGUAGE') && !prompt.includes('PLAYER GENDER'), 'a static must never carry a language or gender rule')
  }
})

await check('gender: the static prompt is not given the gender, by design (6a)', async () => {
  // The static prompt is stored once at seeding (contract §4) and reused on every
  // turn, so it cannot carry a per-turn gender; the dynamic `(canon)` line is the
  // one that overrides its "isn't stated" sentence. This is the alias fix.
  const processor = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  assert.ok(processor.includes("replyLanguageRule: turnGroupLanguage ? groupReplyLanguageAndGenderRule(turnGroupLanguage, knownGender ?? 'unknown') : undefined"),
    'the turn must hand the gender to the dynamic rule')
  // The adult route keeps its own adult-only static line and must not be doubled.
  assert.ok(processor.includes('const adultOnly = stillAdult && knownGender'), 'the adult route keeps its static line')
})

await check('gender: the ideas pair carries the gender, English ideas unchanged (6d)', async () => {
  for (const entry of [PT, ES]) {
    for (const gender of GENDERS) {
      const line = groupIdeasPairsInstruction(entry, gender)
      assert.ok(line.includes('local'), `${entry.code}/${gender}: the line must name the field it words`)
      assert.equal(line.split('\n').at(-1), playerGenderWording(gender, 'local') + ' The English en stays as the rules teach.',
        `${entry.code}/${gender}: the gender line must be the pair rule's own last line`)
      if (gender === 'male') assert.ok(line.includes('with masculine forms'), 'a known male must ask for masculine forms')
      if (gender === 'female') assert.ok(line.includes('with feminine forms'), 'a known female must ask for feminine forms')
      if (gender === 'non_binary' || gender === 'unknown') assert.ok(line.includes('without gendered'), 'an unknown must forbid gendered words')
      // The English half is left alone.
      assert.ok(line.includes('The English en stays as the rules teach.'), `${entry.code}/${gender}: the English half must be left alone`)
    }
  }
  // English ideas never build a pair line at all; the pinned request is unchanged.
  assert.equal(sha(GROUP_IDEAS_PROMPT), 'fdf70b02fc206b472c7c687b048d9723226ba1b22398164d02cc60794a1986f1')
  // The call hands the turn's gender over, the way it hands the language.
  const ideasSource = await readFile(new URL('../worker/lib/group-reply-ideas.ts', import.meta.url), 'utf8')
  assert.ok(ideasSource.includes('groupIdeasPairsInstruction(language, gender)'), 'the ideas call must hand the gender to the pair rule')
  assert.ok(ideasSource.includes('const gender = ideaGender.get(event) ?? \'unknown\''), 'the ideas must read the handed-over gender')
})

await check('gender: no adult pt/es turn carries two conflicting statements (6e)', async () => {
  // §3: the adult writer's static line (buildAddressedStatic with `playerGender`)
  // and its own `bodyLine` are dynamic and sit beside the turn, so the new
  // gender line must AGREE with them, never contradict. Compose the real adult
  // static + the new dynamic rule and check the whole prompt holds one truth.
  for (const entry of [PT, ES]) {
    for (const gender of ['male', 'female'] as const) {
      const staticAdult = buildAddressedStatic({ ...template, playerGender: gender } as never, members[0] as never)
      const dynamic = buildGroupDynamic({ ...dynamicBase, replyLanguageRule: groupReplyLanguageAndGenderRule(entry, gender) } as never)
      const whole = `${staticAdult}\n${dynamic}`
      assert.ok(!whole.includes("'s gender is not stated"), `${entry.code}/${gender}: the adult prompt also says the gender is unstated`)
      assert.equal((whole.match(/PLAYER GENDER/g) ?? []).length, 1, `${entry.code}/${gender}: the dynamic adds one gender line over the static's plain sentence`)
      // The static's plain sentence and the dynamic's canon line name the same gender.
      const word = gender === 'male' ? 'a man' : 'a woman'
      assert.ok(staticAdult.includes(`${player} is ${word}.`), `${entry.code}/${gender}: the adult static must keep its own sentence`)
      assert.ok(dynamic.includes(gender === 'male' ? 'is male' : 'is female'), `${entry.code}/${gender}: the dynamic must name the same gender`)
    }
    // An unknown gender on an adult turn: one neutral statement, never a guess.
    // The static says "isn't stated", the dynamic "is not stated" — the same truth.
    const whole = `${buildAddressedStatic(template as never, members[0] as never)}\n${buildGroupDynamic({ ...dynamicBase, replyLanguageRule: groupReplyLanguageAndGenderRule(entry, 'unknown') } as never)}`
    assert.equal((whole.match(/gender isn't stated|gender is not stated/g) ?? []).length, 2, `${entry.code}/unknown: the static and the dynamic each say it once, agreeing`)
    assert.ok(!/is (a man|a woman)\./.test(whole), `${entry.code}/unknown: no gender may be guessed`)
  }
})


await check('gender: the helper reuses the choice pass sentence, word for word (report Q1)', () => {
  // Brief §1: "reuse its sentence shape for the ideas." The helper's `fields`
  // form must be exactly `choiceGenderInstruction(gender, false)`, so a later
  // round can have the choice pass share it without a byte moving.
  for (const gender of GENDERS) {
    assert.equal(playerGenderWording(gender, 'label and send'), choiceGenderInstruction(gender, false), `${gender}: the fields form drifted from the choice pass`)
  }
})


await check("identity: the group-chat audit's English pins are unchanged", async () => {
  const source = await readFile(new URL('./group-chat-audit.ts', import.meta.url), 'utf8')
  for (const pin of ['1726fd8d67c890965018052c73c858271a668c2706af65c1a8b34d5cfff0839c',
    'c2a93ef57405f0982c5f7df0c2dda009db038ed0a60a076818aad2b465ce7d72',
    'af20a1054a96fa8fc1341b22b1ad14bf73b828d39a5ee8e695f2a92d74f9b4aa']) {
    assert.ok(source.includes(pin), `the group audit pin ${pin.slice(0, 8)} moved`)
  }
})

// ── 7. the witness (group-reply-language §7; brief rl-gc-2) ─────────────────
const PT_WITNESS = { code: 'pt', name: 'Brazilian Portuguese' }
const witnessInput = {
  language: PT_WITNESS,
  playerInput: 'Você demorou.',
  lines: [
    { character_id: 'm1', speaker: 'Elena', text: 'Desculpa, me distraí.' },
    { character_id: 'm2', speaker: 'Mara', text: 'Mara: *riu* Foi mal.' },
  ],
  memberNames: ['Elena', 'Mara', 'Tom', 'Anya', 'Marco'],
  player: 'Jogador',
}
const goodCopy = () => ({ content: JSON.stringify({ player: 'You took your time.', lines: ['Sorry, I got distracted.', 'Mara: *laughs* My bad.'] }), finishReason: 'stop' })
/** Try a candidate through the real acceptance check. */
const accept = (candidate: Record<string, unknown>) => groupWitnessProblem(witnessInput as never,
  { player: 'x', lines: witnessInput.lines.map(line => line.text), parsed: true, finishReason: 'stop', ...candidate } as never)

await check('witness: a faithful copy is accepted and keeps the lines by index', async () => {
  const outcome = await runGroupWitness(witnessInput as never, { call: async () => goodCopy() })
  assert.equal(outcome.status, 'accepted')
  assert.deepEqual((outcome as { witness: unknown }).witness, {
    lang: 'pt', player_input: 'You took your time.',
    lines: [{ character_id: 'm1', text: 'Sorry, I got distracted.' }, { character_id: 'm2', text: 'Mara: *laughs* My bad.' }],
  })
})

await check('witness: an English chat makes no call and stores nothing', async () => {
  let calls = 0
  const outcome = await runGroupWitness({ ...witnessInput, language: undefined } as never, { call: async () => { calls++; return goodCopy() } })
  assert.equal(outcome.status, 'not_needed')
  assert.equal(calls, 0)
  assert.deepEqual(groupWitnessEventFields(outcome), {})
})

await check('witness acceptance: each condition refuses, and both attempts are made', async () => {
  // finish reason not stop
  assert.equal(accept({ finishReason: 'length', lines: ['Elena: a', 'Mara: b'] }), 'finish')
  // lines count differs from the native count
  assert.equal(accept({ lines: ['Only one.'] }), 'lines')
  // a member's name missing from its line
  assert.equal(accept({ lines: ['Sorry, I got distracted.', 'My bad.'] }), 'names')
  // the player's line lost its name? no — the player name is in the player field only
  // marker count differs per line
  assert.equal(accept({ lines: ['Sorry, I got distracted.', 'Mara: My bad.'] }), 'markers')
  // an empty line where the native has one
  assert.equal(accept({ lines: ['Sorry, I got distracted.', '   '] }), 'emptiness')
  // length ratio below 0.4: on a short native block, a faithful-shaped English is
  // far too long. Both names kept, so `names` passes and only `length` trips.
  const shortInput = { ...witnessInput, playerInput: 'Oi.', lines: [{ character_id: 'm1', text: 'Elena: oi.' }, { character_id: 'm2', text: 'Mara: oi.' }] }
  assert.equal(groupWitnessProblem(shortInput as never,
    { player: 'Hello there, how are you.', lines: ['Elena: hello there, how are you.', 'Mara: hello there, how are you.'] }), 'length')
  // identical to the native: on a fixture with no speaker prefix the two compare
  // equal, so the `unchanged` refusal is the one that fires.
  const sameInput = { ...witnessInput, playerInput: 'Olá, tudo bem com você?', lines: [{ character_id: 'm1', text: 'Estou bem, obrigado.' }, { character_id: 'm2', text: 'Também estou bem hoje.' }] }
  assert.equal(groupWitnessProblem(sameInput as never,
    { player: 'Olá, tudo bem com você?', lines: ['Estou bem, obrigado.', 'Também estou bem hoje.'] }), 'unchanged')
})

await check('witness acceptance: each condition is exercised through the retry, then failure', async () => {
  // Every attempt refused: the outcome is `rejected` with the last reason and both
  // models were tried (one retry).
  let calls = 0
  const outcome = await runGroupWitness(witnessInput as never, { call: async () => { calls++; return { content: '{}', finishReason: 'stop' } } })
  assert.equal(outcome.status, 'rejected')
  assert.equal(calls, 2, 'one attempt on the witness model, one retry on the metadata model')
  assert.deepEqual(groupWitnessEventFields(outcome), { witness_status: 'failed' })
})

await check('witness: a transport failure reads as finish and never throws', async () => {
  const outcome = await runGroupWitness(witnessInput as never, { call: async () => { throw new Error('host down') } })
  assert.equal(outcome.status, 'rejected')
  assert.equal((outcome as { reason: string }).reason, 'finish')
})

await check('witness: the request names each line’s speaker, and asks for text only', () => {
  const withPrevious = {
    ...witnessInput,
    previous: { player: 'You were late.', lines: [
      { speaker: 'Elena', text: 'Sorry, I zoned out.' }, { speaker: 'Mara', text: 'My bad.' },
    ] },
  }
  const request = buildGroupWitnessRequest(withPrevious as never, 'test-model')
  const system = request.messages[0].content
  const data = request.messages[1].content
  assert.ok(data.includes('1. Elena: Desculpa, me distraí.'), 'each line is given with its speaker')
  assert.ok(data.includes('2. Mara: Mara: *riu* Foi mal.'), 'the native prefix stays where the native line has one')
  assert.ok(data.includes('PREVIOUS TURN') && data.includes('Elena: Sorry, I zoned out.') && data.includes('Mara: My bad.'),
    'the previous turn’s lines carry their speakers too')
  assert.ok(system.includes('no speaker\'s name and no colon prefix'), 'the answer is told to omit the speaker')
  assert.ok(!system.includes('Each member line starts with "Name: "'), 'the old guess-a-speaker rule is gone')
  assert.ok(system.includes('only says who is talking'), 'a given name is stated to be an input marker, not output')
})

await check('witness: a line’s own speaker prefix is stripped, not refused; the stored copy has no prefix', async () => {
  // Elena’s native line does not open with her name. The model adds `Elena: `.
  const outcome = await runGroupWitness(witnessInput as never, { call: async () => ({
    content: JSON.stringify({ player: 'You took your time.', lines: ['Elena: Sorry, I got distracted.', 'Mara: *laughs* My bad.'] }),
    finishReason: 'stop',
  }) })
  assert.equal(outcome.status, 'accepted')
  assert.deepEqual(groupWitnessEventFields(outcome), {
    witness: {
      lang: 'pt', player_input: 'You took your time.',
      lines: [{ character_id: 'm1', text: 'Sorry, I got distracted.' }, { character_id: 'm2', text: 'Mara: *laughs* My bad.' }],
    },
  })
})

await check('witness: a line copied as another member is refused `speaker`', () => {
  // Tom speaks; the copy opens with Marco, who is addressed, not speaking.
  const input = {
    ...witnessInput,
    playerInput: '',
    lines: [{ character_id: 'm1', speaker: 'Tom', text: 'Tô dentro, pode deixar.' }, { character_id: 'm2', speaker: 'Mara', text: 'Mara: Foi mal.' }],
  }
  assert.equal(groupWitnessProblem(input as never,
    { player: '', lines: ['Marco: I\'m in, leave it to me.', 'Mara: My bad.'] }), 'speaker')
})

await check('witness: a member line left untranslated is refused `unchanged`, per line', () => {
  // The paid run’s defect: the player’s line is translated, a member’s is not.
  const input = { ...witnessInput, playerInput: '¿Qué tal?', lines: [{ character_id: 'm1', speaker: 'Jess', text: 'tranqui, soy una tumba, de verdad' }] }
  assert.equal(groupWitnessProblem(input as never,
    { player: 'How are you?', lines: ['tranqui, soy una tumba, de verdad'] }), 'unchanged')
})

await check('witness: the player line left untranslated is refused `unchanged`, per line', () => {
  // `3d` reads member lines only; a 4+ word player line unchanged is `3c`’s.
  const input = { ...witnessInput, playerInput: 'não fui eu, de verdade', lines: [{ character_id: 'm1', speaker: 'Jess', text: 'tranquilo, eu também' }] }
  assert.equal(groupWitnessProblem(input as never,
    { player: 'não fui eu, de verdade', lines: ['I’m fine too.'] }), 'unchanged')
})

await check('witness: `<native>: <english>` (the native echoed) is refused `unchanged`', () => {
  const input = { ...witnessInput, playerInput: '¿Qué tal?', lines: [{ character_id: 'm1', speaker: 'Jess', text: 'no fui yo, de verdad' }] }
  assert.equal(groupWitnessProblem(input as never,
    { player: 'How are you?', lines: ['no fui yo, de verdad: it wasn\'t me'] }), 'unchanged')
})

await check('witness: a short line that translates to itself is still accepted', () => {
  for (const text of ['ok', 'kkkk']) {
    const input = { ...witnessInput, playerInput: '', lines: [{ character_id: 'm1', speaker: 'Jess', text }] }
    assert.equal(groupWitnessProblem(input as never, { player: '', lines: [text] }), null)
  }
})

await check('witness: the call names the language, the members and the shape', () => {
  const request = buildGroupWitnessRequest(witnessInput as never, 'test-model')
  const system = request.messages[0].content
  assert.ok(system.includes('Brazilian Portuguese'), 'the language must be named')
  assert.ok(system.includes('Elena, Mara'), 'the member names must be spelled exactly')
  assert.ok(system.includes('{"player":'), 'the JSON shape must be stated')
  assert.equal(request.temperature, 0)
  assert.ok(request.responseSchema, 'a structured call')
})

await check('witness: English chats store nothing, so their documents are byte-identical', async () => {
  // An English turn never gets the field: `groupWitnessEventFields(not_needed)` is {}.
  assert.deepEqual(groupWitnessEventFields({ status: 'not_needed' }), {})
  // The processor only starts the copy for a non-English chat.
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('language: turnGroupLanguage'), 'the copy is told the turn’s settled language, undefined for English')
})

await check('witness: never an explicit null; a failure writes witness_status', () => {
  // §7 and AGENTS §3: an accepted copy writes `witness`, a refused one writes the
  // `witness_status` marker. Nothing ever writes `witness: null`.
  const accepted = groupWitnessEventFields({ status: 'accepted', witness: { lang: 'pt', player_input: '', lines: [] }, attempts: 1 })
  assert.deepEqual(Object.keys(accepted), ['witness'])
  assert.deepEqual(groupWitnessEventFields({ status: 'rejected', reason: 'length', attempts: 2 }), { witness_status: 'failed' })
})

await check('pickup: a typed line’s English copy is used only if already settled', async () => {
  // Not settled: a reader sees nothing and reads native, as today (no wait).
  const never = async () => new Promise<never>(() => {})
  const pending = startGroupPickupCopy('Você demorou.', { language: PT_WITNESS, call: never })
  assert.equal(pending.settled(), undefined)
  pending.cancel()
  // Settled: the declined copy is returned.
  const settled = startGroupPickupCopy('Você demorou.', { language: PT_WITNESS, call: async () => ({ content: JSON.stringify({ player: 'You took your time.' }), finishReason: 'stop' }) })
  await settled.promise
  assert.equal(settled.settled(), 'You took your time.')
  // An English chat makes no copy at all.
  const none = startGroupPickupCopy('You took your time.', { language: null })
  assert.equal(none.settled(), undefined)
})

await check('witness: stripped from every payload the app receives', async () => {
  const { publicGroupData } = await import('../src/services/group-chat/public')
  const turn = { data: { player_input: 'Você demorou.', witness: { lang: 'pt', player_input: 'You took your time.', lines: [] }, lines: [] } }
  assert.ok(!JSON.stringify(publicGroupData(turn as never)).includes('witness'), 'the witness must not reach a payload')
})

await check('witness: never on the reply path; a settled reader reads it first', async () => {
  // Located after the completion frame, started beside the selfies and ideas.
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  const completion = source.indexOf("type: 'generation_complete'")
  const witnessStart = source.indexOf('const witness = startGroupWitness')
  assert.ok(witnessStart > completion, 'the copy must start after the completion frame')
})


if (fail > 0) {
  console.log(`\ngroup-reply-language audit: ${pass} passed, ${fail} failed`)
  process.exit(1)
}

if (process.argv.includes('--bites')) {
  await runBites()
} else {
  console.log(`\ngroup-reply-language audit: ${pass} passed, 0 failed`)
}

// ── bites ────────────────────────────────────────────────────────────────────
type Edit = [file: string, from: string, to: string]
type Mutation = { name: string; check: string; edits: Edit[] }

async function runBites() {
  const root = await mkdtemp(join(import.meta.dir, '.group-reply-language-bites-'))
  const server = new URL('..', import.meta.url).pathname
  const AUDIT = 'scripts/group-reply-language-audit.ts'
  const replyLanguage = 'src/utils/reply-language.ts'
  const prompt = 'src/services/group-chat/prompt.ts'
  const lines = 'src/services/group-chat/lines.ts'
  const ideas = 'worker/lib/group-reply-ideas.ts'
  const detector = 'worker/lib/reply-language-check.ts'
  const processor = 'worker/processors/group-turn.processor.ts'
  const witnessSrc = 'src/services/group-chat/witness.ts'

  const mutations: Mutation[] = [
    { name: 'switch: the group list is ignored', check: 'switch: only a language in both switches is on for a group',
      edits: [[replyLanguage, 'return enabledReplyLanguages(enabledCodes).filter((entry) => group.has(entry.code))', 'return enabledReplyLanguages(enabledCodes).filter(() => true)']] },
    { name: 'switch: the helper ignores the group list', check: 'switch: one helper decides and no group file reads the switch',
      edits: [[replyLanguage, 'return enabledGroupReplyLanguages(groupCodes, enabledCodes).find((entry) => entry.code === code)', 'return enabledReplyLanguages(enabledCodes).find((entry) => entry.code === code)']] },
    { name: 'rule: absent from the dynamic message', check: 'rule: present only for a non-English chat and last in the dynamic message',
      edits: [[prompt, 'if (input.replyLanguageRule) parts.push(input.replyLanguageRule)', 'if (false) parts.push(input.replyLanguageRule)']] },
    { name: 'rule: English gains an empty paragraph', check: 'rule: English writer message is byte-identical',
      edits: [[prompt, 'if (input.replyLanguageRule) parts.push(input.replyLanguageRule)', "parts.push(input.replyLanguageRule ?? '')"]] },
    { name: 'rule: the static group prompt moves', check: 'rule: static prompts are byte-identical and never carry it',
      edits: [[prompt, 'if (input.members.some(member => member.group.gender)) parts.push(MEMBER_BODY_RULE)\n  return parts.join(\'\\n\\n\')', "if (input.members.some(member => member.group.gender)) parts.push(MEMBER_BODY_RULE)\n  return parts.join('\\n')"]] },
    { name: 'rule: the language name is lost', check: "rule: names the chat's language, its variety and the Name: message format",
      edits: [[replyLanguage, 'write every message in ${entry.name}', 'write every message in English']] },
    { name: 'rule: the region is dropped', check: "rule: names the chat's language, its variety and the Name: message format",
      edits: [[replyLanguage, 'text in ${entry.name}.${variety} The example', 'text in ${entry.name}. The example']] },
    { name: 'rule: the writer never gets it', check: "rule: every writer call gets the turn's language and gender",
      edits: [[processor, "replyLanguageRule: turnGroupLanguage ? groupReplyLanguageAndGenderRule(turnGroupLanguage, knownGender ?? 'unknown') : undefined,", 'replyLanguageRule: undefined,']] },
    { name: 'rule: the heat rule is dropped', check: 'rule: the adult heat rule is not weakened',
      edits: [[prompt, '`${heatRule(member.name, input.player)}\\nSay something new each time', '`Say something new each time']] },
    { name: 'lines: accented names stop parsing', check: 'lines: Portuguese lines parse, filter and time',
      edits: [[lines, 'export const SPEAKER_PREFIX = /^\\*{0,2}([^:*\\n]+?)\\*{0,2}\\s*:\\s*(.*)$/u', 'export const SPEAKER_PREFIX = /^\\*{0,2}([A-Za-z ]+?)\\*{0,2}\\s*:\\s*(.*)$/u']] },
    { name: 'lines: the question mark stops ending a sentence', check: 'lines: Spanish lines survive inverted marks, accents and emoji',
      edits: [[lines, 'const sentenceEnd = new RegExp(String.raw`(?:[.!?…]|${emoji})(?=\\s|$)(?:\\s*${emoji}(?=\\s|$))*`, \'gu\')', 'const sentenceEnd = new RegExp(String.raw`(?:[.!…]|${emoji})(?=\\s|$)(?:\\s*${emoji}(?=\\s|$))*`, \'gu\')']] },
    { name: 'lines: stage directions stop stripping', check: 'lines: trimming and stage directions hold in Portuguese and Spanish',
      edits: [[lines, 'return text.replace(/\\*[^*]*\\*/g, \'\')', 'return text']] },
    { name: 'lines: the repeated opener check is off', check: 'lines: the self-named, opener and duplicate checks work in Portuguese',
      edits: [[lines, 'if (options.repeatedOpener && member.id === options.addressed && firstWords !== undefined', 'if (false && member.id === options.addressed && firstWords !== undefined']] },
    { name: 'lines: line timing loses its jitter', check: 'lines: English fixtures are byte-identical',
      edits: [[lines, 'at += 1500 + Math.floor(rng() * 2501)', 'at += 1500']] },
    { name: 'detection: an unprompted turn starts the check', check: 'detection: only a typed player turn starts the check',
      edits: [[detector, 'if (!input.isTyped) return false', 'if (false) return false']] },
    { name: 'detection: the wait cap grows', check: 'detection: only the first typed message waits, for the part of 700 ms left',
      edits: [[detector, 'export const REPLY_LANGUAGE_WAIT_MS = 700', 'export const REPLY_LANGUAGE_WAIT_MS = 5000']] },
    { name: 'detection: the writing memory is lost', check: 'detection: a settled answer writes the save and the account memory',
      edits: [[processor, "'preferences.reply_language_written'", "'preferences.reply_language_writtenX'"]] },
    { name: 'detection: the wait is not the capped one', check: 'detection: starts beside the router, applies before the writers, lands next turn otherwise',
      edits: [[processor, 'await groupLanguageCheck.waitAtPrompt(groupLanguageStartedAt)', 'await groupLanguageCheck.waitAtPrompt(0)']] },
    { name: 'idea tap: the processor ignores the job marker', check: 'idea tap: no language check on a tap; the same text typed checks',
      edits: [[processor, 'return origin === \'player\' && !fromIdea', 'return origin === \'player\'']] },
    { name: 'idea tap: the check ignores the job’s marker', check: 'idea tap: the processor gates on the job’s own marker',
      edits: [[processor, 'isTyped: groupTurnIsTyped(origin, job.data.fromIdea)', 'isTyped: origin === \'player\'']] },
    { name: 'idea tap: the socket drops the payload field', check: 'idea tap: only a literal `true` in the payload reaches the job',
      edits: [['src/services/play-ws.service.ts', '            ...(payload.from_idea === undefined ? {} : { fromIdea: payload.from_idea }),\n', '']] },
    { name: 'idea tap: the dispatch accepts a non-true value', check: 'idea tap: only a literal `true` in the payload reaches the job',
      edits: [['src/services/generation.service.ts', 'return value === true ? true : undefined', 'return value ? true : undefined']] },
    { name: 'routing: the English copy is passed as the route text', check: 'routing: the processor routes the native line and the chat’s language, never the pickup copy',
      edits: [[processor, "text: origin === 'player' ? userMessage : '',", "text: origin === 'player' ? 'You took your time.' : '',"]] },
    { name: 'routing: the language is dropped from the call', check: 'routing: the processor routes the native line and the chat’s language, never the pickup copy',
      edits: [[processor, '...(turnGroupLanguage ? { language: turnGroupLanguage.code } : {})', '...({})']] },
    { name: 'ideas: the player is given the English half', check: 'ideas: pairs give the player local only',
      edits: [[ideas, 'kept.push(local)', 'kept.push(en)']] },
    { name: 'ideas: the guard is not run', check: 'ideas: the grounding guard reads the English half',
      edits: [[ideas, 'if (classifyChoiceGrounding(en, grounding).length) continue', 'if (false) continue']] },
    { name: 'ideas: a verbatim local survives', check: 'ideas: a verbatim local is dropped at three words',
      edits: [[ideas, "if (enKey.split(' ').length >= 3 && enKey === key(local)) continue", "if (enKey.split(' ').length >= 99 && enKey === key(local)) continue"]] },
    { name: 'ideas: the repeat key reads local', check: 'ideas: the repeat key reads the English half',
      edits: [[ideas, 'const enKey = key(en)', 'const enKey = key(local)']] },
    { name: 'ideas: a long half is accepted', check: 'ideas: bad, long, spoken or unpaired output is dropped',
      edits: [[ideas, 'if (length(en) > GROUP_IDEA_MAX_CHARS || length(local) > GROUP_IDEA_MAX_CHARS) continue', 'if (false) continue']] },
    { name: 'ideas: the English prompt changes', check: 'ideas: English request and output are byte-identical',
      edits: [[ideas, 'You write what the player sends next in an online group chat.', 'You write what the player sends next in an online group chat!']] },
    { name: 'ideas: the pairs line loses the language', check: 'ideas: the pairs instruction names the language, its variety and the shape',
      edits: [[ideas, '${entry.name}', '${entry.code}']] },
    { name: 'ideas: the pairs line loses the region', check: 'ideas: the pairs instruction names the language, its variety and the shape',
      edits: [[ideas, 'This chat writes in ${entry.name}. Use ${entry.variety}. Return', 'This chat writes in ${entry.name}. Return']] },
    { name: 'ideas: the settled language is dropped', check: 'ideas: the turn hands its settled language to the call',
      edits: [[processor, 'noteGroupIdeaLanguage(event, turnGroupLanguage)', 'noteGroupIdeaLanguage(event, undefined)']] },
    // ── 5a. the player's gender (brief rl-gc-6) ────────────────────────────
    { name: 'gender: the pt writer loses the gender line', check: 'gender: pt and es writers carry the line last, for each gender (6a)',
      edits: [['src/utils/prompt-builder.ts', '  return `${groupReplyLanguageRule(entry)}\\n${playerGenderWording(gender)}`', '  return groupReplyLanguageRule(entry)']] },
    { name: 'gender: the wrong gender is handed over (female -> male)', check: 'gender: pt and es writers carry the line last, for each gender (6a)',
      edits: [['src/utils/prompt-builder.ts', 'PLAYER GENDER (canon): the player character is female; use feminine wording', 'PLAYER GENDER (canon): the player character is male; use masculine wording']] },
    { name: 'gender: the ideas instruction loses the gender', check: 'gender: the ideas pair carries the gender, English ideas unchanged (6d)',
      edits: [[ideas, "\\n${playerGenderWording(gender, 'local')} The English en stays as the rules teach.`", '`']] },
    { name: 'gender: the ideas gender is dropped from the call', check: 'gender: the ideas pair carries the gender, English ideas unchanged (6d)',
      edits: [[ideas, 'groupIdeasPairsInstruction(language, gender)', 'groupIdeasPairsInstruction(language)']] },
    { name: 'gender: solo\'s line is changed', check: 'gender: one helper is the only source of the player-gender sentence',
      edits: [['src/utils/prompt-builder.ts', 'PLAYER GENDER (canon): the player character is male; use masculine wording', 'PLAYER GENDER (canon): the player character is a guy; prefer masculine wording']] },
    { name: 'gender: solo stops going through the helper', check: 'gender: one helper is the only source of the player-gender sentence',
      edits: [['src/utils/prompt-builder.ts', '  return playerGenderWording(gender)', "  return gender === 'male' ? 'PLAYER GENDER (canon): the player character is male; use masculine wording for the player wherever the narration or dialogue refers to them.' : playerGenderWording(gender)"]] },
    { name: 'identity: a group audit pin moves', check: "identity: the group-chat audit's English pins are unchanged",
      edits: [['scripts/group-chat-audit.ts', "'1726fd8d67c890965018052c73c858271a668c2706af65c1a8b34d5cfff0839c'", "'0726fd8d67c890965018052c73c858271a668c2706af65c1a8b34d5cfff0839c'"]] },
    // ── §7 the witness ─────────────────────────────────────────────────────
    { name: 'witness: a copy with a wrong line count is accepted', check: 'witness acceptance: each condition refuses, and both attempts are made',
      edits: [[witnessSrc, 'if (rawLines.length !== input.lines.length) return \'lines\'', 'if (false) return \'lines\'']] },
    { name: 'witness: the speaker is left out of the request', check: 'witness: the request names each line’s speaker, and asks for text only',
      edits: [[witnessSrc, '`${index + 1}. ${line.speaker ? `${line.speaker}: ` : \'\'}${line.text}`', '`${index + 1}. ${line.text}`']] },
    // Both per-line checks go together: an untranslated member line is also
    // caught by the native-echo rule below (equality implies containment), so
    // only removing the player's line changes the outcome. The player's check
    // is the one this bite must fail.
    { name: 'witness: the per-line unchanged check is removed', check: 'witness: the player line left untranslated is refused `unchanged`, per line',
      edits: [
        [witnessSrc, 'if (unchanged(String(input.playerInput ?? \'\'), String(candidate.player ?? \'\'))) return \'unchanged\'', 'if (false) return \'unchanged\''],
        [witnessSrc, 'if (unchanged(input.lines[index].text, englishLines[index])) return \'unchanged\'', 'if (false) return \'unchanged\''],
      ] },
    { name: 'witness: the own-speaker prefix strip is removed', check: 'witness: a line’s own speaker prefix is stripped, not refused; the stored copy has no prefix',
      edits: [[witnessSrc, 'if (!opensWithSpeaker(english, speaker)) return english', 'if (true) return english']] },
    { name: 'witness: another speaker’s prefix is accepted', check: 'witness: a line copied as another member is refused `speaker`',
      edits: [[witnessSrc, 'if (opensWithSpeaker(english, name) && !opensWithSpeaker(native, name)) return \'speaker\'', '']] },
    { name: 'witness: the strip is applied to a wrong speaker', check: 'witness: a line’s own speaker prefix is stripped, not refused; the stored copy has no prefix',
      edits: [[witnessSrc, "const speaker = String(line.speaker ?? '').trim()", "const speaker = 'Mara'"]] },
    { name: 'witness: the finish reason is ignored', check: 'witness acceptance: each condition refuses, and both attempts are made',
      edits: [[witnessSrc, "if (candidate.finishReason && candidate.finishReason !== 'stop') return 'finish'", '']] },
    { name: 'witness: a lost member name is accepted', check: 'witness acceptance: each condition refuses, and both attempts are made',
      edits: [[witnessSrc, 'if (groupContainsName(native, name) && !groupContainsName(english, name)) return \'names\'', '']] },
    { name: 'witness: the retry is never tried', check: 'witness acceptance: each condition is exercised through the retry, then failure',
      edits: [[witnessSrc, 'const models = [deps.primaryModel ?? AI_MODELS.witnessCopy, deps.retryModel ?? AI_MODELS.metadata]', 'const models = [deps.primaryModel ?? AI_MODELS.witnessCopy]']] },
    { name: 'witness: a transport failure throws', check: 'witness: a transport failure reads as finish and never throws',
      edits: [[witnessSrc, '} catch {\n      lastReason = \'finish\'\n      continue\n    }', '} catch (error) {\n      throw error\n    }']] },
    { name: 'witness: the language is never named', check: 'witness: the call names the language, the members and the shape',
      edits: [[witnessSrc, "`- Translate faithfully, line by line, from ${input.language?.name ?? 'the chat\\'s language'} into English.`", "'- Translate faithfully into English.'"]] },
    { name: 'witness: a failure writes no marker', check: 'witness: never an explicit null; a failure writes witness_status',
      edits: [[witnessSrc, "  if (outcome.status === 'accepted') return { witness: outcome.witness }\n  return { witness_status: 'failed' }", "  if (outcome.status === 'accepted') return { witness: outcome.witness }\n  return {}"]] },
    { name: 'pickup: a pending copy reads as settled', check: 'pickup: a typed line’s English copy is used only if already settled',
      edits: [[witnessSrc, 'settled: () => result,', 'settled: () => result ?? \'\',' ]] },
    { name: 'witness: the payload keeps it', check: 'witness: stripped from every payload the app receives',
      edits: [['src/services/group-chat/public.ts', "&& key !== 'witness' && key !== 'witness_status'", '']] },
  ]

  try {
    await cp(join(server, 'src'), join(root, 'src'), { recursive: true })
    await cp(join(server, 'worker'), join(root, 'worker'), { recursive: true })
    await mkdir(join(root, 'scripts'), { recursive: true })
    await cp(join(server, AUDIT), join(root, AUDIT))
    await cp(join(server, 'scripts/group-chat-audit.ts'), join(root, 'scripts/group-chat-audit.ts'))
    await symlink(join(server, 'node_modules'), join(root, 'node_modules'), 'dir')

    const runAudit = async () => {
      const child = Bun.spawn(['bun', '--no-env-file', 'run', AUDIT], {
        cwd: root, env: { ...process.env, NODE_ENV: 'test' }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
      })
      const timer = setTimeout(() => child.kill(9), 120_000)
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
      clearTimeout(timer)
      return { stdout, stderr, code }
    }

    const clean = await runAudit()
    assert.equal(clean.code, 0, `the unmutated copy must pass:\n${clean.stdout}\n${clean.stderr}`)
    console.log(`baseline: clean copy passes (${(clean.stdout.match(/^  ok /gm) ?? []).length} checks)`)

    let bitten = 0
    for (const mutation of mutations) {
      const originals = new Map<string, string>()
      try {
        for (const [file, from, to] of mutation.edits) {
          const path = join(root, file)
          // Two edits to one file stack: each reads what the previous one wrote.
          const text = await readFile(path, 'utf8')
          if (!originals.has(path)) originals.set(path, text)
          assert.ok(text.includes(from), `${mutation.name}: mutation anchor missing: ${from}`)
          await writeFile(path, text.replaceAll(from, to))
        }
        const result = await runAudit()
        assert.notEqual(result.code, 0, `${mutation.name}: audit accepted broken behavior\n${result.stdout}`)
        assert.ok((result.stdout + result.stderr).includes(`FAIL ${mutation.check}`),
          `${mutation.name}: failed outside the intended check\n${result.stdout}\n${result.stderr}`)
        bitten++
        console.log(`BITE ${mutation.name}: exit ${result.code}; FAIL ${mutation.check}`)
      } finally {
        for (const [path, original] of originals) await writeFile(path, original)
      }
    }
    console.log(`group-reply-language bites: ${bitten}/${mutations.length} mutations rejected; scratch sources restored and removed`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
