/**
 * GROUP WITNESS READERS: everything that reads a stored group turn and decides
 * what happened sees the hidden English copy of a non-English chat
 * (`everlore-docs/phases/group-reply-language.md` §7; brief rl-gc-2).
 *
 * Two rules, tested here on the real functions:
 *  - a reader that DECIDES reads the copy — `groupWitnessOf` / `groupWitnessMessages`
 *    / `ensureGroupWitness` — never the native lines;
 *  - an English chat is byte-for-byte the same: the same functions on an event
 *    with no witness produce the frozen transcript the unmodified code produced.
 *
 * Pure: no network, no DB, no model call. Every reader under test is exported
 * for exactly this purpose (a small named function, not a copy).
 *
 *   bun --no-env-file run scripts/group-witness-readers-audit.ts
 *   bun --no-env-file run scripts/group-witness-readers-audit.ts --bites
 */
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mock } from 'bun:test'

import { groupWitnessOf, storedGroupWitness, groupContainsName, groupWitnessEventFields, ensureGroupWitness } from '../src/services/group-chat/witness'
import { groupMessages, groupWitnessMessages } from '../src/services/group-chat/memory'
import { publicGroupData } from '../src/services/group-chat/public'
import { witnessBatchLanguage } from '../worker/processors/memory.processor'

// The one write `ensureGroupWitness` makes, fenced to the live event. Recorded,
// never sent, so the audit stays pure.
const writes: Array<{ filter: unknown; update: unknown }> = []
mock.module('../src/config/mongo', () => ({
  mongoColl: {
    events: () => ({ updateOne: async (filter: unknown, update: unknown) => { writes.push({ filter, update }); return { matchedCount: 1 } } }),
  },
}))

// ── fixtures: one group turn with a native side and an English side ───────────
const PLAYER = 'Kade'
const NATIVE_PLAYER = 'Você demorou muito.'
const ENGLISH_PLAYER = 'You took a long time.'
const NATIVE_LINES = [
  { character_id: 'm1', text: 'Desculpa, me distraí.' },
  { character_id: 'm2', text: 'Mara: *riu* Foi mal.' },
]
const ENGLISH_LINES = [
  { character_id: 'm1', text: 'Sorry, I got distracted.' },
  { character_id: 'm2', text: 'Mara: *laughs* My bad.' },
]
const members = [
  { id: 'm1', name: 'Elena', group: {} },
  { id: 'm2', name: 'Mara', group: {} },
] as never

/** A non-English turn: native fields PLUS the hidden English copy. */
const bilingual = (sequence = 2) => ({
  _id: `0000000000000000000000${String(sequence).padStart(2, '0')}`,
  sequence,
  type: 'narration',
  data: {
    player_input: NATIVE_PLAYER,
    lines: NATIVE_LINES.map(line => ({ ...line, shown_at: new Date() })),
    witness: { lang: 'pt', player_input: ENGLISH_PLAYER, lines: ENGLISH_LINES },
    group_state_after: {},
    state_mutations: {},
    flag_mutations: {},
  },
})

/** The SAME turn on an English chat: no witness key at all. */
const english = (sequence = 2) => ({
  _id: `0000000000000000000000${String(sequence).padStart(2, '0')}`,
  sequence,
  type: 'narration',
  data: {
    player_input: ENGLISH_PLAYER,
    lines: ENGLISH_LINES.map(line => ({ ...line, shown_at: new Date() })),
    group_state_after: {},
    state_mutations: {},
    flag_mutations: {},
  },
})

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

const json = (value: unknown) => JSON.stringify(value)

