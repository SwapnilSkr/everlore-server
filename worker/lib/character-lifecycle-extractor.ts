import { AI_MODELS } from '../../src/ai'
import { callDecision, type DecisionChoiceQuestion } from '../../src/ai/decisions'
import type { CharacterLifecycleDeltaDoc } from '../../src/models/world-event.model'
import { normalizeEntityName } from '../../src/services/entity-graph.service'
import { log } from '../../src/utils/logger'
import { excerptHasPhrase, excerptNamesPerson, excerptShowsSubjectPredicate, narrationOnly } from './scene-endpoint-adjudicator'
import { env } from '../../src/config/env'
import { hedgedCall } from './hedged-call'

/**
 * One quoted sentence, with the markup the model pasted around it removed:
 * the italics asterisks narration is written in, and an ellipsis standing in
 * for the start of the sentence it clipped ("*...her chest stops rising.*").
 * NORMALISATION, not judgement — what is left must still be found word for
 * word in the text.
 */
function cleanSpan(sentence: string): string {
  return sentence.replace(/\*/g, '').trim().replace(/^(?:\.{3}|…)\s*/, '').replace(/\s*(?:\.{3}|…)$/, '').trim()
}

/**
 * NOT USED BY THE LIVE CHECK since 2026-11-29 (a decision model now decides;
 * see `extractLifecycleChanges`). Kept for `scripts/repair-false-deaths.ts`
 * and the citation audit, which re-check stored deaths against their sentence.
 *
 * Does this excerpt actually establish THIS person's death? Returns the single
 * NARRATION SENTENCE that establishes it, or null.
 *
 * A sentence qualifies only if it satisfies the whole stack at once: it appears
 * verbatim in the narration (a), it names them (b), and it shows them as the
 * subject of a predicate (c). Returning the sentence rather than a boolean means
 * what gets STORED as the death's evidence is that verified sentence, not the
 * paragraph the model happened to paste around it.
 */
export function findDeathCitation(params: {
  name: string
  aliases?: string[]
  evidence: string
  prose: string
  /** Every name in the save, the protagonist included; finds who a pronoun means. */
  cast?: string[]
}): string | null {
  const surfaces = [params.name, ...(params.aliases || [])].filter(Boolean)
  // (b) it names them, and (c) the death is PREDICATED OF THEM — they are the
  // clause subject, not a bystander in a sentence where the word "dead" belongs
  // to something else. Naming alone still buried a live man: "The sound of
  // Kael's footsteps fades down the stone stairwell, leaving the steward alone
  // by the dead hearth" is narration, and it names the steward, and the only
  // thing dead in it is the fireplace. He went on speaking for thirty more
  // turns.
  //
  // Both halves must hold in the SAME SENTENCE, and every sentence of the
  // excerpt gets a turn. Testing the excerpt whole anchored (c) to its HEAD,
  // which is the same decapitation the presence verifier had to unlearn: a
  // model citing a death cites the paragraph around it, and English narrates a
  // death by naming the person once and then pronouncing them —
  //
  //   "He didn't cry out; he just went still. … Marn's sharp eyes were open,
  //    fixed on nothing."
  //
  // — so the excerpt opens on "He" and the naming sentence arrives third. That
  // refused a beam-crushing death the model reported at confidence 1.0. Per
  // sentence this is STRICTER than an excerpt-wide (b) ∧ (c), which would let
  // one sentence supply the name and a different one supply the predicate.
  //
  // Requiring the WHOLE excerpt to be verbatim, meanwhile, recorded zero of two
  // unambiguous live deaths. Asked for a contiguous span, the model returns the
  // death's sentences with the scene-setting between them dropped —
  //
  //   "Deshi's footing was already gone. … The surface closed over him without
  //    a ripple. Deshi did not come up."
  //
  // — which is four real sentences and one join that never existed in the
  // prose, and `prose.includes(evidence)` refused the lot. Checking (a) per
  // sentence discards exactly the fabricated joins and keeps every sentence the
  // narrator actually wrote. It loosens nothing: the sentence that buries
  // someone must still be one the narrator wrote, outside quotation marks.
  const narration = narrationOnly(params.prose)
  // A model asked for "one sentence" returns a clause with a period stuck on the
  // end — "Bryn's body slumped against the crates." for prose that reads "his
  // eyes locked on Bryn's body slumped against the crates". Dropping a trailing
  // sentence mark before looking is NORMALISATION, not judgement: the span still
  // has to appear in the narrator's own words, character for character.
  const appearsInNarration = (span: string) =>
    narration.includes(span) || narration.includes(span.replace(/[.!?;,]+$/, ''))
  for (const sentence of params.evidence.split(/(?<=[.!?;])\s+/)) {
    const span = cleanSpan(sentence)
    // …and it is NARRATION, not a line somebody spoke.
    if (!span || !appearsInNarration(span)) continue
    if (
      surfaces.some(
        (surface) => excerptNamesPerson(surface, span) && excerptShowsSubjectPredicate(surface, span),
      )
    )
      return span
  }
  return findPronounCitation({ surfaces, evidence: params.evidence, text: narration, cast: params.cast })
}

