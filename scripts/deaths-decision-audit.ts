/**
 * DEATHS-DECISION: the deaths check is a decision model (owner, 2026-11-29).
 * One pick-one question per cast member; the code mints every option and the
 * model only picks. What is left to check is structural, and this pins it
 * against a fake decisions endpoint (no network, no keys):
 *
 *   (a) routing: OpenAI's model goes to OpenAI only with Azure ignored; Jev to
 *       its zero-retention host.
 *   (b) the living are asked died/none, the dead returned/none, the
 *       protagonist is never asked.
 *   (c) the request carries the whole player line, the narration, and the last
 *       two earlier turns only.
 *   (d) a pick at 0.5 or above is recorded; 0.49 is not.
 *   (e) a person the check read nowhere is not asked, so cannot be recorded.
 *   (f) a person named only in an earlier turn is recorded (the "he" case).
 *   (g) the evidence is the sentence the second question picked; a sentence
 *       from the player's line makes the source "player".
 *   (h) a failed evidence pick still records the change, with no sentence.
 *   (i) a first model that fails sends the question to the backup model.
 *   (j) both failing records nobody and does not throw.
 *   (k) an answer missing a question counts as a failure, not as "no change".
 *   (l) a turn that names nobody (here or in the two earlier turns) makes no
 *       request and reports no stage.
 *   (m) a role counts as a mention only as its whole phrase ("the lighthouse
 *       keeper"), never a stray word of a long role; a kinship alias
 *       ("father") counts; and the question says who the person is.
 *
 *   bun --no-env-file run scripts/deaths-decision-audit.ts
 *   bun --no-env-file run scripts/deaths-decision-audit.ts --bites
 */
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const { extractLifecycleChanges } = await import('../worker/lib/character-lifecycle-extractor')
const { buildDecisionRequest } = await import('../src/ai/decisions')
const { AI_MODELS } = await import('../src/ai')

let pass = 0
let fail = 0
async function check(label: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    pass++
    console.log(`  ok   ${label}`)
  } catch (error) {
    fail++
    console.log(`  FAIL ${label}`)
    console.log(`       ${(error as Error).message.split('\n').join('\n       ')}`)
  }
}

type Body = { model: string; state: any; questions: Record<string, { criteria: Record<string, string> }> }
/** A fake decisions endpoint. `answer` gets each request and returns the
 *  per-question probabilities, or a status number to fail with. */
function fakeEndpoint(answer: (body: Body, n: number) => Record<string, Record<string, number>> | number) {
  const bodies: Body[] = []
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as Body
    bodies.push(body)
    const out = answer(body, bodies.length - 1)
    if (typeof out === 'number') return new Response('{}', { status: out })
    const answers = Object.fromEntries(
      Object.entries(out).map(([key, probabilities]) => {
        const choice = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0]
        return [key, { type: 'choice', choice, probabilities, confidence: probabilities[choice] }]
      }),
    )
    return new Response(JSON.stringify({ answers, usage: { prompt_tokens: 100, cost: 0.00001 } }), { status: 200 })
  }) as unknown as typeof fetch
  return bodies
}
/** Answers every question in a request the same way, unless overridden by key. */
const allNone = (body: Body, over: Record<string, Record<string, number>> = {}) =>
  Object.fromEntries(Object.entries(body.questions).map(([key, q]) => [key, over[key] ?? Object.fromEntries(Object.keys(q.criteria).map((o) => [o, o === 'none' ? 1 : 0]))]))
/** Picks the evidence option whose sentence includes `text`. */
const pickSentence = (body: Body, text: string) =>
  Object.fromEntries(Object.entries(body.questions).map(([key, q]) => [key, Object.fromEntries(Object.entries(q.criteria).map(([o, s]) => [o, s.includes(text) ? 1 : 0]))]))
const isEvidence = (body: Body) => Object.keys(body.questions).every((k) => k.startsWith('e'))

const PROSE = '*Harlan takes the arrow meant for you. It catches him under the collarbone, and he is still.* *Wren kneels beside him.*'
const base = {
  prose: PROSE,
  playerTurn: 'I raise my sword and charge.',
  candidates: [{ canonical_name: 'Harlan' }, { canonical_name: 'Wren' }, { canonical_name: 'Aria', is_protagonist: true }],
  deceasedNames: [] as string[],
  sequence: 7,
  hedgeMs: 30,
}