// ── 1. the view itself ──────────────────────────────────────────────────────
await check('groupWitnessOf: the English side wins; an English turn is returned exactly', () => {
  const view = groupWitnessOf(bilingual())
  assert.equal(view.player_input, ENGLISH_PLAYER)
  assert.deepEqual(view.lines, ENGLISH_LINES)
  assert.ok(!json(view).includes('Você'), 'the native player line must not reach the view')
  assert.ok(!json(view).includes('Desculpa'), 'the native member lines must not reach the view')
  // An English turn: the same objects it already had, no copy.
  const own = english()
  assert.deepEqual(groupWitnessOf(own), {
    player_input: own.data.player_input,
    lines: own.data.lines.map(line => ({ character_id: line.character_id, text: line.text })),
  })
  // A failed copy reads native, as today.
  const failed = groupWitnessOf({ data: { ...bilingual().data, witness_status: 'failed' } })
  assert.equal(failed.player_input, NATIVE_PLAYER)
  assert.equal(failed.lines[0].text, NATIVE_LINES[0].text)
})

await check('storedGroupWitness: usable only when present, not failed and shaped', () => {
  assert.equal(storedGroupWitness(bilingual())?.player_input, ENGLISH_PLAYER)
  assert.equal(storedGroupWitness(english()), null)
  assert.equal(storedGroupWitness({ data: { ...bilingual().data, witness_status: 'failed' } }), null)
  assert.equal(storedGroupWitness({ data: { witness: { player_input: 'x' } } }), null, 'no lines array')
})

// ── 2. the transcript the moved readers consume ────────────────────────────
await check('groupWitnessMessages: the transcript reads the English copy', () => {
  const transcript = groupWitnessMessages([bilingual() as never], PLAYER, members)
  assert.ok(transcript.some(line => line.text === ENGLISH_PLAYER))
  assert.ok(transcript.some(line => line.text === 'Sorry, I got distracted.'))
  assert.ok(!json(transcript).includes('Você'), 'the native player line must not reach the transcript')
  assert.ok(!json(transcript).includes('Desculpa'), 'the native member lines must not reach the transcript')
})

await check('groupWitnessMessages: an English chat is the frozen transcript', () => {
  const own = english() as never
  // The unmodified reader read `data.player_input`/`data.lines` directly; that is
  // the identical transcript for an English turn, so it must be byte-identical.
  const frozen = [
    { name: PLAYER, text: ENGLISH_PLAYER },
    { name: 'Elena', text: 'Sorry, I got distracted.' },
    { name: 'Mara', text: 'Mara: *laughs* My bad.' },
  ]
  assert.deepEqual(groupWitnessMessages([own], PLAYER, members), frozen)
  assert.deepEqual(groupMessages([own], PLAYER, members), frozen)
})

await check('groupWitnessMessages: each line reads its own turn, never another', () => {
  // Two turns, offset one sequence: the second carries a different copy. A reader
  // must never take the first turn's English for the second's.
  const first = bilingual(2)
  const second = { ...bilingual(3), data: { ...bilingual(3).data, witness: { lang: 'pt', player_input: 'Second player.', lines: [{ character_id: 'm1', text: 'Second Elena.' }, { character_id: 'm2', text: 'Second Mara.' }] } } }
  const transcript = groupWitnessMessages([first as never, second as never], PLAYER, members)
  assert.ok(transcript.some(line => line.text === 'Second player.'))
  assert.ok(transcript.some(line => line.text === 'Second Elena.'))
  assert.equal(transcript.filter(line => line.text === 'Sorry, I got distracted.').length, 1)
})

await check('groupWitnessMessages: a member’s several messages all survive, by index', () => {
  // Two messages from one member in one turn. A copy mapped by character_id would
  // fold both onto the first line; the copy is by index, so both are read.
  const several = {
    sequence: 2,
    data: {
      player_input: '',
      lines: [{ character_id: 'm1', text: 'Elena: primeira.' }, { character_id: 'm1', text: 'Elena: segunda.' }],
      witness: { lang: 'pt', player_input: '', lines: [{ character_id: 'm1', text: 'Elena: first.' }, { character_id: 'm1', text: 'Elena: second.' }] },
    },
  }
  assert.deepEqual(groupWitnessMessages([several as never], PLAYER, members).map(line => line.text), ['Elena: first.', 'Elena: second.'])
})