/**
 * Third-person personal pronouns of the reply languages (en, pt, es): a closed
 * grammatical class, like CLAUSE_SKIP, not vocabulary. `it` is left out on
 * purpose — it is what buried a man for a mooring post ("The mud took it last
 * full moon."). Portuguese and Spanish object clitics (o, a, lo, la, le) are
 * left out because they are spelled like articles.
 */
const PERSON_PRONOUN = /(?<!\p{L})(?:he|him|his|she|her|hers|ele|ela|dele|dela|él|ella)(?!\p{L})/iu

/**
 * A sentence that says "he" instead of the name (a death from narration, the
 * player's own lines, a revival). Narration names a person
 * once and then pronounces them, so the sentence that kills them rarely carries
 * the name:
 *
 *   "Harlan takes the arrow meant for you. It catches him under the collarbone
 *    and he folds against the cart wheel, breath rattling once, twice, then not
 *    at all."
 *
 * Requiring the name refused 7 of 8 English deaths on the hand-labelled set
 * (2026-11-29), and prod had recorded 5 deaths ever. Such a sentence counts for
 * this person only when it is verbatim narration, names nobody in the cast,
 * carries a personal pronoun, and the NEAREST EARLIER narration sentence that
 * names anyone in the cast (the protagonist included) names this person and no
 * one else. That is the pronoun's antecedent by position — punctuation and the
 * roster, never a list of words for dying.
 */
function findPronounCitation(params: {
  surfaces: string[]
  evidence: string
  /** Where the sentence must be found word for word: the narration, or the player's own lines. */
  text: string
  cast?: string[]
}): string | null {
  const cast = (params.cast || []).filter(Boolean)
  const mine = new Set(params.surfaces.map((s) => normalizeEntityName(s)))
  const others = cast.filter((name) => !mine.has(normalizeEntityName(name)))
  const namesAnyone = (text: string) => cast.some((name) => excerptNamesPerson(name, text))
  for (const sentence of params.evidence.split(/(?<=[.!?;])\s+/)) {
    let span = cleanSpan(sentence)
    let at = span ? params.text.indexOf(span) : -1
    if (at < 0) {
      span = span.replace(/[.!?;,]+$/, '')
      at = span ? params.text.indexOf(span) : -1
    }
    if (at < 0 || !PERSON_PRONOUN.test(span)) continue
    if (params.surfaces.some((s) => excerptNamesPerson(s, span)) || namesAnyone(span)) continue
    // Walk back from the sentence, nearest first; the first one naming anyone decides.
    const before = params.text.slice(0, at).split(/(?<=[.!?…])\s+|\n+/).reverse()
    for (const earlier of before) {
      if (!params.surfaces.some((s) => excerptNamesPerson(s, earlier)) && !namesAnyone(earlier)) continue
      if (params.surfaces.some((s) => excerptNamesPerson(s, earlier)) && !others.some((o) => excerptNamesPerson(o, earlier)))
        return span
      break
    }
  }
  return null
}

/**
 * The lenient citation: the words are really there, and they really name this
 * person. No subject-predicate test.
 *
 * Used where the strict one would be answering the wrong question — for the
 * PLAYER'S OWN NARRATION, where there is no witness to cross-examine because
 * the player is the author, and for a REVIVAL, where the mistake only restores
 * someone to the story instead of removing them.
 */