await check('(a) OpenAI goes to OpenAI only with Azure ignored; Jev to its zero-retention host', () => {
  const openai: any = buildDecisionRequest({ model: AI_MODELS.deathsDecision, state: {}, questions: {} })
  assert.equal(AI_MODELS.deathsDecision, 'openai/gpt-6-luna-decisions')
  assert.deepEqual(openai.provider.only, ['OpenAI'])
  assert.ok(openai.provider.ignore.includes('Azure'), 'Azure must be ignored')
  assert.equal(openai.provider.allow_fallbacks, false)
  const jev: any = buildDecisionRequest({ model: AI_MODELS.deathsDecisionBackup, state: {}, questions: {} })
  assert.equal(AI_MODELS.deathsDecisionBackup, 'typesafe/jev-1.14')
  assert.deepEqual(jev.provider.only, ['typesafe/zdr'])
})

await check('(b) the living get died/none, the dead returned/none, the protagonist is never asked', async () => {
  const bodies = fakeEndpoint((b) => allNone(b))
  // Aria is named, so only her being the protagonist keeps her out.
  await extractLifecycleChanges({ ...base, prose: PROSE + ' *Aria draws her bow.*', deceasedNames: ['Wren'] })
  const q = bodies[0].questions
  assert.equal(Object.keys(q).length, 2, 'two NPCs, no protagonist')
  const options = Object.values(q).map((x) => Object.keys(x.criteria).sort().join('/'))
  assert.deepEqual(options, ['died/none', 'none/returned'])
  assert.ok(!JSON.stringify(q).includes('What became of Aria'), 'the protagonist is not asked about')
})

await check('(c) the request carries the whole player line, the narration, and the last two earlier turns', async () => {
  const bodies = fakeEndpoint((b) => allNone(b))
  await extractLifecycleChanges({ ...base, earlierTurns: [
    { player: 'one', prose: 'first turn' }, { player: 'two', prose: 'second turn' }, { player: 'three', prose: 'third turn' },
  ] })
  const state = bodies[0].state
  assert.equal(state.player_turn, 'I raise my sword and charge.')
  assert.equal(state.narration, PROSE)
  assert.deepEqual(state.earlier_turns.map((t: any) => t.narration), ['second turn', 'third turn'])
})

await check('(d) a pick at 0.5 is recorded; 0.49 is not', async () => {
  fakeEndpoint((b) => (isEvidence(b) ? pickSentence(b, 'he is still') : allNone(b, { p0: { died: 0.5, none: 0.5 } })))
  const at = await extractLifecycleChanges(base)
  assert.deepEqual(at.map((d) => [d.name, d.state]), [['Harlan', 'deceased']])
  fakeEndpoint((b) => allNone(b, { p0: { died: 0.49, none: 0.51 } }))
  assert.deepEqual(await extractLifecycleChanges(base), [])
})

await check('(e) a person the check read nowhere is not asked, so cannot be recorded', async () => {
  const bodies = fakeEndpoint((b) => (isEvidence(b) ? pickSentence(b, 'Wren') : allNone(b, { p1: { died: 0.99, none: 0.01 } })))
  const out = await extractLifecycleChanges({ ...base, candidates: [{ canonical_name: 'Harlan' }, { canonical_name: 'Ollen' }] })
  assert.deepEqual(out, [])
  assert.ok(!JSON.stringify(bodies[0].questions).includes('Ollen'), 'Ollen must not be asked about')
})

await check('(f) a person named only in an earlier turn is recorded', async () => {
  fakeEndpoint((b) => (isEvidence(b) ? pickSentence(b, 'He drops') : allNone(b, { p0: { died: 0.9, none: 0.1 } })))
  const out = await extractLifecycleChanges({
    ...base,
    prose: '*The trapdoor bangs open. He drops, and the rope snaps taut.*',
    candidates: [{ canonical_name: 'Kael' }, { canonical_name: 'Magistrate Roo' }],
    earlierTurns: [{ player: 'I watch.', prose: '*The guards march Kael up onto the gallows.*' }],
  })
  assert.deepEqual(out.map((d) => [d.name, d.state]), [['Kael', 'deceased']])
  assert.ok(out[0].evidence.startsWith('He drops'), `evidence: ${out[0].evidence}`)
})

await check('(g) the evidence is the picked sentence; a player sentence makes the source "player"', async () => {
  fakeEndpoint((b) => (isEvidence(b) ? pickSentence(b, 'he is still') : allNone(b, { p0: { died: 0.9, none: 0.1 } })))
  const narrated = await extractLifecycleChanges(base)
  assert.equal(narrated[0].evidence, 'It catches him under the collarbone, and he is still.')
  assert.equal(narrated[0].source, 'narration')
  fakeEndpoint((b) => (isEvidence(b) ? pickSentence(b, 'my blade') : allNone(b, { p0: { died: 0.9, none: 0.1 } })))
  const authored = await extractLifecycleChanges({ ...base, playerTurn: '*I put my blade through Harlan.*', playerNarration: ['I put my blade through Harlan.'] })
  assert.equal(authored[0].evidence, 'I put my blade through Harlan.')
  assert.equal(authored[0].source, 'player')
})