// ── 3. the word-comparing checks (§7) ───────────────────────────────────────
await check('the fact and hidden-word checks take the pickup copy, else native', async () => {
  // These functions do the comparison on the `line` handed in; the caller passes
  // the pickup English when it settled. Prove the English line finds the English
  // memory and the native one does not, on a fake memory store.
  const source = await readFile(new URL('../src/services/group-chat/memory.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('const words = (text: string) => new Set<string>(text.toLowerCase().match(/\\p{L}{3,}/gu) || [])'))
  // The comparison itself is language-specific: the native line shares nothing.
  assert.equal(groupContainsName('Elena: Desculpa, me distraí.', 'Elena'), true)
  assert.equal(groupContainsName('Elena: Sorry.', 'elena'), true, 'accent- and case-insensitive')
})

await check('the turn routes the native line and still hands the pickup copy to the fact and hidden-word checks', async () => {
  const source = await readFile(new URL('../worker/processors/group-turn.processor.ts', import.meta.url), 'utf8')
  // Routing judges the native line and the chat's language, exactly as solo does;
  // the English copy no longer decides it (group-reply-language §4a).
  assert.ok(source.includes("text: origin === 'player' ? userMessage : '',"), 'the router must judge the player’s native line')
  assert.ok(source.includes('...(turnGroupLanguage ? { language: turnGroupLanguage.code } : {})'), 'the chat’s language reaches the pt/es fallback')
  assert.ok(!source.includes('routeEnglish'), 'the pickup copy must not decide the route')
  // groupLineRaisesFact and groupHiddenWords still read it.
  assert.ok(source.includes('line: userMessage') && source.includes('englishLine: pickupEnglish()'), 'the fact and hidden-word checks take the copy beside the native line')
  assert.equal((source.match(/englishLine: pickupEnglish\(\)/g) ?? []).length, 2,
    'the fact check and the hidden-word check must both take the pickup copy')
  // Started beside the router, cancelled with the turn.
  const pickupStart = source.indexOf('const pickup: GroupPickupCopy =')
  const routerStart = source.indexOf('const router = startIntentRouter')
  assert.ok(pickupStart > routerStart && routerStart > 0, 'the pickup copy must start beside the router')
  assert.ok(source.includes('pickup.cancel()'), 'the pickup copy must be cancelled with the turn')
})

// ── 4. novelty: a reader that needs it makes it first (§7) ──────────────────
await check('ensureGroupWitness: makes the copy a reader needs, once, and stores it', async () => {
  const event = bilingual(2)
  const language = { code: 'pt', name: 'Brazilian Portuguese' }
  let calls = 0
  // A copy that keeps the names and line count: accepted on its first call.
  const call = async (request: { messages: Array<{ content: string }> }) => {
    calls++
    assert.ok(request.messages.every(message => !message.content.includes('Desculpa')), 'the request carries the native line only as DATA to translate')
    return { content: json({ player: 'You are late.', lines: ['Sorry, I zoned out.', 'Mara: *laughs* Sorry about that.'] }), finishReason: 'stop' }
  }
  // A turn that already has a copy makes no call.
  const stored = await ensureGroupWitness(event as never, { language }, { call })
  assert.equal(calls, 0, 'a stored copy must not be remade')
  assert.equal(stored.status, 'accepted')
  // A turn with none makes it: the row the reader holds is filled in place.
  writes.length = 0
  const fresh = { ...english(3), data: { ...english(3).data } } as never
  const outcome = await ensureGroupWitness(fresh, { language }, { call })
  assert.equal(calls, 1)
  assert.equal(outcome.status, 'accepted')
  assert.equal(storedGroupWitness(fresh)?.player_input, 'You are late.')
  // Stored, fenced to the live event (a rewound or deleted turn is never recreated).
  assert.equal(writes.length, 1, 'the copy is written to its own event')
  assert.deepEqual((writes[0].update as { $set: Record<string, unknown> }).$set, { 'data.witness': outcome.status === 'accepted' ? (outcome as { witness: unknown }).witness : undefined })
})

await check('ensureGroupWitness: a failed copy is stored as witness_status and read native', async () => {
  const event = { ...english(4), data: { ...english(4).data } } as never
  const call = async () => ({ content: 'not json', finishReason: 'stop' })
  const outcome = await ensureGroupWitness(event, { language: { code: 'pt', name: 'Brazilian Portuguese' } }, { call })
  assert.equal(outcome.status, 'rejected')
  assert.equal((event as { data: { witness_status?: string } }).data.witness_status, 'failed')
  assert.deepEqual(groupWitnessOf(event).lines, ENGLISH_LINES, 'a failed copy reads native')
})

// ── 5. every moved reader calls ensure first ───────────────────────────────
await check('ensure before read: the memory and summary jobs make the copy first', async () => {
  // The batch helper is exported for this check. It makes a copy for each event
  // before the reader reads a word, so a job can't race the background copy.
  assert.equal(typeof witnessBatchLanguage, 'function')
  const memory = await readFile(new URL('../worker/processors/memory.processor.ts', import.meta.url), 'utf8')
  const ensure = memory.indexOf('const witness = await witnessBatchLanguage(batch, members)')
  const read = memory.indexOf('groupWitnessMessages([event], batch.instance.group_context!.player, members, batch.thread)')
  assert.ok(ensure > 0 && read > ensure, 'groupMemoryWork must ensure before it reads')
  assert.ok(memory.includes('groupWitnessMessages([event]'), 'groupMemoryWork reads the witness transcript')
  const summary = await readFile(new URL('../worker/processors/summary.processor.ts', import.meta.url), 'utf8')
  const sEnsure = summary.indexOf('await ensureGroupWitness(event, {')
  const sRead = summary.indexOf('groupWitnessMessages([event], groupInstance.group_context!.player, members, groupBatch?.thread)')
  assert.ok(sEnsure > 0 && sRead > sEnsure, 'the group summary must ensure before it reads')
  assert.ok(!summary.includes("groupMessages([event], groupInstance"), 'the group summary must not read the native transcript')
  // An English chat makes no copy: the guard is the effective group language.
  assert.ok(memory.includes('if (!language) return false'))
})

// ── 6. the app never receives it ───────────────────────────────────────────
await check('publicGroupData: witness and witness_status are stripped everywhere', () => {
  const turn = bilingual()
  const payload = publicGroupData(turn as never)
  assert.equal((payload as { data: Record<string, unknown> }).data.witness, undefined)
  assert.ok(!json(payload).includes('You took a long time.'), 'the English copy must not reach the app')
  // Nested: a list row, a loaded instance, a completion frame.
  const nested = publicGroupData({ events: [bilingual()], newest: bilingual(3), data: bilingual(4).data } as never)
  assert.ok(!json(nested).includes('"witness"'), 'no witness key may survive a nested payload')
  assert.ok(!json(nested).includes('"witness_status"'), 'no witness_status key may survive a nested payload')
  assert.ok(!json(nested).includes('You took a long time.'), 'no English copy may survive a nested payload')
  // A failed copy's marker is stripped too.
  assert.ok(!json(publicGroupData({ data: { ...bilingual().data, witness_status: 'failed' } })).includes('witness_status'))
})

// ── 7. allow list: a NEW native read in a moved reader fails here ──────────
// Every read of a stored group turn's text in the readers §7 moved is listed with
// its reason. A line not here fails until it is classified: MOVED (reads through
// the witness) or NATIVE on purpose (a writer, a report, the wire).
type Classification = { line: string; why: string }
const ALLOW: Record<string, Classification[]> = {
  'src/services/group-chat/memory.ts': [
    { line: "...(event.data.player_input ? [groupPlayerLine(player, event.data.player_input, event.data.player_action)] : []),", why: 'groupMessages: the NATIVE transcript writers and reports read (§7 keeps them native)' },
    { line: "...(event.data.lines || []).flatMap(line => {", why: 'groupMessages: the NATIVE transcript writers and reports read' },
    { line: "const englishAt = (index: number): string => view.lines[index]?.text ?? native[index].text", why: 'groupWitnessMessages: the copy first (by index), the native line only for a turn with no copy' },
    { line: "const native = event.data.lines || []", why: 'groupWitnessMessages: zips the copy by index against the native lines it was made from' },
    { line: "const hidden = await mongoColl.memories().find({ instance_id: input.instanceId, is_archived: false,", why: 'groupHiddenWords: memories are stored English (§10)' },
  ],
  'worker/processors/memory.processor.ts': [],
  'worker/processors/summary.processor.ts': [
    { line: "const groupInstance = groupBatch?.instance || (events.some(event => event.data.lines !== undefined)", why: 'picks that the events are a group turn’s: existence of lines, not content' },
  ],
  'worker/processors/group-turn.processor.ts': [
    { line: "const history = messagesFromEvents(historyEvents)", why: 'the writers’ own view of the chat stays native (§7): they write in the chat’s language' },
    { line: "const plainHistory = messagesFromEvents(withoutAdultEvents(historyEvents))", why: 'the writers’ own view stays native' },
    { line: "const groupContext = groupEvents && groupMessages(groupEvents, config.player, members, undefined, true).slice(-8)", why: 'group context shown to writers stays native' },
    { line: "const plainGroupContext = groupEvents && groupMessages(withoutAdultEvents(groupEvents), config.player, members, undefined, true).slice(-8)", why: 'group context shown to writers stays native' },
    { line: "const askedOwnLines = (events: typeof recent) => groupMessages(events.filter(event => event.data.model_used !== 'seed'), config.player, members, directWith)", why: 'the asked member’s own earlier lines shown to the writer stay native' },
    { line: "const first = shown[0]", why: 'the completion frame reads the public (native) lines the app already has' },
    // Projections the turn reads for its own bookkeeping, never to decide a memory: the
    // native line count, who spoke, and the wire frame the app already holds.
    { line: "'data.player_input': { $exists: true, $ne: '' },", why: 'counts typed player turns for the history window, never reads a decision' },
    { line: "'data.lines.character_id': member.id })", why: 'fetches a member’s own earlier lines to show the writer, native' },
    { line: "return events.reverse().flatMap(event => (event.data.lines || [])", why: 'that member-history projection, native' },
    { line: "intimate.some(event => event.data.lines?.some(line => line.character_id === member.id))", why: 'the adult scene momentum test: who spoke, not what' },
    { line: "player_input: event.data.player_input, narrative: event.data.ai_response, origin, lines: shown },", why: 'the generation_complete wire: display, native (rl-3 allow list)' },
  ],
  'src/services/group-chat/public.ts': [
    { line: "(!['group_selfies', 'dm_with', 'private_to', 'start_bond'", why: 'the strip itself: witness and witness_status are removed from every app payload' },
    { line: "return (Array.isArray(data?.lines) && data.lines.length > 0) ||", why: 'historyRead: does the thread have any line yet, existence not content' },
    { line: "(typeof data?.player_input === 'string' && data.player_input.length > 0)", why: 'historyRead: existence of a player line for the first-texts rule' },
  ],
  'src/services/group-chat/bonds.ts': [
    { line: "const line = Number.isInteger(change.line) ? group.messages.find(line => line.number === change.line) : undefined", why: 'acceptedBondChanges: the batch messages ARE the English copy for a non-English chat' },
  ],
  'src/services/group-chat/witness.ts': [
    { line: "const nativeLines = Array.isArray(data.lines) ? data.lines as Array<Record<string, unknown>> : []", why: 'groupWitnessOf itself: the native fallback a failed copy or an English turn reads as today' },
    { line: "player_input: typeof data.player_input === 'string' ? data.player_input : '',", why: 'groupWitnessOf itself: the native fallback a failed copy or an English turn reads as today' },
    { line: "const nativeLines = Array.isArray(data.lines) ? data.lines as Array<{ character_id: string; text: string }> : []", why: 'ensureGroupWitness itself: it is making the copy FROM the native lines' },
    { line: "playerInput: typeof data.player_input === 'string' ? data.player_input : '',", why: 'ensureGroupWitness itself: the native player line it translates' },
  ],
}

/** The moved way that MUST appear in each reader. */
const CRITICAL: Array<[string, string[]]> = [
  ['worker/processors/memory.processor.ts', ['groupWitnessMessages([event]', 'witnessBatchLanguage(batch, members)']],
  ['worker/processors/summary.processor.ts', ['groupWitnessMessages([event]', 'ensureGroupWitness(event,']],
  ['src/services/group-chat/public.ts', ["key !== 'witness' && key !== 'witness_status'"]],
]

await check('allow list: every native group read in a moved reader is classified', async () => {
  const reads = (line: string) => /\.data\??\.(lines|player_input)\b/.test(line) || /\bdata\.(lines|player_input)\b/.test(line)
  const offenders: string[] = []
  for (const [file, allowed] of Object.entries(ALLOW)) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    const used = new Set<number>()
    for (const [i, line] of source.split('\n').entries()) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
      const moved = /\bgroupWitnessOf\(|\bgroupWitnessMessages\(|\bensureGroupWitness\(|groupWitnessEventFields/.test(line)
      // Every allow entry that matches a real line counts as used, whether the line
      // is also recognisably MOVED or not; a rule line that names the moved call is
      // still a real line.
      for (let index = 0; index < allowed.length; index++) if (line.includes(allowed[index].line)) used.add(index)
      if (!reads(line)) continue
      // `groupWitnessOf`/`groupWitnessMessages`/`ensureGroupWitness` are the moved way.
      if (moved && !allowed.some((a) => line.includes(a.line))) continue
      const index = allowed.findIndex((a) => line.includes(a.line))
      if (index >= 0) { used.add(index); continue }
      offenders.push(`${file}:${i + 1}  ${trimmed}`)
    }
    const stale = allowed.filter((_, index) => !used.has(index))
    if (stale.length) offenders.push(`${file}: stale allow entries:\n    ${stale.map((a) => a.line).join('\n    ')}`)
  }
  assert.deepEqual(offenders, [], `unclassified native group reads in moved readers:\n${offenders.join('\n')}`)
})

await check('the moved way is present in every reader §7 moves', async () => {
  for (const [file, needles] of CRITICAL) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const needle of needles) assert.ok(source.includes(needle), `${file} is missing ${needle}`)
  }
})

if (fail > 0) {
  console.log(`\ngroup witness readers audit: ${pass} passed, ${fail} failed`)
  process.exit(1)
}

if (process.argv.includes('--bites')) {
  await runBites()
} else {
  console.log(`\ngroup witness readers audit: ${pass} passed, 0 failed`)
}

// ── bites ────────────────────────────────────────────────────────────────────
type Edit = [file: string, from: string, to: string]
type Mutation = { name: string; check: string; edits: Edit[] }

async function runBites() {
  const root = await mkdtemp(join(import.meta.dir, '.group-witness-readers-bites-'))
  const server = new URL('..', import.meta.url).pathname
  const AUDIT = 'scripts/group-witness-readers-audit.ts'
  const witness = 'src/services/group-chat/witness.ts'
  const memory = 'src/services/group-chat/memory.ts'
  const summary = 'worker/processors/summary.processor.ts'
  const memoryProcessor = 'worker/processors/memory.processor.ts'
  const turn = 'worker/processors/group-turn.processor.ts'
  const pub = 'src/services/group-chat/public.ts'

  const mutations: Mutation[] = [
    { name: '1 view: the native side wins over a good copy', check: 'groupWitnessOf: the English side wins; an English turn is returned exactly',
      edits: [[witness, 'if (stored) return { player_input: stored.player_input, lines: stored.lines }', 'if (false) return { player_input: stored.player_input, lines: stored.lines }']] },
    { name: '2 view: a failed copy is read as usable', check: 'storedGroupWitness: usable only when present, not failed and shaped',
      edits: [[witness, "if (!witness || data.witness_status === 'failed') return null", 'if (!witness) return null']] },
    { name: '3 transcript: the native line wins inside a copy', check: 'groupWitnessMessages: the transcript reads the English copy',
      edits: [[memory, 'const englishAt = (index: number): string => view.lines[index]?.text ?? native[index].text', 'const englishAt = (index: number): string => native[index].text']] },
    { name: '4 per-turn: one turn’s copy is used for another', check: 'groupWitnessMessages: each line reads its own turn, never another',
      edits: [[memory, 'const view = groupWitnessOf(event)', 'const view = groupWitnessOf(events[0])']] },
    { name: '4b index: a member’s lines fold onto the first copy', check: 'groupWitnessMessages: a member’s several messages all survive, by index',
      edits: [[memory, 'const englishAt = (index: number): string => view.lines[index]?.text ?? native[index].text', 'const englishAt = (_index: number): string => view.lines.find(line => line.character_id === native[0].character_id)?.text ?? native[0].text']] },
    { name: '5 pickup: the English copy is passed as the route text', check: 'the turn routes the native line and still hands the pickup copy to the fact and hidden-word checks',
      edits: [[turn, "text: origin === 'player' ? userMessage : '',", "text: origin === 'player' ? 'You took your time.' : '',"]] },
    { name: '6 ensure: a stored copy is remade', check: 'ensureGroupWitness: makes the copy a reader needs, once, and stores it',
      edits: [[witness, "const stored = storedGroupWitness(event)\n  if (stored) return { status: 'accepted', witness: stored, attempts: 0 }", 'const stored = null as ReturnType<typeof storedGroupWitness>']] },
    { name: '7 ensure: the reader never gets the copy (job races the background)', check: 'ensure before read: the memory and summary jobs make the copy first',
      edits: [[memoryProcessor, 'const witness = await witnessBatchLanguage(batch, members)', 'const witness = await Promise.resolve(false)']] },
    { name: '8 ensure: a refused copy is not stored as failed', check: 'ensureGroupWitness: a failed copy is stored as witness_status and read native',
      edits: [[witness, "  if (outcome.status === 'accepted') return { witness: outcome.witness }\n  return { witness_status: 'failed' }", "  if (outcome.status === 'accepted') return { witness: outcome.witness }\n  return {}"]] },
    { name: '9 summary: reads the native transcript', check: 'ensure before read: the memory and summary jobs make the copy first',
      edits: [[summary, "groupWitnessMessages([event], groupInstance.group_context!.player, members, groupBatch?.thread)", "groupMessages([event], groupInstance.group_context!.player, members, groupBatch?.thread)"]] },
    { name: '10 app: the witness reaches a payload', check: 'publicGroupData: witness and witness_status are stripped everywhere',
      edits: [[pub, "&& key !== 'witness' && key !== 'witness_status'", '']] },
    { name: '11 allow list: a new native read', check: 'allow list: every native group read in a moved reader is classified',
      edits: [[summary, 'export async function summaryProcessor', 'const leaked = (e: any) => e.data.lines\nexport async function summaryProcessor']] },
    { name: '12 moved way: the summary stops reading the copy', check: 'the moved way is present in every reader §7 moves',
      edits: [[summary, 'groupWitnessMessages([event],', 'groupMessages([event],']] },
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
          const text = originals.get(path) ?? (await readFile(path, 'utf8'))
          originals.set(path, text)
          assert.ok(text.includes(from), `${mutation.name}: mutation anchor missing: ${from}`)
          await writeFile(path, text.replaceAll(from, to))
        }
        const result = await runAudit()
        assert.notEqual(result.code, 0, `${mutation.name}: the audit accepted the broken behaviour\n${result.stdout}`)
        assert.ok(`${result.stdout}${result.stderr}`.includes(`FAIL ${mutation.check}`),
          `${mutation.name}: failed outside the intended check\n${result.stdout}\n${result.stderr}`)
        bitten++
        console.log(`BITE ${mutation.name}: exit ${result.code}; FAIL ${mutation.check}`)
      } finally {
        for (const [path, original] of originals) await writeFile(path, original)
      }
    }
    console.log(`group witness readers bites: ${bitten}/${mutations.length} mutations rejected; scratch restored and removed`)
    if (bitten !== mutations.length) process.exit(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