export function findAuthoredCitation(params: {
  name: string
  aliases?: string[]
  evidence: string
  text: string
  /** Every name in the save, the protagonist included; finds who a pronoun means. */
  cast?: string[]
}): string | null {
  const surfaces = [params.name, ...(params.aliases || [])].filter(Boolean)
  const haystack = String(params.text || '')
  for (const sentence of String(params.evidence || '').split(/(?<=[.!?;])\s+/)) {
    const span = cleanSpan(sentence)
    if (!span) continue
    if (!haystack.includes(span) && !haystack.includes(span.replace(/[.!?;,]+$/, ''))) continue
    if (surfaces.some((surface) => excerptNamesPerson(surface, span))) return span
  }
  // The player and a revival say "he" too ("*I catch her before she falls; she
  // is breathing*"): the same antecedent rule as a death from narration.
  return findPronounCitation({ surfaces, evidence: String(params.evidence || ''), text: haystack, cast: params.cast })
}

/** Boolean form, for audits and callers that only need the verdict. */
export function verifyDeathCitation(params: {
  name: string
  aliases?: string[]
  evidence: string
  prose: string
}): boolean {
  return findDeathCitation(params) !== null
}

/**
 * The rules every cast question is asked under. Wording "C2", tested
 * 2026-11-29 on 93 turns in en/pt/es (real test-save turns plus hand-labelled
 * deaths, returns and traps, eight of them written before any tuning):
 * 21/21 deaths, 0 false, 4/4 returns, identical in two runs. The earlier
 * wordings missed a body plus a character's "he's dead" and let set-up lies
 * and faked deaths through. Test material: .agents/reports/deaths-decision-2026-11-29/.
 */
const DEATH_RULES =
  `Count only what the narration or the player's own narration establishes as fact in this turn. ` +
  `A threat, a wish, a hypothetical, a metaphor ("dead to me", "dead tired"), a story told by a character, ` +
  `a faked death, a near-death they survive, a mention of a death that happened before this turn, ` +
  `or a character's claim the narration does not confirm is no change. ` +
  `Decide as a careful reader would by the end of this turn, using the earlier turns as background. ` +
  `A character saying someone is dead counts when the narration backs it (a body, no breath or pulse, ` +
  `eyes closed for them, a covered face, a shroud, a burial) and nothing in this turn or the earlier ones ` +
  `shows it is a lie, a bluff, a trick, a plan, a play or a dream. When the earlier turns set up a faked death, ` +
  `a lie or a plan, the "death" is no change. A ghost or a memory of someone is no change. ` +
  `If this turn treats a person as already dead (a burial, a funeral, a mass for them) and the earlier turns ` +
  `show how they died, that counts as died.`

/** A pick at or above this is a change. The test's closest true calls sat at
 *  0.61 (a death) and 0.28 (a stage death), so 0.5 has room on both sides. */
const DECIDE_AT = 0.5
/** How many earlier turns the check reads. Two was what was tested. */
const EARLIER_TURNS = 2
/** The decisions endpoint takes at most 255 options per question. */
const MAX_EVIDENCE_SENTENCES = 120

/**
 * The person as the question names them: "Aldric (also called father; blacksmith)".
 * The story may call them only by a kinship word or their role, and the model
 * can only connect "your father" to Aldric if the question says who he is.
 */
function whoIs(card: { name: string; aliases: string[]; role: string }): string {
  const key = normalizeEntityName(card.name)
  const others = [...new Set(card.aliases.map((a) => a.trim()).filter((a) => a && normalizeEntityName(a) !== key))].slice(0, 3)
  const parts = [
    ...(others.length ? [`also called ${others.join(', ')}`] : []),
    ...(card.role ? [card.role.slice(0, 80)] : []),
  ]
  return parts.length ? `${card.name} (${parts.join('; ')})` : card.name
}

/** Sentences of one text, on punctuation and line breaks only. The italics
 *  asterisks go first: "…he is still.* *Wren kneels…" has no space after the
 *  full stop until they do. */
function sentencesOf(text: string): string[] {
  return String(text || '')
    .replace(/\*/g, ' ')
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((sentence) => cleanSpan(sentence))
    .filter((sentence) => sentence.length >= 2)
}