await check('(h) a failed evidence pick still records the change, with no sentence', async () => {
  fakeEndpoint((b) => (isEvidence(b) ? 500 : allNone(b, { p0: { died: 0.9, none: 0.1 } })))
  const out = await extractLifecycleChanges(base)
  assert.deepEqual(out.map((d) => [d.name, d.state, d.evidence]), [['Harlan', 'deceased', '']])
})

await check('(i) a first model that fails sends the question to the backup model', async () => {
  const bodies = fakeEndpoint((b) => (b.model === AI_MODELS.deathsDecision ? 503 : isEvidence(b) ? pickSentence(b, 'he is still') : allNone(b, { p0: { died: 0.9, none: 0.1 } })))
  const out = await extractLifecycleChanges(base)
  assert.deepEqual(out.map((d) => d.name), ['Harlan'])
  assert.deepEqual(bodies.slice(0, 2).map((b) => b.model), [AI_MODELS.deathsDecision, AI_MODELS.deathsDecisionBackup])
})

await check('(j) both failing records nobody and does not throw', async () => {
  const bodies = fakeEndpoint(() => 500)
  assert.deepEqual(await extractLifecycleChanges(base), [])
  assert.equal(bodies.length, 2, 'one request and one backup')
})

await check('(k) an answer missing a question is a failure, so the backup answers', async () => {
  const bodies = fakeEndpoint((b) => {
    if (b.model === AI_MODELS.deathsDecision) return {}
    return isEvidence(b) ? pickSentence(b, 'he is still') : allNone(b, { p0: { died: 0.9, none: 0.1 } })
  })
  const out = await extractLifecycleChanges(base)
  assert.deepEqual(out.map((d) => d.name), ['Harlan'])
  assert.equal(bodies[1].model, AI_MODELS.deathsDecisionBackup)
})

await check('(l) a turn that names nobody makes no request and reports no stage', async () => {
  const bodies = fakeEndpoint((b) => allNone(b))
  const stages: string[] = []
  const out = await extractLifecycleChanges({
    ...base, prose: '*The rain keeps falling on the harbour.*', playerTurn: 'I wait.',
    earlierTurns: [{ player: 'I sit.', prose: '*The tide comes in.*' }], onStage: (stage) => stages.push(stage),
  })
  assert.deepEqual(out, [])
  assert.equal(bodies.length, 0, 'no request')
  assert.deepEqual(stages, [], 'no stage')
})

await check('(m) a whole role phrase or a kinship alias is a mention, a stray word of a role is not, and the question says who they are', async () => {
  const bodies = fakeEndpoint((b) => allNone(b))
  const cast = [
    { canonical_name: 'Bram', role: 'lighthouse keeper' },
    { canonical_name: 'Aldric', aliases: ['father'], role: 'blacksmith' },
    { canonical_name: 'Jess', role: 'Top of the year, colour-coded timetable, four hours of sleep' },
  ]
  await extractLifecycleChanges({ ...base, candidates: cast, playerTurn: 'I wait.',
    prose: '*The lighthouse keeper goes over the rail. Your father shouts. Nobody has slept in four hours this year.*' })
  const asked = JSON.stringify(bodies[0].questions)
  assert.ok(asked.includes('What became of Bram (lighthouse keeper)'), 'the role phrase must bring Bram in, and say who he is')
  assert.ok(asked.includes('What became of Aldric (also called father; blacksmith)'), 'the kinship alias must bring Aldric in, and say who he is')
  assert.ok(!asked.includes('Jess'), 'a stray word of a long role must not bring Jess in')
})

if (fail > 0) {
  console.log(`\ndeaths-decision audit: ${pass} passed, ${fail} failed`)
  process.exit(1)
}
if (process.argv.includes('--bites')) await runBites()
else console.log(`\ndeaths-decision audit: ${pass} passed, 0 failed`)

