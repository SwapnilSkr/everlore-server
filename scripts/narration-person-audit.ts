/**
 * NARRATION PERSON: a third-person save must be narrated in the third person in
 * every language. The check reads the ENGLISH text only, and the correction is
 * carried into the next turn by a reminder, not a rewrite.
 *
 * Pure: no network, no DB, no model calls.
 *
 *   bun --no-env-file run scripts/narration-person-audit.ts
 */
import assert from 'node:assert/strict'

import { buildPrompt } from '../src/utils/prompt-builder'
import { narrationPersonIssues, repairAddressRule } from '../src/utils/prose-hygiene'
import { replyLanguageRule, type ReplyLanguageEntry } from '../src/utils/reply-language'

const PT: ReplyLanguageEntry = { code: 'pt', name: 'Brazilian Portuguese', label: 'Português' }

let pass = 0
let fail = 0
function check(name: string, fn: () => void) {
  try {
    fn()
    pass++
    console.log(`  ok   ${name}`)
  } catch (err) {
    fail++
    console.log(`  FAIL ${name}\n       ${(err as Error).message}`)
  }
}

function basePromptInput() {
  return {
    seedPrompt: 'A quiet inn at the edge of the pines.',
    isSentient: false,
    worldState: {},
    activeFlags: {},
    globalLore: '',
    retrievedLore: [],
    retrievedMemories: [],
    sceneSummary: null,
    recentEvents: [],
    userMessage: 'I sit down by the fire.',
    maxTokens: 1000,
    proseOnly: true,
  } as const
}

// ── (a) dialogue is not narration ───────────────────────────────────────────
check('(a) a character saying "I" in dialogue never counts', () => {
  assert.deepEqual(
    narrationPersonIssues({
      englishNarrative: '*Karine lowers her eyes.* "I don\'t know," *she says.*',
      playerAddressMode: 'role',
    }),
    [],
  )
})

// ── (b) first person in narration ───────────────────────────────────────────
check('(b) first-person narration is one first-person issue', () => {
  const issues = narrationPersonIssues({
    englishNarrative: '*I wake before the alarm and go down at seven.*',
    playerAddressMode: 'role',
  })
  assert.equal(issues.length, 1)
  assert.equal(issues[0].code, 'narration_person_drift')
  assert.equal(issues[0].severity, 'warning')
  assert.equal(issues[0].message, 'Narration left the third person.')
  assert.equal(issues[0].detail, 'first')
})

// ── (c) second person in narration ──────────────────────────────────────────
check('(c) second-person narration is one second-person issue', () => {
  const issues = narrationPersonIssues({
    englishNarrative: "*The corridor swallows the laugh. Beside you, Bram's grin hardens.*",
    playerAddressMode: 'role',
  })
  assert.equal(issues.length, 1)
  assert.equal(issues[0].code, 'narration_person_drift')
  assert.equal(issues[0].detail, 'second')
})

// ── (d) both at once ────────────────────────────────────────────────────────
check('(d) first and second person in one reply is one issue naming both', () => {
  const issues = narrationPersonIssues({
    englishNarrative: '*I step back as you reach for the latch.*',
    playerAddressMode: 'role',
  })
  assert.equal(issues.length, 1)
  assert.equal(issues[0].detail, 'first, second')
})

// ── (e) the other address modes and empty text are never checked ────────────
check('(e) you mode, self mode, null and empty text give no issue', () => {
  const firstPerson = '*I wake before the alarm and go down at seven.*'
  assert.deepEqual(narrationPersonIssues({ englishNarrative: firstPerson, playerAddressMode: 'you' }), [])
  assert.deepEqual(narrationPersonIssues({ englishNarrative: firstPerson, playerAddressMode: 'self' }), [])
  assert.deepEqual(narrationPersonIssues({ englishNarrative: null, playerAddressMode: 'role' }), [])
  assert.deepEqual(narrationPersonIssues({ englishNarrative: '', playerAddressMode: 'role' }), [])
})

// ── (f) the pronoun class is exact, not a prefix ────────────────────────────
check('(f) "Me" at a span start counts, a name like Imogen or Mystra does not', () => {
  const capitalMe = narrationPersonIssues({ englishNarrative: '*Me, I never asked for this.*', playerAddressMode: 'role' })
  assert.equal(capitalMe.length, 1)
  assert.equal(capitalMe[0].detail, 'first')
  assert.deepEqual(narrationPersonIssues({ englishNarrative: '*Imogen waits.*', playerAddressMode: 'role' }), [])
  assert.deepEqual(narrationPersonIssues({ englishNarrative: '*Mystra turns away.*', playerAddressMode: 'role' }), [])
})

// ── (g) the finding becomes the next turn's reminder ────────────────────────
check('(g) a persisted narration_person_drift reminder reaches the next prompt', () => {
  const withIssue = buildPrompt({
    ...basePromptInput(),
    recentEvents: [{ sequence: 1, data: { ai_response: '*I wake.*', prose_hygiene_issues: [{ code: 'narration_person_drift', severity: 'warning', message: 'Narration left the third person.', detail: 'first' }] } }],
  })
  assert.ok(
    withIssue.messages.some((message) => message.role === 'system' && message.content.includes('slipped out of the third person')),
    'the reminder is missing from the next prompt',
  )
  const withoutIssue = buildPrompt({
    ...basePromptInput(),
    recentEvents: [{ sequence: 1, data: { ai_response: '*She wakes.*', prose_hygiene_issues: [] } }],
  })
  assert.ok(!withoutIssue.messages.some((message) => message.content.includes('slipped out of the third person')))
})

// ── (h) the language rule carries the point of view ─────────────────────────
check('(h) a non-sentient non-English prompt keeps the third person; sentient and English do not', () => {
  const third = buildPrompt({ ...basePromptInput(), replyLanguage: PT })
  const rule = third.messages[third.messages.length - 2]
  assert.equal(rule.role, 'system')
  assert.ok(rule.content.endsWith('even where Brazilian Portuguese drops the pronoun.'), `last system message was: ${rule.content}`)

  const sentient = buildPrompt({ ...basePromptInput(), replyLanguage: PT, isSentient: true })
  assert.ok(!sentient.messages.some((message) => message.content.includes('POINT OF VIEW still holds')))

  const english = buildPrompt(basePromptInput())
  assert.ok(!english.messages.some((message) => message.content.includes('POINT OF VIEW still holds')))
})

// ── (i) the repair prompt keeps the point of view in another language ───────
check('(i) the non-English repair address rule stays in the third person', () => {
  const pt = repairAddressRule({ replyLanguage: 'pt', playerAddressMode: 'role' })
  assert.ok(pt.includes('third-person forms'))
  assert.ok(!pt.includes('"you"'), 'an English pronoun sample leaks into the non-English rule')
  assert.ok(!/\bI\b|\bme\b|\bmy\b/.test(pt), 'an English first-person pronoun leaks into the non-English rule')

  const english = repairAddressRule({ playerAddressMode: 'role' })
  assert.ok(english.includes('natural third-person pronouns'))
  assert.equal(
    english,
    '- Preserve immersive protagonist address. Never call the visible protagonist "player" or "user". Refer to them by canonical name or natural third-person pronouns.',
  )
})

console.log(`\nnarration-person audit: ${pass} checks passed${fail ? `, ${fail} failed` : ''}`)
process.exit(fail === 0 ? 0 : 1)