/**
 * Who lived and who died on this turn — in BOTH directions, from BOTH authors.
 *
 * A DECISION MODEL answers one pick-one question per cast member: the living
 * get "died / no change", the dead get "came back / no change" (ONLY THE DEAD
 * CAN COME BACK is built into the options, not checked afterwards). It sees
 * this turn and the two before it, so a "he" named last turn, a lie set up
 * last turn, or a funeral for someone the check missed can all be judged.
 *
 * It replaced a gpt-4o-mini extractor (owner, 2026-11-29) that wrote its own
 * evidence sentence and had to be cross-examined by the citation stack; that
 * stack refused most real deaths because narration says "him" (2 of 13 on the
 * test set). A decision model cannot write anything — it only picks among
 * options the code wrote — so the checks that are left are structural:
 *
 * 1. ONLY THE NAMED ARE ASKED: someone named in this turn or the two it reads.
 *    A turn that names nobody makes no call.
 * 2. THE EVIDENCE IS A REAL SENTENCE, chosen by a second pick-one question
 *    from this turn's own sentences, asked only on the rare turn that changed
 *    someone. A sentence from the player's lines makes the source "player".
 * 3. A DEATH IS NOT A TOMBSTONE. "The body in the coat wasn't his." The story
 *    is allowed to take a death back.
 */