// ── bites ────────────────────────────────────────────────────────────────────
async function runBites() {
  const root = await mkdtemp(join(import.meta.dir, '.deaths-decision-bites-'))
  const server = new URL('..', import.meta.url).pathname
  const x = 'worker/lib/character-lifecycle-extractor.ts'
  const d = 'src/ai/decisions.ts'
  const mutations: Array<{ name: string; check: string; file: string; from: string; to: string }> = [
    { name: 'OpenAI may fall back to Azure', check: '(a)', file: d, from: "{ provider: { only: ['OpenAI'], ignore: [...BANNED_HOSTS], allow_fallbacks: false } }", to: "{ provider: { only: ['OpenAI'], allow_fallbacks: false } }" },
    { name: 'the dead are asked whether they died', check: '(b)', file: x, from: 'const dead = deceased.has(normalizeEntityName(card.name))', to: 'const dead = false' },
    { name: 'the protagonist is asked about', check: '(b)', file: x, from: ".filter((card) => !card.is_protagonist && card.canonical_name)", to: ".filter((card) => card.canonical_name)" },
    { name: 'every earlier turn is sent', check: '(c)', file: x, from: '.slice(-EARLIER_TURNS)', to: '.slice(0)' },
    { name: 'the cut-off is above 0.5', check: '(d)', file: x, from: 'const DECIDE_AT = 0.5', to: 'const DECIDE_AT = 0.6' },
    { name: 'the cut-off is below 0.5', check: '(d)', file: x, from: 'if (p < DECIDE_AT) return', to: 'if (p < 0.4) return' },
    { name: 'an unnamed person is asked about', check: '(e)', file: x, from: '  const named = candidates.filter((card) =>\n', to: '  const named = candidates.filter((card) => true ||\n' },
    { name: 'earlier turns are not searched for the name', check: '(f)', file: x, from: "const readText = [playerTurn, prose, ...earlier.flatMap((t) => [t.player_turn, t.narration])].join('\\n')", to: "const readText = [playerTurn, prose].join('\\n')" },
    { name: 'a role is not a mention', check: '(m)', file: x, from: "    (card.role !== '' && excerptHasPhrase(card.role, readText)))", to: "    false)" },
    { name: 'a role matches on any of its words', check: '(m)', file: x, from: "    (card.role !== '' && excerptHasPhrase(card.role, readText)))", to: "    (card.role !== '' && excerptNamesPerson(card.role, readText)))" },
    { name: 'the question does not say who they are', check: '(m)', file: x, from: 'What became of ${whoIs(card)} in THIS turn', to: 'What became of ${card.name} in THIS turn' },
    { name: 'a turn naming nobody still calls', check: '(l)', file: x, from: "  if (!named.length) {\n    log.info('lifecycle.skipped', { sequence: params.sequence, reason: 'no_one_named'", to: "  if (false) {\n    log.info('lifecycle.skipped', { sequence: params.sequence, reason: 'no_one_named'" },
    { name: 'sentences are split before the asterisks go', check: '(g)', file: x, from: "    .replace(/\\*/g, ' ')\n    .split(", to: "    .split(" },
    { name: 'the source ignores the player\'s sentences', check: '(g)', file: x, from: "index >= 0 && index < playerSentences.length ? 'player' : 'narration'", to: "'narration'" },
    { name: 'a failed evidence pick drops the death', check: '(h)', file: x, from: 'evidence = await ask(evidenceQuestions).catch(() => ({}))', to: 'evidence = await ask(evidenceQuestions)' },
    { name: 'the backup repeats the first model', check: '(i)', file: x, from: 'attempt === 0 ? AI_MODELS.deathsDecision : AI_MODELS.deathsDecisionBackup', to: 'AI_MODELS.deathsDecision' },
    { name: 'a missing answer is taken as no change', check: '(k)', file: d, from: "if (!a || !options.includes(String(a.choice))) throw new Error(`decision answer missing for ${key}`)", to: 'if (!a) continue' },
  ]
  try {
    await cp(join(server, 'src'), join(root, 'src'), { recursive: true })
    await cp(join(server, 'worker'), join(root, 'worker'), { recursive: true })
    await cp(join(server, 'scripts', 'deaths-decision-audit.ts'), join(root, 'scripts', 'deaths-decision-audit.ts'))
    await symlink(join(server, 'node_modules'), join(root, 'node_modules'), 'dir')
    let bitten = 0
    for (const m of mutations) {
      const path = join(root, m.file)
      const original = await readFile(path, 'utf8')
      assert.ok(original.includes(m.from), `${m.name}: anchor missing`)
      await writeFile(path, original.split(m.from).join(m.to))
      try {
        const proc = Bun.spawn(['bun', '--no-env-file', 'run', join(root, 'scripts', 'deaths-decision-audit.ts')], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
        const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())
        const code = await proc.exited
        assert.notEqual(code, 0, `${m.name}: the audit accepted it\n${out}`)
        assert.ok(out.includes(`FAIL ${m.check}`), `${m.name}: failed outside ${m.check}\n${out}`)
        bitten++
        console.log(`BITE ${m.name}: exit ${code}; FAIL ${m.check}`)
      } finally {
        await writeFile(path, original)
      }
    }
    console.log(`deaths-decision bites: ${bitten}/${mutations.length} mutations rejected; scratch removed`)
    if (bitten !== mutations.length) process.exit(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