export async function extractLifecycleChanges(params: {
  prose: string
  /** What the player authored inside *asterisks* this turn. */
  playerNarration?: string[]
  /** The player's whole line this turn; falls back to `playerNarration`. */
  playerTurn?: string
  /** The turns before this one, oldest first. Only the last two are read. */
  earlierTurns?: Array<{ player: string; prose: string }>
  /** `role` is the card's role ("lighthouse keeper"), used to tell who an
   *  unnamed "the keeper" is; kinship labels ("father") arrive as aliases. */
  candidates: Array<{ canonical_name: string; aliases?: string[]; role?: string; is_protagonist?: boolean }>
  /** Who is currently marked dead. Only these people can be brought back. */
  deceasedNames?: string[]
  sequence: number
  onRaw?: (raw: string) => void
  /** Where this call's own wait went. Reported only when the extractor actually
   *  called, from a `finally` — a failed call is still a wait. */
  onStage?: (stage: 'deaths', ms: number) => void
  /** Fired when the backup request went out (the first was slow or failed). */
  onHedge?: () => void
  /** Overrides `DEATHS_HEDGE_MS`; for audits. */
  hedgeMs?: number
}): Promise<CharacterLifecycleDeltaDoc[]> {
  const prose = String(params.prose || '').trim()
  const authored = (params.playerNarration || []).map((f) => String(f || '').trim()).filter(Boolean)
  const playerText = authored.join('\n')
  const playerTurn = String(params.playerTurn || '').trim() || playerText
  const candidates = params.candidates
    .filter((card) => !card.is_protagonist && card.canonical_name)
    .map((card) => ({ name: card.canonical_name, aliases: card.aliases || [], role: String(card.role || '').trim() }))
  // An abstention with no trace is how this extractor hid for months. Say why.
  if ((!prose && !playerTurn) || !candidates.length) {
    log.info('lifecycle.skipped', {
      sequence: params.sequence,
      reason: !candidates.length ? 'no_candidates' : 'no_text',
      candidates: params.candidates.length,
    })
    return []
  }
  const earlier = (params.earlierTurns || [])
    .slice(-EARLIER_TURNS)
    .map((turn) => ({ player_turn: String(turn.player || ''), narration: String(turn.prose || '') }))
    .filter((turn) => turn.player_turn || turn.narration)
  const state: Record<string, unknown> = {
    player_turn: playerTurn,
    narration: prose,
    ...(earlier.length ? { earlier_turns: earlier } : {}),
  }
  // ONLY THE NAMED ARE ASKED. A person never named in this turn or the two it
  // reads cannot be shown dying in it, so they are not asked about, and a turn
  // that names nobody makes no call at all. The earlier turns count: "He
  // drops, the rope snaps taut" names nobody, and the man was named last turn.
  const readText = [playerTurn, prose, ...earlier.flatMap((t) => [t.player_turn, t.narration])].join('\n')
  // A ROLE COUNTS AS A MENTION only as its whole phrase: "the lighthouse keeper"
  // for Bram the lighthouse keeper. Asking one more person is safe — the model
  // still judges — but a stray word out of a long role would ask on every turn.
  const named = candidates.filter((card) =>
    [card.name, ...card.aliases].some((surface) => excerptNamesPerson(surface, readText)) ||
    (card.role !== '' && excerptHasPhrase(card.role, readText)))
  if (!named.length) {
    log.info('lifecycle.skipped', { sequence: params.sequence, reason: 'no_one_named', candidates: candidates.length })
    return []
  }
  const deceased = new Set((params.deceasedNames || []).map((n) => normalizeEntityName(n)).filter(Boolean))
  const hedgeMs = params.hedgeMs ?? env.DEATHS_HEDGE_MS
  const ask = (questions: Record<string, DecisionChoiceQuestion>) =>
    hedgedCall(
      (signal, attempt) =>
        callDecision({
          model: attempt === 0 ? AI_MODELS.deathsDecision : AI_MODELS.deathsDecisionBackup,
          role: attempt === 0 ? 'primary' : 'hedge',
          purpose: 'character_deaths',
          state,
          questions,
          signal,
        }),
      { hedgeMs, onHedge: params.onHedge },
    )

  const startedAt = Date.now()
  try {
    // The keys are minted here; the model only ever picks among them.
    const questions: Record<string, DecisionChoiceQuestion> = {}
    named.forEach((card, i) => {
      const dead = deceased.has(normalizeEntityName(card.name))
      questions[`p${i}`] = {
        type: 'choice',
        instructions: `What became of ${whoIs(card)} in THIS turn of the story? ${DEATH_RULES}`,
        criteria: dead
          ? { returned: `${card.name}, who was thought dead, is established in this turn as alive.`, none: `Nothing changes about whether ${card.name} is alive.` }
          : { died: `${card.name} dies in this turn, or this turn makes plain a death the earlier turns showed.`, none: `Nothing changes about whether ${card.name} is alive.` },
      }
    })
    const answers = await ask(questions)
    params.onRaw?.(JSON.stringify(answers))

    const changed: Array<{ name: string; state: 'deceased' | 'alive'; p: number }> = []
    named.forEach((card, i) => {
      const answer = answers[`p${i}`]
      const [option, lifeState] = deceased.has(normalizeEntityName(card.name))
        ? (['returned', 'alive'] as const)
        : (['died', 'deceased'] as const)
      const p = answer?.probabilities[option] ?? 0
      if (p < DECIDE_AT) return
      changed.push({ name: card.name, state: lifeState, p })
    })
    if (!changed.length) return []

    // Which sentence shows it — a pick among this turn's own sentences.
    const playerSentences = sentencesOf(playerTurn)
    const options = [...playerSentences, ...sentencesOf(prose)].slice(0, MAX_EVIDENCE_SENTENCES)
    let evidence: Record<string, { choice: string }> = {}
    if (options.length >= 2) {
      const criteria = Object.fromEntries(options.map((sentence, i) => [`s${i}`, sentence.slice(0, 300)]))
      const evidenceQuestions: Record<string, DecisionChoiceQuestion> = {}
      changed.forEach((change, i) => {
        evidenceQuestions[`e${i}`] = {
          type: 'choice',
          instructions: `Which sentence of this turn best shows that ${change.name} ${change.state === 'deceased' ? 'died' : 'is alive after all'}?`,
          criteria,
        }
      })
      // A failed evidence pick still records the change; the sentence is a label, not the verdict.
      evidence = await ask(evidenceQuestions).catch(() => ({}))
    }

    return changed.map((change, i) => {
      const pick = options.length === 1 ? 's0' : evidence[`e${i}`]?.choice
      const index = pick ? Number(pick.slice(1)) : -1
      const cited = index >= 0 ? options[index] || '' : ''
      const source: 'player' | 'narration' = index >= 0 && index < playerSentences.length ? 'player' : 'narration'
      log.info('lifecycle.recorded', { sequence: params.sequence, name: change.name, state: change.state, source, p: change.p, evidence: cited.slice(0, 120) })
      return {
        name: change.name,
        name_normalized: normalizeEntityName(change.name),
        state: change.state,
        evidence: cited,
        sequence: params.sequence,
        source,
      }
    })
  } catch (error) {
    // Both requests failed: nobody is recorded this turn. Say so.
    log.warn('lifecycle.failed', { sequence: params.sequence, error: error instanceof Error ? error.message.slice(0, 120) : 'unknown' })
    return []
  } finally {
    params.onStage?.('deaths', Date.now() - startedAt)
  }
}

/** Deprecated name kept for callers that only ever wanted deaths. */
export const extractCharacterDeaths = extractLifecycleChanges
