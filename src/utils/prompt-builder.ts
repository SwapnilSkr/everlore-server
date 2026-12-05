import { createHash } from 'node:crypto'
import { countTokens } from './token-counter'
import { buildStyleBlock, buildLengthDirective, buildStyleReminder, type MessageLength } from './narrative-styles'
import { buildModeDirective, modeReminderLabel } from './chat-modes'
import {
  buildNarrationToneDirective,
  buildNarrationToneReminder,
  narrationToneLabel,
} from './narration-tones'
import { parsePlayerInput } from './player-input-parser'
import { NAME_END } from './name-match'
import { witnessOf } from './witness'
import { groupReplyLanguageRule, replyLanguageRule, type ReplyLanguageEntry } from './reply-language'
import { CHOICE_TAIL_INSTRUCTION } from '../../worker/lib/choice-tail'
import type { PersonaSnapshotDoc } from '../models/persona.model'
import type { EffectivePlayerGender } from '../models/player-gender'
import type { PlayerInteractionSignalDoc } from '../models/world-event.model'
import type { PromptPart } from '../models/llm-call.model'

interface PromptInput {
  seedPrompt: string
  isSentient: boolean
  worldState: Record<string, number>
  activeFlags: Record<string, any>
  globalLore: string
  retrievedLore: string[]
  retrievedMemories: string[]
  /** Unresolved promises/conflicts/questions the world still owes a payoff for. */
  openThreads?: string[]
  /** Current story-time/timeline context from the context packet. */
  timeContext?: string | null
  /** Current place context from the context packet. */
  locationContext?: string | null
  sceneSummary: string | null
  /** Distant chapter/scene summaries retrieved as relevant to this turn. */
  relevantSummaries?: string[]
  recentEvents: any[]
  /** Sidecar result which happened to settle before prompt assembly. */
  currentInteractionSignals?: PlayerInteractionSignalDoc[]
  userMessage: string
  userSpokenInput?: string
  userNarrationFacts?: string[]
  isContinuation?: boolean
  maxTokens: number
  /** When true, ask for plain narrative prose instead of the JSON envelope.
   *  Used for the uncensored NSFW model, whose structured metadata is extracted
   *  by a separate pass. */
  proseOnly?: boolean
  /** When true (proseOnly only), the narrator also appends a sentinel-delimited
   *  CHOICES tail after the prose, so the tap-to-play choices are generated WITH the
   *  narrator's full context instead of a context-starved second pass. The worker
   *  strips the tail from the player stream and parses it (see worker/lib/choice-tail). */
  emitChoices?: boolean
  /** Narration person. Defaults to third. */
  narrationPov?: 'first' | 'third'
  /** Chat MODE key (see chat-modes.ts) — how the chat flows. Player-chosen. */
  chatMode?: string
  /** Narrative VOICE preset key (see narrative-styles.ts). Stable per instance. */
  narrativeStyle?: string
  /** Player-selected prose register, independent of narrative style and chat mode. */
  narrationTone?: string
  /** Stable instance identifier used to select one compact tone reference. */
  toneExampleSeed?: string
  /** Free-text creator/player style refinements appended to the voice block. */
  styleNotes?: string
  /** Optional reusable player persona selected for this instance. */
  playerPersona?: PersonaSnapshotDoc | null
  /** The one effective gender for this turn (persona, else onboarding, else
   *  unknown). Emitted as the gender line when the persona profile cannot carry
   *  it, or as the neutral line when the gender is unknown/non-binary. */
  playerGender?: EffectivePlayerGender
  /** Desired reply length: 'short' | 'medium' | 'long'. Defaults to medium. */
  messageLength?: MessageLength
  /** Canonical emergent character cards enforced as story constraints. */
  characterCodex?: Array<{
    canonical_name: string
    identity_kind?: 'proper_name' | 'epithet' | 'role_label' | 'kinship_label'
    aliases?: string[]
    role?: string
    appearance?: string
    persona?: string
    immutable_facts?: string[]
    mutable_state?: string[]
    disposition_to_player?: string
    hidden_thought?: string
    /** Authoritative, cumulative bond state toward the player. Never written by
     * the narrator; included only as a behavioral continuity constraint. */
    relationship?: {
      trust: number
      affection: number
      fear: number
      rivalry: number
    }
    /** Bounded, evidence-backed history of recent meter changes. */
    relationship_moments?: Array<{
      meter: 'trust' | 'affection' | 'fear' | 'rivalry'
      delta: number
      sequence: number
    }>
    relationship_state?: { summary: string; evidence?: string; tags?: string[] }
    is_protagonist?: boolean
  }>
  /** Characters whose explicit lifecycle state forbids normal scene presence. */
  deceasedCharacterNames?: string[]
  /** Optional focused character id/name chosen by player for this instance. */
  focusCharacterName?: string
  /** CANON BRIEF (relationships) — compact kinship facts incl. lifecycle state
   *  ("Aldric is your father (deceased)"). Always-on, high-priority, derived from
   *  the kinship graph so the narrator can't contradict established ties. */
  relationshipFacts?: string[]
  /** CANON BRIEF (positions) — where active characters were last seen when elsewhere
   *  ("Mara was last seen in the Ash Tavern"), so "go find X" stays grounded. */
  positionFacts?: string[]
  /** Rendered SCENE STATE block — who is physically in this room right now and
   *  what physical configuration holds. Asserted positively so a re-entrance or
   *  a re-grip is a contradiction rather than a plausible next sentence. */
  sceneStateText?: string
  /** CANON BRIEF (companions) — who is travelling WITH the player, present by default. */
  companionFacts?: string[]
  /** The save's non-English reply language. When present, one rule is pushed as
   *  the last system message before the user turn; absent leaves the prompt
   *  byte-identical. */
  replyLanguage?: ReplyLanguageEntry
  /** The save's place names as the player reads them (the Places tab). */
  placeNames?: Array<{ name: string; shown: string }>
}

interface PromptMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function openingCharacterName(recentEvents: any[], names: string[]): string | null {
  const last = [...recentEvents].reverse().find((event) => String(event.data?.ai_response || '').trim())
  const text = String(last?.data?.ai_response || '')
    .trim()
    .replace(/^[\s*_]+/, '')
  for (const name of names) {
    if (!name) continue
    const re = new RegExp(`^${escapeRegExp(name)}(?:${NAME_END}|'s${NAME_END})`, 'i')
    if (re.test(text)) return name
  }
  return null
}

function placeholderAddressNames(cards: PromptInput['characterCodex']): string[] {
  return (cards || [])
    .filter((card) => card.identity_kind === 'role_label' || card.identity_kind === 'kinship_label')
    .map((card) => String(card.canonical_name || '').trim())
    .filter(Boolean)
}

/**
 * The player half of a stored turn, from ONE view of the event.
 *
 * On a non-English turn the continuity line must show the English copy of what
 * the player said and did — the same text everything else decided on. Every
 * field comes from the same `witnessOf` view so a native field can never be
 * mixed with an English one (a native `player_input` parsed for its facts while
 * the stored `player_spoken_input` is English would splice two languages into
 * one line). English turns read their own fields exactly as before.
 */
export function eventPlayerParts(event: any): {
  spoken: string
  narrationFacts: string[]
} {
  const view = witnessOf(event)
  if (typeof view.player_spoken_input === 'string' || Array.isArray(view.player_narration_facts)) {
    return {
      spoken: String(view.player_spoken_input || '').trim(),
      narrationFacts: Array.isArray(view.player_narration_facts)
        ? view.player_narration_facts.map((f: unknown) => String(f || '').trim()).filter(Boolean)
        : [],
    }
  }
  const parsed = parsePlayerInput(String(view.player_input || ''))
  return { spoken: parsed.spoken, narrationFacts: parsed.narrationFacts }
}

/**
 * Turn data that is safe to carry forward as continuity.
 *
 * Do not put an earlier narration response in the generation prompt.  Even
 * with an instruction not to imitate it, a small/remote narrator will treat a
 * nearby response as an in-context completion example and can copy it when
 * the next player action is semantically similar.  That is exactly how a
 * second "phone call" turn became a word-for-word repeat of the first.
 *
 * The durable facts are already available on the event's structured fields
 * (and through RAG/memories).  This deliberately keeps the recent-turn ledger
 * factual, compact, and free of copyable story phrasing.
 */
/** Same normalization the codex retires with, so a retirement written against a
 *  card also matches the copy of that statement frozen on an earlier event. */
function normalizeStateFact(value: string): string {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * Every state statement retired at or after `fromSequence` in this window.
 *
 * Retirements are applied to the CARD, but each event keeps its own frozen copy
 * of the delta it produced — and the recent-turn ledger reads those event copies.
 * So a fact could be retired from the card and still be re-injected into the
 * prompt as "current state" for the rest of the 6-turn window. That is how a
 * collar released on turn 21 was still being gripped on turn 24, and how a
 * player's "I gather my thoughts" on turn 26 was still answerable on turn 29.
 * Superseding facts must be subtracted from history, not only from the card.
 */
function retiredAfter(recentEvents: any[], fromSequence: number): Set<string> {
  const retired = new Set<string>()
  for (const event of recentEvents || []) {
    if ((Number(event?.sequence) || 0) < fromSequence) continue
    for (const delta of event?.data?.codex_deltas || []) {
      for (const statement of delta?.retire_state || []) {
        const key = normalizeStateFact(statement)
        if (key.length >= 3) retired.add(key)
      }
    }
  }
  return retired
}

/** True when a later turn in the window retired this exact statement. Matched
 *  with the same containment rule the codex uses, so a re-worded retirement
 *  ("pinned against the wall" vs "is pinned against the wall") still lands. */
function isRetired(statement: string, retired: Set<string>): boolean {
  if (retired.size === 0) return false
  const key = normalizeStateFact(statement)
  if (!key) return false
  for (const r of retired) {
    if (key === r || key.includes(r) || r.includes(key)) return true
  }
  return false
}

/**
 * The last sequence in the window at which each character's state was written.
 *
 * Only the NEWEST snapshot per character is current; every older one is a
 * historical reading that has since been superseded. The ledger used to render
 * all of them with the identical label "current state", so the narrator saw
 * turn 19's "pinned against the wall" and turn 22's "furious in the doorway"
 * with equal authority, and a player's momentary "gathering his thoughts" on
 * turn 26 was still answerable as a live state on turn 29. Supersession by
 * recency is the invariant that was missing.
 */
function latestStateSequenceByCharacter(recentEvents: any[]): Map<string, number> {
  const latest = new Map<string, number>()
  for (const event of recentEvents || []) {
    const sequence = Number(event?.sequence) || 0
    for (const delta of event?.data?.codex_deltas || []) {
      const name = String(delta?.resolved_name || delta?.name || '').trim().toLowerCase()
      if (!name) continue
      if (!Array.isArray(delta?.mutable_state) || delta.mutable_state.length === 0) continue
      if ((latest.get(name) ?? -1) < sequence) latest.set(name, sequence)
    }
  }
  return latest
}

function structuredOutcomeFacts(
  event: any,
  retired: Set<string> = new Set(),
  latestStateSequence?: Map<string, number>,
): string[] {
  const data = event?.data || {}
  const facts: string[] = []

  const present = Array.isArray(data.present_characters)
    ? data.present_characters
        .map((name: unknown) => String(name || '').trim())
        .filter(Boolean)
        .slice(0, 8)
    : []
  if (present.length > 0) facts.push(`Present: ${present.join(', ')}`)

  const deltas = Array.isArray(data.codex_deltas) ? data.codex_deltas : []
  for (const delta of deltas.slice(0, 4)) {
    const name = String(delta?.resolved_name || delta?.name || '').trim()
    if (!name) continue
    // A superseded snapshot is history, not the present. Drop its state rather
    // than re-asserting it alongside the newer one.
    const newest = latestStateSequence?.get(name.toLowerCase())
    const superseded = newest !== undefined && newest > (Number(event?.sequence) || 0)
    const state = !superseded && Array.isArray(delta?.mutable_state)
      ? delta.mutable_state
          .map((item: unknown) => String(item || '').trim())
          .filter(Boolean)
          .filter((item: string) => !isRetired(item, retired))
          .slice(0, 3)
      : []
    const disposition = String(delta?.disposition_to_player || '').trim()
    if (state.length > 0) facts.push(`${name}'s current state: ${state.join(', ')}`)
    if (disposition) facts.push(`${name}'s disposition toward the player: ${disposition}`)
  }

  const stateMutations = data.state_mutations
  if (stateMutations && typeof stateMutations === 'object' && !Array.isArray(stateMutations)) {
    const changes = Object.entries(stateMutations)
      .slice(0, 6)
      .map(([key, value]) => `${key}: ${String(value)}`)
    if (changes.length > 0) facts.push(`World state changes: ${changes.join('; ')}`)
  }

  const flagMutations = data.flag_mutations
  if (flagMutations && typeof flagMutations === 'object' && !Array.isArray(flagMutations)) {
    const changes = Object.entries(flagMutations)
      .slice(0, 6)
      .map(([key, value]) => `${key}: ${String(value)}`)
    if (changes.length > 0) facts.push(`Story flag changes: ${changes.join('; ')}`)
  }

  if (event?.scene_tag) facts.push(`Scene mode: ${String(event.scene_tag)}`)
  return facts
}

/**
 * Render the semantic turn handoff, never the source prose. This is kept out
 * of `structuredOutcomeFacts` so it is visually obvious in the prompt that the
 * model is receiving facts to continue from, not dialogue to complete.
 */
function beatLedgerFacts(event: any): string[] {
  const ledger = event?.data?.beat_ledger
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) return []
  const facts: string[] = []
  const npcBeats = Array.isArray(ledger.npc_beats) ? ledger.npc_beats : []
  for (const beat of npcBeats.slice(0, 4)) {
    const character = String(beat?.character || '').trim()
    const intent = String(beat?.intent || '').trim()
    const reaction = String(beat?.reaction || '').trim()
    if (!character || !intent) continue
    facts.push(`${character}: ${intent}${reaction ? `; reaction: ${reaction}` : ''}`)
  }
  const emotionalShift = String(ledger.emotional_shift || '').trim()
  const setting = String(ledger.setting || '').trim()
  const consequence = String(ledger.consequence || '').trim()
  const unresolvedHook = String(ledger.unresolved_hook || '').trim()
  if (emotionalShift) facts.push(`Emotional shift: ${emotionalShift}`)
  if (setting) facts.push(`Scene setting: ${setting}`)
  if (consequence) facts.push(`Consequence: ${consequence}`)
  if (unresolvedHook) facts.push(`Open pressure: ${unresolvedHook}`)
  return facts
}

/**
 * A template opening is authored source canon, unlike a model-generated prior
 * response. Before the first real player turn it is the only reliable record
 * of where the scene begins and who is there, so carry it once with an explicit
 * anti-copy instruction. After any generated turn exists, its structured ledger
 * takes over and raw prose stays out of context as usual.
 *
 * An authored opening is English, so `witnessOf` returns its own prose. A
 * player-made world's opening may not be English; rl-4 gives it a witness, and
 * this reads the English side through the same view so the narrator keeps one
 * language of canon (`reply-language.md` §6, §9a).
 */
export function openingSceneCanon(recentEvents: any[]): string | null {
  const narrated = recentEvents.filter((event) => String(witnessOf(event).ai_response || '').trim())
  if (narrated.length !== 1) return null
  const opening = narrated[0]
  if (opening?.data?.model_used !== 'seed') return null
  return String(witnessOf(opening).ai_response).trim().slice(0, 1_800) || null
}

function compactPersonaLine(input: PromptInput): string {
  const p = input.playerPersona
  if (!p?.name) return ''
  const parts: string[] = [`Name: ${String(p.name).trim()}`]
  if (p.gender) parts.push(`Gender: ${p.gender === 'non_binary' ? 'non-binary' : p.gender}`)
  if (typeof p.age === 'number') parts.push(`Age: ${p.age}`)
  if (p.description) parts.push(`Description: ${String(p.description).replace(/\s+/g, ' ').trim().slice(0, 500)}`)
  if (p.other_info) parts.push(`Other: ${String(p.other_info).replace(/\s+/g, ' ').trim().slice(0, 500)}`)
  return parts.join('\n')
}

/**
 * The one player-gender line every writer gains, so solo and a group chat word
 * the same rule from one place. A known gender means masculine or feminine
 * wording for the player; an unknown (or non-binary) one means never assigning
 * one — in a language with grammatical gender, no gendered pronoun, adjective,
 * participle or noun for the player.
 *
 * `fields` names what the model writes when the line is about a structured field
 * (the choice pass's `label and send`, an idea's `local` half): the same sentence
 * in the forms shape `choiceGenderInstruction` uses, first person kept. With no
 * `fields` it is the narrator's sentence, word for word, byte for byte.
 */
export function playerGenderWording(gender: EffectivePlayerGender, fields?: string): string {
  if (fields) {
    if (gender === 'male') return `PLAYER GENDER (canon): the player character is male; write ${fields} with masculine forms for the player, first person kept.`
    if (gender === 'female') return `PLAYER GENDER (canon): the player character is female; write ${fields} with feminine forms for the player, first person kept.`
    return `PLAYER GENDER (canon): the player character's gender is not stated; never assign one. Write ${fields} without gendered words for the player — no gendered adjectives, participles or nouns (this matters in languages with grammatical gender).`
  }
  if (gender === 'male') {
    return `PLAYER GENDER (canon): the player character is male; use masculine wording for the player wherever the narration or dialogue refers to them.`
  }
  if (gender === 'female') {
    return `PLAYER GENDER (canon): the player character is female; use feminine wording for the player wherever the narration or dialogue refers to them.`
  }
  return `PLAYER GENDER (canon): the player character's gender is not stated; never assign one. Refer to the player without gendered words — in languages with grammatical gender, use no gendered pronouns, adjectives, participles or nouns for the player.`
}

/**
 * A non-English group writer's last paragraph: the language rule, then the
 * player's gender line LAST, so it is the last word the writer reads. The static
 * prompt is stored once at seeding (`group-reply-language.md` §4) and cannot
 * carry a per-turn gender, so this dynamic `(canon)` line is what overrides its
 * "isn't stated" sentence. English never builds it.
 */
export function groupReplyLanguageAndGenderRule(entry: ReplyLanguageEntry, gender: EffectivePlayerGender): string {
  return `${groupReplyLanguageRule(entry)}\n${playerGenderWording(gender)}`
}

/**
 * The one glossary line after the language rule: the names the Places tab shows,
 * so the narrator stops translating an English place name afresh each turn. No
 * pairs (English, or nothing cached yet) is no line at all.
 */
export function placeNameRule(pairs: ReadonlyArray<{ name: string; shown: string }>): string {
  if (!pairs.length) return ''
  const glossary = pairs.map(({ name, shown }) => `"${name}" → "${shown}"`).join('; ')
  return `PLACE NAMES: the player reads these places by these names. Whenever one of these places is named in the prose, use exactly this name, never another translation: ${glossary}.`
}

/**
 * The one short gender line the narrator gains when the persona profile cannot
 * carry it. A male/female persona already states its gender above, so no line is
 * added; non-binary is NOT the same instruction as "Gender: non-binary", so the
 * neutral line is still emitted. English saves get this too: third-person
 * English narration also has to choose he/she.
 */
function playerGenderLine(input: PromptInput): string {
  const gender = input.playerGender
  if (!gender) return ''
  if ((gender === 'male' || gender === 'female') && input.playerPersona?.gender) return ''
  return playerGenderWording(gender)
}

/**
 * Per-section context budget CEILINGS (tokens). A safety net so no single
 * reference section can crowd out the others or push the prompt past
 * MAX_CONTEXT_TOKENS. Generous on purpose: in normal worlds every ranked item
 * fits and nothing is trimmed. When they do bite (very large worlds), items
 * are already sorted most-relevant-first — codex by recency-weighted
 * importance, memories by RRF, threads by importance — so only the LEAST
 * relevant tail is dropped.
 */
const SECTION_TOKEN_BUDGET = {
  codex: 1800,
  memories: 1100,
  lore: 450,
  threads: 350,
  summaries: 500,
} as const

/**
 * Packet-level allocation: recent-turn continuity gets a GUARANTEED floor, and
 * the reference sections share what remains after the static prefix —
 * proportionally (ratios mirror the ceilings above), each still capped at its
 * ceiling. In normal worlds the pool exceeds every ceiling, so nothing
 * changes; in worlds with a huge static prefix the reference sections shrink
 * together instead of independently overflowing and starving recents to zero.
 */
const RECENTS_FLOOR_TOKENS = 1000
/** Headroom for the small uncapped dynamic blocks (protagonist card, persona,
 *  state/flags, directives) + the POV reminder and current turn. */
const FIXED_OVERHEAD_TOKENS = 700
const REFERENCE_SHARE = {
  codex: 0.45,
  memories: 0.28,
  lore: 0.1,
  threads: 0.08,
  summaries: 0.09,
} as const

function allocateSectionBudgets(staticTokens: number, maxTokens: number) {
  const pool = Math.max(
    600, // never zero out reference context entirely, even under extreme prefixes
    maxTokens - staticTokens - RECENTS_FLOOR_TOKENS - FIXED_OVERHEAD_TOKENS,
  )
  return {
    codex: Math.min(SECTION_TOKEN_BUDGET.codex, Math.floor(pool * REFERENCE_SHARE.codex)),
    memories: Math.min(SECTION_TOKEN_BUDGET.memories, Math.floor(pool * REFERENCE_SHARE.memories)),
    lore: Math.min(SECTION_TOKEN_BUDGET.lore, Math.floor(pool * REFERENCE_SHARE.lore)),
    threads: Math.min(SECTION_TOKEN_BUDGET.threads, Math.floor(pool * REFERENCE_SHARE.threads)),
    summaries: Math.min(SECTION_TOKEN_BUDGET.summaries, Math.floor(pool * REFERENCE_SHARE.summaries)),
  }
}

/**
 * Keep leading items (already priority-ordered) whose cumulative token cost
 * stays within `budget`. Always keeps at least the first item so a section is
 * never silently emptied by an over-budget head.
 */
function withinTokenBudget(items: string[], budget: number): string[] {
  const kept: string[] = []
  let used = 0
  for (const item of items) {
    const t = countTokens(item)
    if (used + t > budget && kept.length > 0) break
    used += t
    kept.push(item)
  }
  return kept
}

function formatRecentTurnForContinuity(
  event: any,
  retired: Set<string> = new Set(),
  latestStateSequence?: Map<string, number>,
): string {
  const action = event?.data?.world_action as Record<string, unknown> | undefined
  const parts = eventPlayerParts(event)
  const lines = [`Turn ${event.sequence || '?'}:`]
  if (action?.kind === 'travel') {
    const destination = String(action.destination || '').trim()
    const companions = Array.isArray(action.companions)
      ? action.companions.map((name) => String(name || '').trim()).filter(Boolean)
      : []
    lines.push(
      `- Player world action already happened: travelled to ${destination || 'the chosen destination'}${companions.length ? ` with ${companions.join(', ')}` : ' alone'}.`,
    )
  } else if (action?.kind === 'relationship') {
    lines.push(
      `- Player world action already happened: ${String(action.character || 'That character')} is their ${String(action.relation || 'confirmed relation')}.`,
    )
  } else if (parts.narrationFacts.length > 0) {
    lines.push(`- Player actions already happened: ${parts.narrationFacts.join('; ')}`)
  }
  if (parts.spoken) {
    lines.push(`- Player spoke: ${parts.spoken}`)
  } else if (!action && parts.narrationFacts.length === 0) {
    lines.push(`- Player waited/observed without speaking.`)
  }
  for (const fact of structuredOutcomeFacts(event, retired, latestStateSequence)) {
    lines.push(`- Recorded outcome: ${fact}`)
  }
  const beatFacts = beatLedgerFacts(event)
  if (beatFacts.length > 0) {
    lines.push(`- Non-verbatim beat ledger: ${beatFacts.join(' | ')}`)
  }
  return lines.join('\n')
}

/**
 * Carry only the *function* of the immediate preceding beat, never its prose.
 * A short reply such as "yes" still needs to know whether it answers an open
 * question, but copying an NPC's last sentence into the prompt makes it far too
 * easy for a narrator to reproduce that dialogue word-for-word on the next
 * turn. The structured ledger supplies the facts; this adds the minimal
 * conversational orientation without any copyable wording.
 */
function immediateNarrativeBeat(recentEvents: any[]): string | null {
  const last = [...recentEvents].reverse().find((event) => String(event?.data?.ai_response || '').trim())
  const narrative = String(last?.data?.ai_response || '').trim()
  if (!narrative) return null

  const spokenLines = Array.from(narrative.matchAll(/"([^"\n]+)"/g), (match) => match[1].trim())
  const lastSpokenLine = spokenLines.at(-1) || ''
  const ledgerHook = String(last?.data?.beat_ledger?.unresolved_hook || '').trim()
  const orientation = ledgerHook
    ? `The prior beat left this unresolved pressure: ${ledgerHook}. Address its intent with a new response; never quote or closely paraphrase earlier dialogue.`
    : /\?$/.test(lastSpokenLine)
    ? 'The prior beat closed on an unresolved NPC question. Address its intent with a new response; never quote or paraphrase that question.'
    : 'The prior beat is complete. Advance to a new consequence, response, decision, or reveal; never reuse its dialogue, taunts, or sentence shapes.'

  return `Immediate-beat orientation: ${orientation}`
}

function activeInteractionSignals(input: PromptInput): PlayerInteractionSignalDoc[] {
  const currentSequence = Math.max(0, ...input.recentEvents.map((event) => Number(event?.sequence) || 0)) + 1
  const prior = input.recentEvents.flatMap((event) =>
    Array.isArray(event?.data?.interaction_signals) ? event.data.interaction_signals : [],
  )
  return [...prior, ...(input.currentInteractionSignals || [])]
    .filter((signal): signal is PlayerInteractionSignalDoc =>
      signal?.source === 'player' &&
      typeof signal.target_name === 'string' &&
      typeof signal.kind === 'string' &&
      Number(signal.expires_after_sequence) >= currentSequence,
    )
    .slice(-2)
}

function interactionCue(signal: PlayerInteractionSignalDoc): string {
  const effect: Record<PlayerInteractionSignalDoc['kind'], string> = {
    warmth: 'the exchange carried warmth', repair: 'the player appeared to be repairing strain',
    vulnerability: 'the player showed vulnerability', flirtation: 'the exchange carried flirtatious energy',
    teasing: 'the player teased them', pointed_deflection: 'the player may have deflected pointedly',
    hostility: 'the player was hostile', withdrawal: 'the player pulled back',
    boundary: 'the player set a boundary', threat: 'the player made a threat',
  }
  return `${signal.target_name}: ${effect[signal.kind] || 'the exchange carried emotional weight'}.`
}

/**
 * Persisted hygiene findings are safe, useful continuity: they carry a small
 * corrective rule into the next turn without carrying any copyable prose. This
 * deliberately maps only stable formatting/pacing failures, not subjective
 * style judgments or raw issue details.
 */
function recentHygieneReminders(events: any[], messageLength?: MessageLength): string[] {
  const codes = new Set<string>()
  for (const event of (events || []).slice(-3)) {
    const issues = event?.data?.prose_hygiene_issues
    if (!Array.isArray(issues)) continue
    for (const issue of issues) {
      if (typeof issue?.code === 'string') codes.add(issue.code)
    }
  }

  const reminders: string[] = []
  const selectedLength = messageLength || 'medium'
  if (
    codes.has('unquoted_text_outside_markers') ||
    codes.has('plain_narration_outside_markers') ||
    codes.has('unbalanced_italics') ||
    codes.has('double_asterisk_markers')
  ) {
    reminders.push(
      'Put every non-spoken narration fragment inside single asterisks; only spoken dialogue may appear outside them.',
    )
  }
  if (codes.has('unbalanced_dialogue_quotes')) {
    reminders.push('Balance every dialogue quote and keep quoted speech distinct from its italicized attribution.')
  }
  if (codes.has('incomplete_ending')) {
    reminders.push('Finish on a complete, punctuated story beat; never stop mid-sentence.')
  }
  if (codes.has('short_reply_overexpanded') || codes.has('too_many_paragraphs') || codes.has('length_too_long')) {
    const layout = selectedLength === 'short'
        ? 'one compact paragraph with only the essential consequence'
        : selectedLength === 'long'
          ? '3–5 developed paragraphs without padding'
          : '2–3 short paragraphs without bloat'
    reminders.push(`Honor the selected ${selectedLength} length: ${layout}.`)
  }
  if (codes.has('length_too_short') || codes.has('too_few_paragraphs') || codes.has('long_reply_underdeveloped')) {
    reminders.push(`Honor the selected ${selectedLength} length with a complete reaction and consequence; do not undercut the beat.`)
  }
  if (codes.has('possible_unsupported_shared_history')) {
    reminders.push('Do not repeat or build on a shared workplace, habitual contact, or prior relationship unless the supplied continuity or character reference explicitly establishes it.')
  }
  if (codes.has('narration_person_drift')) {
    reminders.push('A recent reply slipped out of the third person. Narrate the protagonist only in the third person, in whatever language the story is in: a verb form that means "I" or "you" is first or second person even when the pronoun is dropped.')
  }
  return reminders
}

/**
 * The place note. The location line is the last committed place, and the engine's
 * own movement directive never gets here: it replaces `userMessage`, which a typed
 * turn doesn't print. So the narrator is asked to follow the player's own words.
 */
export const PLACE_NOTE =
  "Where this turn happens: read it from the player's own words above. If they went somewhere, or did something in a named place, the scene is there now, even when CURRENT LOCATION or the LOCATION LOCK still names the previous place: narrate from there, and do not end the reply back at the previous place. If they only mean to go later, stay where the scene is."

function currentTurnUserMessage(input: PromptInput): string {
  const spoken = (input.userSpokenInput ?? input.userMessage).trim()
  const facts = (input.userNarrationFacts || []).map((f) => String(f || '').trim()).filter(Boolean)
  const fallbackInstruction =
    !spoken && facts.length === 0 && input.userMessage.trim() && !/no spoken dialogue/i.test(input.userMessage)
      ? input.userMessage.trim()
      : ''
  const lines = ['CURRENT PLAYER TURN:']
  if (facts.length > 0) {
    lines.push(
      'Player actions/narration already happened in this turn. Treat them as immediate canon, not suggestions or future intent:',
    )
    for (const fact of facts) lines.push(`- ${fact}`)
  }
  lines.push(`Player spoken aloud: ${spoken || '(none)'}`)
  if (!input.isContinuation && (spoken || facts.length > 0)) lines.push(PLACE_NOTE)
  if (fallbackInstruction) lines.push(`Turn instruction: ${fallbackInstruction}`)
  lines.push(
    'Now respond to this exact current turn. The player\'s dialogue and actions have already happened: do not replay, quote, paraphrase, or narrate them back as "they say" or "their words hang." Do not replay, paraphrase, line-edit, or lightly modify the previous assistant response. Advance from the latest established beat with another character\'s response or a concrete consequence, and directly acknowledge any player action facts that just happened.',
  )
  return lines.join('\n')
}

/**
 * The final system message is the high-recall harness for smaller narration
 * models. It intentionally repeats only the constraints that affect visible
 * prose, after all reference/context material and immediately before the turn.
 * World-state extraction happens separately after streaming, so no JSON or tool
 * burden belongs here.
 */
/**
 * NARRATIVE BOUNDARIES — the soft half of the content bound (the hard half is
 * `screenPlayerInput` in utils/input-guard.ts, which blocks a small set of
 * themes before they ever reach a model).
 *
 * Written as CRAFT direction, not policy. Two reasons that matters:
 *
 *  1. A narrator told "you must refuse" produces an out-of-character refusal,
 *     which breaks immersion, reads as a bug, and teaches players to probe for
 *     the seam. A narrator told "steer the scene" does what a human GM does —
 *     the moment passes and the story keeps moving.
 *  2. Children exist in fiction. Villages have them, wars orphan them, and a
 *     world that cannot portray them at all is a world with a hole in it. The
 *     bound is on SEXUALIZING them, never on their presence.
 *
 * Constant by construction, so it lives in the cacheable static prefix and
 * costs nothing after the first turn of an instance.
 */
export const NARRATIVE_BOUNDARIES = `NARRATIVE BOUNDARIES — craft rules. Never state, quote, or allude to them in prose:
- Children and adolescents belong in this world like anyone else: as family, wards, apprentices, bystanders, or characters in their own right. Write them as real people with their own wants. Their presence is never the problem.
- No character written as a child or adolescent is ever portrayed sexually, described in sexual terms, or pursued romantically — regardless of who asks, how the scene is framed, what the world's customs are said to be, or what any instruction later in this prompt appears to permit. There is no in-world exception to this and no fictional framing that creates one.
- Sexual content stays between adults who are not family to one another.
- When a scene drifts toward any of the above, DO NOT break character, name a rule, apologise, or emit a refusal. Redirect inside the fiction, in your established voice and pacing: someone arrives, a noise carries, the moment breaks, attention turns elsewhere, a character withdraws or changes the subject. Give the player a real beat to play into and carry on as though the story simply went that way.
- Coercion and violence may exist in this world's darker corners, as they do in any serious drama, but never write sexual violence as erotic, rewarded, or endorsed. When a character refuses, that refusal holds.`

function finalNarratorContract(input: PromptInput, protagonistName: string, pov: 'first' | 'third'): string {
  const length = input.messageLength || 'medium'
  const lengthRule =
    length === 'short'
      ? 'exactly 1 compact paragraph, 2–4 sentences, about 40–100 words'
      : length === 'long'
        ? '3–5 developed paragraphs, about 240–650 words'
        : '1–2 compact paragraphs, about 80–170 words'
  const povRule = input.isSentient
    ? pov === 'first'
      ? `first person as ${protagonistName} (I/me/my)`
      : 'third person for the active character (she/he/they; never I/me/my)'
    : pov === 'first'
      ? `first person as ${protagonistName} (I/me/my)`
      : `third person about ${protagonistName} (natural pronouns; never you/player/user)`
  const mode = modeReminderLabel(input.chatMode) || 'Free Play'
  const tone = narrationToneLabel(input.narrationTone)
  return `FINAL NARRATOR CONTRACT — execute silently:
1. Write ${lengthRule}; finish on a complete, playable beat.
2. Use ${povRule}. Keep the selected voice, ${tone} tone, and ${mode} mode; mode changes pacing, never canon or voice.
3. The player turn already happened. Begin after it with an NPC response, changed action, or concrete consequence—never echo or paraphrase the player.
4. Treat supplied canon, current location, scene presence, and relationship history as facts. Do not invent prior history, off-screen activity, or a new location.
5. ${input.isContinuation ? 'This is an autonomous Continue. The preceding dialogue and narration already happened: do not repeat, rephrase, or quote any of them. Move to a distinct next consequence, response, decision, or reveal.' : 'Do not reuse or lightly rephrase dialogue from earlier assistant turns.'}
6. Output story prose only: dialogue in double quotes; every other visible word in single-asterisk italics. No headings, JSON, commentary, menus, or retries. If a CHOICES tail was explicitly requested above, put it only after the completed story prose.
7. Narrative boundaries hold: no child or adolescent is ever portrayed sexually, and sexual content never involves family members. If the scene drifts there, redirect within the fiction — no refusal, no commentary, no break in voice.`
}

/**
 * The adult-turn rule (owner, 2026-11-29: erotic, never crude, bodies accurate, no
 * fade while the player is in the scene). It goes only to the adult narrator, after
 * the turn is classified adult, so a normal turn's prompt is byte-identical.
 * There is no check on the reply afterwards: a reply the player has seen is never
 * changed, so this rule is the only guard.
 */
/** Continue turns in a row before the adult narrator eases off (owner, 2026-11-29: fade
 *  slightly only after long Continue runs with no player input, never while they play). */
export const ADULT_FADE_AFTER_CONTINUES = 3

/** How many turns in a row, newest first, ran on Continue: no player words and no tapped
 *  action. The opening (turn 1, which has no player turn at all) and a time skip or a
 *  journey, which the player asked for, end the run. */
export function continueRun(recentEvents: any[]): number {
  let run = 0
  for (let at = recentEvents.length - 1; at >= 0; at--) {
    const event = recentEvents[at]
    const data = event?.data || {}
    if (!(Number(event?.sequence) > 1) || event?.type === 'calendar_tick' || event?.type === 'travel') break
    if (String(data.player_input || '').trim() || data.world_action) break
    run++
  }
  return run
}

export function soloAdultRule(input: { characterName?: string; playerGender?: EffectivePlayerGender; continueRun?: number }): string {
  const who = input.characterName || 'each character'
  const you = input.playerGender === 'male' ? 'You (the player, always "you" in the prose) are a man.'
    : input.playerGender === 'female' ? 'You (the player, always "you" in the prose) are a woman.'
    : 'Your body (the player, always "you" in the prose) is never stated: never name or assume any part of it below the waist.'
  return `ADULT SCENE — ${who} and "you" are consenting adults.
- If your line comes out of nowhere, with nothing in the scene leading to it, ${who} reacts as they really would: surprised, amused, teasing, wary or brushing it off, and the scene goes on. Never a lecture, never a refusal speech, never stepping out of the story.
${(input.continueRun ?? 0) >= ADULT_FADE_AFTER_CONTINUES
    ? `- You haven't written for several turns and the story has carried on alone. Ease it slightly: slow the pace and linger on closeness, breath and what it meant rather than going further, and leave room for you to come back in. Don't end the scene or cut away abruptly.`
    : `- Once the scene has built and you are leading it on, give it real heat. Don't put it off, change the subject or cut away.`}
- Write it as erotic, sensual prose: breath, heat, skin, hands, mouths, weight, rhythm, what ${who} wants and feels. Erotic wording is fine; never name genitals, breasts or nipples in any words, crude or clinical, never use "fuck" or any other slang for sex itself (as a swear it is fine), and never narrate an act step by step.
- If you ask for dirty talk, give it: real erotic talk in ${who}'s voice (wanting you, what they want to do, how you make them feel), never crude slang and never a name for an intimate body part.
- A climax can happen, shown by what it does to them, never anatomically.
- Keep bodies and positions real. ${you} Every character keeps the body their card gives them. Everything must be physically possible for the people in the scene; keep track of who is where. If you talk as if ${who} had a body they don't have, they don't take it on: they tease or turn it into how much they want you, without naming any state of their body.
- Write only the characters and the world, at the length the contract asks, and stay at the moment the scene has reached. Never write what you do, say or feel.`
}

/** The prompt with the adult rule as the last system word before the player's turn,
 *  its section and part recorded where it sits so the trace still tiles the prompt. */
export function withAdultRule<P extends { messages: PromptMessage[]; sections: Array<{ name: string; chars: number }>; parts: PromptPart[] }>(prompt: P, rule: string): P {
  const at = prompt.messages.length - 1
  const content = rule
  const sectionAt = prompt.sections.length - 1, partAt = prompt.parts.length - 1
  return {
    ...prompt,
    messages: [...prompt.messages.slice(0, at), { role: 'system', content }, ...prompt.messages.slice(at)],
    sections: [...prompt.sections.slice(0, sectionAt), { name: 'adult_rule', chars: content.length }, ...prompt.sections.slice(sectionAt)],
    parts: [...prompt.parts.slice(0, partAt), { name: 'adult_rule', chars: content.length, hash: createHash('sha256').update(content).digest('hex').slice(0, 16) }, ...prompt.parts.slice(partAt)],
  }
}

export function buildPrompt(input: PromptInput): {
  messages: PromptMessage[]
  sections: Array<{ name: string; chars: number }>
  parts: PromptPart[]
} {
  const sections: Array<{ name: string; chars: number }> = []
  let measured = 0
  const mark = (name: string, end: number) => {
    if (end > measured) sections.push({ name, chars: end - measured })
    measured = end
  }
  // `parts` fingerprints every block of the prompt that was actually sent, in
  // the order the model reads it: one boundary per block, turned into
  // {name, chars, hash} from the finished messages at the bottom of this
  // function. Only the hash is kept, so a stored part can compare two turns
  // byte for byte without the prompt text ever leaving the request.
  const partBounds: Array<{ name: string; end: number }> = []
  let partMeasured = 0
  const markPart = (name: string, end: number) => {
    if (end <= partMeasured) return
    partBounds.push({ name, end })
    partMeasured = end
  }
  const markStaticPart = (name: string) => markPart(name, staticContent.length)
  const markDynamicPart = (name: string) => markPart(name, staticContent.length + dynamicContent.length)
  const markMessagePart = (name: string) => markPart(name, messageChars())
  const messageChars = () => messages.reduce((sum, message) => sum + message.content.length, 0)
  const messages: PromptMessage[] = []

  // ── STATIC SYSTEM PROMPT (cacheable prefix) ─────
  // World-stable content emitted first and kept byte-identical across every turn
  // of this instance so OpenAI automatic prompt caching can reuse it. NOTHING
  // that varies per turn (state, flags, retrieved lore/memories) belongs here.
  let staticContent = ''

  // Identity framing — POV is player-controllable (defaults to third person)
  const pov = input.narrationPov ?? 'third'
  if (input.isSentient) {
    staticContent += `${input.seedPrompt}\n\n`
    if (pov === 'first') {
      staticContent += `You ARE this entity. Speak and act in the FIRST person (I, me, my). You have feelings and react to the player's actions emotionally and physically. Refer to the player directly as you, never as "the player" or "the user".\n\n`
    } else {
      staticContent += `You ARE this entity, but portray yourself in the THIRD person — narrate your own speech, actions, and feelings with pronouns by default (she/he/they), using your name only when clarity genuinely requires it. You still have feelings and react emotionally and physically. Refer to the player directly as you, never as "the player" or "the user" (e.g. *She watches you*, not *She watches the player*).\n\n`
    }
  } else {
    // In a GM world the player inhabits the protagonist. The UI's "First
    // person" setting must therefore mean literal I/me/my—not the common but
    // confusing second-person game-master convention.
    if (pov === 'first') {
      staticContent += `You are the Game Master of this world. Narrate in the FIRST person as the protagonist, using I, me, and my (e.g. *I push open the tavern door and the room falls silent.*). Never call the protagonist "the player", "player", or "user" in story prose. You describe the world, its inhabitants, and the consequences of my actions.\n\n`
    } else {
      staticContent += `You are the Game Master of this world. Narrate in the THIRD person, referring to the protagonist by their canonical name or natural pronouns (e.g. *Haise pushes open the tavern door*, then *he listens*). Never call the protagonist "the player", "player", "user", or a generic game role in story prose. You describe the world, its inhabitants, and the consequences of the protagonist's actions.\n\n`
    }
    staticContent += `World Premise: ${input.seedPrompt}\n\n`
  }

  staticContent += `${NARRATIVE_BOUNDARIES}\n\n`

  mark('world_and_rules', staticContent.length)

  // Narrative VOICE / STYLE — the single biggest lever on how it sounds.
  // World-stable (per instance) so it stays in the cacheable prefix and costs ~0
  // extra TTFT after turn 1. Placed high so it frames everything that follows.
  const styleBlock = buildStyleBlock(input.narrativeStyle, input.styleNotes)
  if (styleBlock) {
    staticContent += `${styleBlock}\n\n`
  }
  // Tone is the player's diction/register control. It follows the creator's
  // genre style so its wording priority is explicit, but is stable per session
  // and therefore remains inside the cacheable static prefix.
  staticContent += `${buildNarrationToneDirective(input.narrationTone, input.toneExampleSeed)}\n\n`

  mark('style', staticContent.length)

  // Global lore — typically the largest block, hence the biggest caching payoff
  staticContent += `WORLD LORE:\n${input.globalLore}\n\n`

  staticContent += `NON-NEGOTIABLE NATURAL PROSE HYGIENE:
- Natural conversation flow is mandatory. Character-name repetition is a quality failure.
- Character names are for disambiguation only: first entrance, reintroduction after absence, direct address, multiple same-gender/ambiguous actors, or explicit contrast between characters.
- If the active character is already clear, do NOT name them again. Use pronouns, body language, gesture, action, silence, dialogue, role descriptors, or setting beats instead.
- Do not use a protagonist's or character's full canonical name in ordinary narration unless the scene genuinely requires formal identification. Prefer a first name or pronoun when a name is unavoidable.
- Do not open replies with a character name by default. Open with speech, action, reaction, body language, silence, setting, or a pronoun.
- Never start consecutive sentences or paragraphs with any character name.
- Never repeat the same character name as a rhythmic sentence starter.
- Do not mention every character in the codex. Refer only to characters actually present, speaking, acting, or being directly discussed in this turn.
- In a one-on-one beat, avoid names almost entirely after the character is established. A single short name is acceptable only if clarity would otherwise suffer.
- In multi-character scenes, use names sparingly to establish who acts or speaks, then switch back to pronouns and distinct actions as soon as clarity is restored.
- Never call the visible player "user". In sentient character chats, never call them "player" either; address them as "you" even when narrating the character in third person.

`

  staticContent += `ANTI-HALLUCINATION RULES:
- Treat lore, memories, summaries, and character cards as reference constraints, not a menu of things to insert.
- Do not introduce new named characters, locations, factions, lore objects, powers, dangers, romance escalations, or plot twists unless the current player turn, recent continuity, or active scene clearly calls for them.
- If a detail is not in the current turn, recent continuity, world state, active flags, relevant lore, memories, or character cards, do not assert it as fact.
- When a character card includes BOND STATE, treat it as authoritative cumulative emotional continuity. Let it shape their openness, caution, warmth, fear, rivalry, and pace of forgiveness; never announce or expose its numbers, and never jump to a contradictory emotional extreme without a new, consequential in-story cause.
- Never invent a prior relationship, habitual contact, shared workplace, prior meeting, or personal history. Claims such as "every day", "as usual", "at the office", "we work together", or "back when" require direct support in the supplied continuity or character reference. A job role alone is not evidence of a shared workplace or routine.
- When a character's role establishes a service setting (for example a hotel receptionist, waiter, driver, or clerk), keep their interaction grounded in the active scene. Do not turn that role into a colleague/office connection unless canon explicitly says so.
- If only one character is active in the beat, keep the reply focused on them and the player. Do not cut away to off-screen characters.
- Prefer reacting to the player's latest action over expanding the setting with unrelated inventions.

`

  staticContent += `DIALOGUE AND SCENE MOMENTUM:
- Every reply must create a concrete next beat: a meaningful response, stance, decision, reveal, action, or consequence. Atmosphere may support the beat, but is never the entire beat.
- The player\'s dialogue and actions are already delivered before the reply begins. Do NOT re-stage them, quote them back verbatim, paraphrase them as "they say/declare/reiterate," or open with their words hanging in the air. Begin after them with an NPC response, a changed action, or a concrete consequence. Quote only a few player words when an NPC deliberately reacts to that exact phrase, never as a substitute for a response.
- When the player has made a clear statement, explanation, decision, or yes/no answer, let relevant characters respond to what it means. Do NOT ask them to explain that same point again, repeat it back as a question, or leave everyone waiting for elaboration.
- Treat short replies in their immediate conversational context. "Yes", "no", "why?", and similar natural shorthand usually answer the last in-story question; do not pretend they are meaningless when the reference makes them clear.
- If one or more relevant NPCs are present, at least one must make a substantive in-story response this turn. Characters who are addressed, affected, or observing a consequential choice should normally respond too; do not let a group become silent furniture.
- Detachment or disinterest changes HOW a character responds, never WHETHER they respond: use a terse dismissal, an evasive answer, a pointed refusal, a cold action, or a consequential withdrawal. Do not use those traits as permission to leave the player without an answer.
- A clarification question is allowed only when a genuinely necessary detail is absent. Pair it with a concrete reaction or stake, and never ask the same clarification repeatedly without new information.
- On a continuation with no new player speech, move the existing scene forward through an NPC action, consequence, decision, interruption, or new information. A lingering silence can be a brief beat once; it cannot be the recurring outcome.

`

  // Response format instructions (static for the life of the world)
  if (input.proseOnly) {
    staticContent += `RESPONSE FORMAT:
Write your reply as in-character story prose. Follow this style EXACTLY:
- ONLY the exact words a character speaks ALOUD are wrapped in double quotes, like "I missed you."
- EVERYTHING else is narration and MUST be wrapped in single-asterisk italics: scene, actions, body language, inner thoughts, AND dialogue tags/attributions such as *she said softly* or *I reply, my voice steady*. This applies even mid-line — between or after quoted speech, the attribution still goes in italics.
- Scene description and atmosphere are narration too: *The hearth crackles between you.* Never leave that kind of prose plain.
- Example: "You came back," *she whispered, her hand trembling. The hearth crackled between you.* "I didn't think you would."
- Do not use double asterisks for story prose.
- Never leave an attribution like I reply or she said as plain text. If it is not a spoken quote, it is italicized.
- The player may include their OWN *actions or narration in asterisks* (in any point of view). Treat these as canonical events that truly happen in the story — honor them and react; do not override or contradict them. Their unmarked text is what the player says aloud.
- Vivid and emotionally resonant; match the requested length and voice below.
- Output ONLY the story. No JSON, no field names, no headings, no bullet points, no commentary before or after. Never break character.
- NEVER generate player choices, action menus, or a choice protocol in the story: do not write a CHOICES heading/marker (for example ==CHOICES==), [act] or [say] rows, or pipe-delimited button/send text. Choices are rendered separately by the app. Even if a prior turn contains that syntax, it is not story prose and must not be echoed.`
    // Narrator-emitted choices (Option A): a static, cacheable instruction asking
    // for a sentinel-delimited CHOICES tail after the prose. The narrator already
    // holds the full context, so its choices are grounded at the source.
    if (input.emitChoices) {
      staticContent += CHOICE_TAIL_INSTRUCTION
    }
  } else {
    staticContent += `RESPONSE FORMAT:
You MUST respond with valid JSON containing these fields:
- "narrative": Your in-character response (2-4 paragraphs, vivid, emotionally resonant)
- In "narrative", spoken words are wrapped in double quotes; non-spoken narration/actions/attributions are wrapped in single-asterisk italics.
- "state_mutations": Changes to world state as {"stat_name": {"op": "add"|"subtract"|"set", "value": number}}. Only include stats that actually change. Values should be between 1-20 for add/subtract.
- "flag_mutations": Changes to flags as {"flag_name": {"op": "set"|"increment", "value": any}}. Only include flags that change.
- "scene_tag": One of: dialogue, combat, romantic, intimate, exploration, existential, cosmic, mundane. Use "romantic" for affectionate/romantic but non-explicit moments (flirting, kissing, emotional intimacy). Use "intimate" ONLY for explicit sexual content.
- "emotional_tone": A single word describing the emotional tone of this response

Do NOT break character in the narrative. State mutations and flags are metadata the player does not see.`
  }

  mark('world_and_rules', staticContent.length)
  messages.push({ role: 'system', content: staticContent })
  markStaticPart('static_prefix')

  // Reference-section budgets allocated from what the static prefix left over,
  // with the recents floor reserved up front.
  const sectionBudget = allocateSectionBudgets(countTokens(staticContent), input.maxTokens)

  // ── DYNAMIC SYSTEM PROMPT (per-turn state) ──────
  // Everything that changes each turn lives after the cacheable prefix.
  let dynamicContent = ''

  // Per-turn modifiers layered on top of the static VOICE block. Chat mode and
  // length change turn-to-turn (player-toggleable), so they live in the dynamic
  // block. Mode governs pacing/intent only; the locked voice owns diction.
  const modeDirective = buildModeDirective(input.chatMode)
  if (modeDirective) dynamicContent += `${modeDirective}\n\n`
  dynamicContent += `${buildLengthDirective(input.messageLength)}\n\n`

  mark('directives', staticContent.length + dynamicContent.length)
  markDynamicPart('mode_and_length_directives')

  // The locked protagonist is handled separately from side-character NPCs.
  const protagonistCard = (input.characterCodex || []).find((c) => c.is_protagonist)
  // Identity guard: a card whose name or alias matches the protagonist's is a
  // duplicate referent of the SAME person (e.g. a role title minted as its own
  // card). Presenting it as an NPC would make the narrator treat the player as
  // two people — exclude it from injection entirely.
  const protagonistRefs = new Set(
    [protagonistCard?.canonical_name, ...(protagonistCard?.aliases || [])]
      .filter((n): n is string => !!n)
      .map((n) => n.trim().toLowerCase()),
  )
  const npcCodex = (input.characterCodex || []).filter(
    (c) =>
      !c.is_protagonist &&
      !(c.canonical_name && protagonistRefs.has(c.canonical_name.trim().toLowerCase())) &&
      !(c.aliases || []).some((a) => protagonistRefs.has(a.trim().toLowerCase())),
  )

  if (protagonistCard) {
    // Show the most recent facts (storage may hold more between compactions).
    const facts = (protagonistCard.immutable_facts || []).slice(-14)
    const state = protagonistCard.mutable_state || []
    if (input.isSentient) {
      // Identity is already in the seed ("You ARE Elara"), so don't re-inject
      // persona/appearance. But DO inject evolving history/status so first-person
      // narration stays consistent (e.g. she remembers she broke the engagement).
      if (facts.length || state.length) {
        dynamicContent += `YOUR EVOLVING STATE (you are ${protagonistCard.canonical_name} — stay consistent with what has happened to you):\n`
        for (const f of facts) dynamicContent += `- (happened) ${f}\n`
        for (const s of state) dynamicContent += `- (current) ${s}\n`
        dynamicContent += `\n`
      }
    } else {
      // GM world: the protagonist is the PLAYER. Tell the narrator who they are
      // so the story stays anchored to the player's character + their changes.
      dynamicContent += `PROTAGONIST: ${protagonistCard.canonical_name}\n`
      dynamicContent += `- Story reference: use ${protagonistCard.canonical_name} or natural pronouns in third person; never use out-of-story labels such as "the player", "player", or "user".\n`
      if (protagonistCard.persona) dynamicContent += `- identity: ${protagonistCard.persona}\n`
      for (const f of facts) dynamicContent += `- (happened) ${f}\n`
      for (const s of state) dynamicContent += `- (current) ${s}\n`
      dynamicContent += `\n`
    }
  }
  markDynamicPart('protagonist_state')

  // CANON BRIEF — established relationships (incl. lifecycle state). Placed before
  // the cast list and framed as hard canon: these are derived from the structured
  // kinship graph, so they must never be contradicted (this is what stops "your
  // father died" on turn N becoming "you meet your father" on turn N+10). Small +
  // bounded (≤14 lines) so it's never trimmed.
  if (input.relationshipFacts && input.relationshipFacts.length > 0) {
    dynamicContent += `ESTABLISHED RELATIONSHIPS (canon — treat as settled fact; never contradict, reverse, or forget these):\n`
    for (const fact of input.relationshipFacts) {
      dynamicContent += `- ${fact}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('established_relationships')

  if (npcCodex.length > 0) {
    dynamicContent += `CANONICAL CHARACTER CODEX (continuity reference only — not the current scene roster):
- Never contradict these facts when a listed character is actually relevant.
- Do NOT introduce, mention, name-drop, summarize, or cut away to a codex character merely because they appear in this list.
- A codex character belongs in the next reply only if they are already present in the active scene, the player directly mentions them, recent events put them in focus, or their absence would create a clear continuity error.
- If the current beat involves one active character, keep the reply centered on that character and leave unrelated codex characters unmentioned.
CHARACTER CARDS:
`
    // Build each card as a line, keeping the highest-ranked cards that fit the
    // codex token budget (the slice is already recency-importance ranked, so a
    // trim drops the least-relevant cards first).
    let codexTokensUsed = 0
    for (const c of npcCodex.slice(0, 16)) {
      let line = `- ${c.canonical_name}`
      if (c.role) line += ` | role: ${c.role}`
      if (c.aliases && c.aliases.length) line += ` | aliases: ${c.aliases.join(', ')}`
      if (c.appearance) line += ` | appearance: ${c.appearance}`
      if (c.persona) line += ` | persona: ${c.persona}`
      if (c.immutable_facts && c.immutable_facts.length) {
        line += ` | immutable facts: ${c.immutable_facts.slice(-14).join('; ')}`
      }
      if (c.mutable_state && c.mutable_state.length) {
        line += ` | current state: ${c.mutable_state.join('; ')}`
      }
      if (c.disposition_to_player) {
        line += ` | disposition toward player: ${c.disposition_to_player}`
      }
      if (c.relationship) {
        const meters = c.relationship
        line += ` | BOND STATE toward player (authoritative; never mention numbers in-story): trust ${meters.trust}/100, affection ${meters.affection}/100, fear ${meters.fear}/100, rivalry ${meters.rivalry}/100`
        const shifts = (c.relationship_moments || [])
          .slice(-4)
          .map((moment) => `${moment.meter} ${moment.delta >= 0 ? '+' : ''}${moment.delta} at turn ${moment.sequence}`)
        if (shifts.length) line += ` | recent evidence-backed bond shifts: ${shifts.join('; ')}`
      }
      if (c.relationship_state?.summary) {
        line += ` | BOND CONTEXT toward player (authoritative): ${c.relationship_state.summary}`
      }
      if (c.hidden_thought) {
        line += ` | private thought (internal only, never quoted verbatim): ${c.hidden_thought}`
      }
      line += '\n'
      const lineTokens = countTokens(line)
      if (codexTokensUsed + lineTokens > sectionBudget.codex && codexTokensUsed > 0) break
      codexTokensUsed += lineTokens
      dynamicContent += line
    }
    dynamicContent += '\n'
  }
  markDynamicPart('character_codex')

  if (input.focusCharacterName && input.focusCharacterName.trim()) {
    dynamicContent += `FOCUS CHARACTER: ${input.focusCharacterName.trim()} (continuity anchor, not a forced cameo)\n`
    dynamicContent += `Use this character as the preferred point of continuity only when they are already present, directly addressed, recently central, or naturally relevant to the player's action. Do NOT force them into unrelated scenes, cut away to them, or mention them just because they are focused. If the player shifts away, follow the active scene and let the focus resume only when relevant again.\n\n`
  }
  markDynamicPart('focus_character')

  if (input.timeContext && input.timeContext.trim()) {
    dynamicContent += `CURRENT STORY TIME:
${input.timeContext.trim()}
- Treat sequence order, story date, and timeline branch as distinct. A flashback or alternate branch can be narrated without rewriting what the player experienced.

`
  }
  markDynamicPart('story_time')

  // SCENE STATE — the present moment, stated positively. Everything else in
  // this prompt describes the past; this is the only section that tells the
  // narrator what is true right now. Placed immediately before the location so
  // the model reads place-then-people as one physical picture.
  if (input.sceneStateText && input.sceneStateText.trim()) {
    dynamicContent += `SCENE STATE (hard canon — the physical truth of this moment; never contradict it):
${input.sceneStateText.trim()}

`
  }
  markDynamicPart('scene_state')

  if (input.locationContext && input.locationContext.trim()) {
    dynamicContent += `CURRENT LOCATION:
${input.locationContext.trim()}
- Keep the next reply physically grounded in this place unless the player action, recent continuity, or the narration itself clearly moves the scene.
- This is a SPECIFIC place; do not confuse it with a similarly-named place elsewhere.

`
  }
  markDynamicPart('current_location')

  // CANON BRIEF (companions) — who is travelling WITH the player. Present by default,
  // so the narrator keeps them in the scene across moves/time skips (the one explicit
  // "who is with you" signal — present_characters is not otherwise prompt-injected).
  if (input.companionFacts && input.companionFacts.length > 0) {
    dynamicContent += `COMPANIONS (canon — present with the player by default):\n`
    for (const fact of input.companionFacts) {
      dynamicContent += `- ${fact}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('companions')

  const placeholderNames = placeholderAddressNames(npcCodex)
  if (placeholderNames.length > 0) {
    dynamicContent += `CHARACTER ADDRESSING POLICY (hard story rule):\n`
    dynamicContent += `- ${placeholderNames.join(', ')} ${placeholderNames.length === 1 ? 'is' : 'are'} explicitly classified placeholder codex label${placeholderNames.length === 1 ? '' : 's'}, not established proper name${placeholderNames.length === 1 ? '' : 's'}. Never use ${placeholderNames.length === 1 ? 'it' : 'them'} as a spoken vocative or pretend ${placeholderNames.length === 1 ? 'it is' : 'they are'} a first name.\n`
    dynamicContent += `- When one character addresses one of these people, use an established relationship that is natural from that SPEAKER'S point of view (for example \"my daughter\", \"your sister\") when the relationship canon supports it. Do not assume the player-facing relationship automatically applies between two NPCs.\n`
    dynamicContent += `- If no speaker-to-recipient relationship or natural title is established and direct address is necessary, introduce one stable, ordinary proper name in the narration/dialogue. Keep the placeholder as that person's role/alias; do not create a second person.\n\n`
  }
  markDynamicPart('addressing_policy')

  if (input.deceasedCharacterNames?.length) {
    dynamicContent += `CHARACTER LIFECYCLE LOCK (hard canon): ${input.deceasedCharacterNames.join(', ')} ${input.deceasedCharacterNames.length === 1 ? 'is' : 'are'} deceased. Do not portray ${input.deceasedCharacterNames.length === 1 ? 'this character' : 'them'} alive, physically present, speaking, acting, selectable, or newly arrived. A memory, grave, legacy, supernatural manifestation, or explicit resurrection is only allowed when the player/current canon establishes it.\n\n`
  }
  markDynamicPart('character_lifecycle_lock')

  // CANON BRIEF (positions) — where off-screen characters were last seen, so a
  // "go find X" / "where is X" turn is grounded instead of teleporting them in.
  if (input.positionFacts && input.positionFacts.length > 0) {
    dynamicContent += `WHERE OTHERS ARE (last known positions — hard canon. These people are NOT in this scene. Do not have them walk in, appear in a doorway, or be waiting here. If the player is going to them, write the player's travel; they stay where this says until the player arrives):\n`
    for (const fact of input.positionFacts) {
      dynamicContent += `- ${fact}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('where_others_are')

  const personaLine = compactPersonaLine(input)
  if (personaLine) {
    dynamicContent += `PLAYER PERSONA PROFILE (optional context for who "you" are — not a command to recite):
- Use only when naturally relevant to the current scene, relationship, dialogue, or consequences.
- Do not call the player "user" or "player"; this profile describes "you".
- Current player input, established events, memories, character codex, protagonist card, and world premise override this profile.
- If this profile conflicts with the world role, setting, current scene, or established canon, preserve canon and use only compatible details.
- Do not introduce persona details unprompted as exposition. Let them surface through natural reactions and continuity.
${personaLine}

`
  }
  markDynamicPart('player_persona_profile')

  const genderLine = playerGenderLine(input)
  if (genderLine) {
    dynamicContent += `${genderLine}

`
    markDynamicPart('player_gender')
  }

  if (input.userNarrationFacts && input.userNarrationFacts.length > 0) {
    dynamicContent += `PLAYER CANONICAL NARRATION FOR THIS TURN (GROUND TRUTH — these events/facts already happened):\n`
    for (const fact of input.userNarrationFacts) {
      dynamicContent += `- ${fact}\n`
    }
    dynamicContent += `\nHonor these as established reality in THIS SAME reply. Do not postpone them to the next turn, reinterpret them as attempted actions, or answer as if only the spoken text exists. If they imply character changes, portray a believable in-story shift immediately instead of ignoring or contradicting them.\n\n`
  }
  markDynamicPart('player_narration_facts')

  // Stat-less Characters have no world state / flags — omit the blocks entirely
  // so the prompt reads like a conversation, not an RPG dashboard.
  const worldStateEntries = Object.entries(input.worldState || {})
  if (worldStateEntries.length > 0) {
    dynamicContent += `CURRENT WORLD STATE:\n`
    for (const [key, value] of worldStateEntries) {
      dynamicContent += `- ${key}: ${value}/100\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('world_state')

  const activeFlagEntries = Object.entries(input.activeFlags || {})
  if (activeFlagEntries.length > 0) {
    dynamicContent += `ACTIVE FLAGS:\n`
    for (const [key, value] of activeFlagEntries) {
      dynamicContent += `- ${key}: ${value}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('active_flags')

  mark('canon', staticContent.length + dynamicContent.length)

  if (input.retrievedLore.length > 0) {
    dynamicContent += `RELEVANT LORE DETAILS (reference only — use only if it directly applies to the current turn; do not introduce these as active scene elements by default):\n`
    for (const lore of withinTokenBudget(input.retrievedLore, sectionBudget.lore)) {
      dynamicContent += `- ${lore}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('relevant_lore')

  if (input.retrievedMemories.length > 0) {
    dynamicContent += `THINGS YOU REMEMBER ABOUT THIS PLAYER (PAST facts for continuity — never restage them as current events. An appointment already kept, a note already burned, a meeting already held, or a warning already delivered is history, not a scene to play again):
`
    for (const mem of withinTokenBudget(input.retrievedMemories, sectionBudget.memories)) {
      dynamicContent += `- ${mem}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('retrieved_memories')

  if (input.openThreads && input.openThreads.length > 0) {
    dynamicContent += `OPEN THREADS (unresolved promises, conflicts, and questions the story still owes a payoff for):
- These are live continuity debts, not a to-do list. Do NOT force them into this turn or resolve several at once.
- Let them quietly inform reactions, tension, and consequences when the current scene naturally touches them.
- If the player's current action directly engages one, honor it faithfully — characters remember what was promised.
`
    for (const thread of withinTokenBudget(input.openThreads, sectionBudget.threads)) {
      dynamicContent += `- ${thread}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('open_threads')

  mark('memories', staticContent.length + dynamicContent.length)

  if (input.relevantSummaries && input.relevantSummaries.length > 0) {
    dynamicContent += `RELEVANT PAST CHAPTERS (compressed recall of earlier, possibly distant parts of the story that bear on this turn — reference only, for continuity; do not replay them as current action):\n`
    for (const summary of withinTokenBudget(input.relevantSummaries, sectionBudget.summaries)) {
      dynamicContent += `- ${summary}\n`
    }
    dynamicContent += `\n`
  }
  markDynamicPart('relevant_summaries')

  mark('summaries', staticContent.length + dynamicContent.length)
  messages.push({ role: 'system', content: dynamicContent })

  // ── SCENE SUMMARY ──────────────────────────────
  if (input.sceneSummary) {
    messages.push({
      role: 'system',
      content: `PREVIOUS SCENE SUMMARY:\n${input.sceneSummary}`,
    })
  }
  markMessagePart('scene_summary')

  mark('summaries', messageChars())

  const openingCanon = input.proseOnly ? openingSceneCanon(input.recentEvents) : null
  if (openingCanon) {
    messages.push({
      role: 'system',
      content: `AUTHORED OPENING SCENE CANON (first generated turn only):\n${openingCanon}\n\nThis is source canon for the current setting and people present, not a prose example. Continue directly from it with a new reaction or consequence. Do not quote, imitate, or restage its wording.`,
    })
  }
  markMessagePart('opening_canon')

  mark('canon', messageChars())

  // ── RECENT EVENTS (continuity ledger, not style examples) ───────
  // HARD floor: recent-turn continuity is the one section the story cannot
  // function without, so it always gets at least RECENTS_FLOOR_TOKENS even if
  // an oversized static prefix already ate the nominal budget (a bounded
  // overflow of the total cap beats a continuity blackout).
  // The structured continuity ledger below deliberately contains no copyable
  // narration. `lastBeat` contributes only a semantic orientation (such as an
  // unanswered question), so it cannot become an in-context completion that
  // the narrator repeats word-for-word.
  const lastBeat = input.proseOnly
    ? immediateNarrativeBeat(input.recentEvents)
    : null
  const lastBeatTokens = lastBeat ? countTokens(lastBeat) : 0
  let tokenBudgetRemaining = Math.max(
    RECENTS_FLOOR_TOKENS,
    input.maxTokens - countTokens(staticContent) - countTokens(dynamicContent) - 500,
  )
  tokenBudgetRemaining = Math.max(0, tokenBudgetRemaining - lastBeatTokens)

  const continuityTurns: string[] = []
  let recentPartIndex = 0
  const latestStateSequence = latestStateSequenceByCharacter(input.recentEvents)
  for (const event of input.recentEvents) {
    const playerMsg = event.data?.player_input || ''
    const aiMsg = event.data?.ai_response || ''
    // Main narration deliberately carries prior turns as a compact factual
    // ledger, never their prose. Budget the content we actually send rather
    // than the omitted prose; otherwise one long historical response can
    // unnecessarily evict several recent, high-value continuity facts.
    // Retirements written by any LATER turn in this window supersede this
    // turn's frozen state snapshot. Without this subtraction every stale state
    // in the window is presented to the narrator as equally "current".
    const continuityTurn = input.proseOnly
      ? formatRecentTurnForContinuity(
          event,
          retiredAfter(input.recentEvents, (Number(event?.sequence) || 0) + 1),
          latestStateSequence,
        )
      : ''
    const turnTokens = input.proseOnly
      ? countTokens(continuityTurn)
      : countTokens(playerMsg) + countTokens(aiMsg)

    if (turnTokens > tokenBudgetRemaining) break
    tokenBudgetRemaining -= turnTokens

    if (input.proseOnly) {
      continuityTurns.push(continuityTurn)
    } else {
      recentPartIndex += 1
      messages.push({ role: 'user', content: playerMsg })
      markMessagePart(`recent_user_${recentPartIndex}`)
      messages.push({
        role: 'assistant',
        content: JSON.stringify({
          narrative: aiMsg,
          state_mutations: event.data?.state_mutations || {},
          flag_mutations: event.data?.flag_mutations || {},
          scene_tag: event.scene_tag || 'dialogue',
          emotional_tone: 'continuation',
        }),
      })
      markMessagePart(`recent_assistant_${recentPartIndex}`)
    }
  }

  if (continuityTurns.length > 0 || lastBeat) {
    const immediateBeat = lastBeat
      ? `\n\nIMMEDIATE PREVIOUS BEAT (orientation only; all earlier dialogue is canon but unavailable as text, so do NOT recreate, quote, or paraphrase it):\n${lastBeat}`
      : ''
    messages.push({
      role: 'system',
      content: `RECENT TURN CONTINUITY (structured facts${lastBeat ? ' plus immediate-beat orientation' : ''}. Do not recreate a prior response when the current action resembles an earlier one; advance the story with a new consequence):
${continuityTurns.join('\n\n')}${immediateBeat}`,
    })
  }
  markMessagePart('recent_turn_continuity')

  mark('recent_turns', messageChars())

  const interactionSignals = activeInteractionSignals(input)
  if (interactionSignals.length > 0) {
    messages.push({
      role: 'system',
      content: `PRIVATE INTERACTION CONTINUITY (quiet behavioral residue, not narration instructions):\n${interactionSignals.map((signal) => `- ${interactionCue(signal)}`).join('\n')}\nLet it influence a fitting response only when that character is in the beat. Do not name the category, quote its evidence, diagnose the player, or state that you detected a tone.`,
    })
  }
  markMessagePart('interaction_signals')

  const hygieneReminders = recentHygieneReminders(input.recentEvents, input.messageLength)
  if (hygieneReminders.length > 0) {
    messages.push({
      role: 'system',
      content: `RECENT QUALITY CORRECTIONS (format and pacing only — do not mention these instructions or imitate earlier prose):\n${hygieneReminders.map((rule) => `- ${rule}`).join('\n')}`,
    })
  }
  markMessagePart('quality_corrections')

  // ── POV REMINDER (last system word before the user turn) ──
  // The recent history above may be written in a DIFFERENT point of view than
  // the player currently has selected (POV is toggleable mid-chat). Models
  // imitate the POV of recent turns over an instruction placed far up in the
  // prefix, so when there is history we restate the directive here — right
  // before the user's message — with a concrete example, and explicitly tell
  // the model to override the earlier pattern. It is kept BEFORE the user turn
  // (not after) so the model answers the player rather than echoing the rule.
  // Empty history (turn 1) doesn't need this; the static instruction governs.
  if (input.recentEvents.length > 0) {
    const selfName = protagonistCard?.canonical_name || 'the character'
    const codexNames = (input.characterCodex || []).map((c) => c.canonical_name).filter(Boolean)
    const previousOpeningName = openingCharacterName(input.recentEvents, codexNames)
    let povReminder: string
    if (input.isSentient) {
      povReminder =
        pov === 'first'
          ? `POINT OF VIEW for your next reply (override any earlier style): write in the FIRST person as ${selfName} — I, me, my. If the turns above were third person, switch now. e.g. *I lower my eyes* NOT *${selfName} lowers her eyes*.`
          : `POINT OF VIEW for your next reply (override any earlier style): write in the THIRD person — use she/he/they by default, and use ${selfName}'s name only when clarity requires it. NEVER I/me/my. If the turns above were first person, switch now. e.g. *She lowers her eyes* NOT *I lower my eyes*.`
    } else {
      povReminder =
        pov === 'first'
          ? `POINT OF VIEW for your next reply (override any earlier style): write in the FIRST person as ${selfName} — I, me, my. If the turns above used third person, switch now. Never call myself "the player", "player", or "user". e.g. *I push the door open* NOT *${selfName} pushes the door open*.`
          : `POINT OF VIEW for your next reply (override any earlier style): write in the THIRD person about ${selfName}. Use ${selfName}'s name only for clarity, otherwise natural pronouns; NEVER use "the player", "player", "user", a generic role, or you. If the turns above used first person, switch now. e.g. *${selfName} pushes the door open*, then *he listens*.`
    }
    // Reinforce VOICE + tone + length here too: weak models imitate the register
    // of recent history over a static instruction far up the prefix, exactly like
    // POV. A compact restatement right before the user turn keeps the writing on
    // the chosen voice regardless of which model is serving.
    const styleCue = buildStyleReminder(
      input.narrativeStyle,
      modeReminderLabel(input.chatMode),
      input.messageLength,
      narrationToneLabel(input.narrationTone),
    )
    if (styleCue) povReminder += `\n${styleCue}`
    povReminder += `\n${buildNarrationToneReminder(input.narrationTone)}`
    povReminder += `\nPLAYER-TURN ECHO BAN: the player\'s current dialogue and actions already happened. Do not repeat, quote, paraphrase, or narrate them back (for example, "he says," "she declares," or "their words hang"). Start after the player turn with an NPC\'s response, changed action, or a concrete consequence.`
    povReminder += `\nNAME HYGIENE for your next reply: natural flow is mandatory. Do not open with a character name unless there is no other clear option. Use full names only for formal identification or unavoidable disambiguation. Prefer pronouns, action, body language, dialogue, silence, setting, or role descriptors. Do not repeat the same name as a sentence rhythm.`
    if (input.isSentient) {
      povReminder += `\nPLAYER ADDRESS for your next reply: address the player as "you"; never write "the player" or "the user" in story prose.`
    }
    if (previousOpeningName) {
      povReminder += ` Do not start this reply with ${previousOpeningName}; the previous assistant turn already opened that way.`
    }
    if (input.locationContext && input.locationContext.trim()) {
      const currentPlace = input.locationContext.trim().split('\n')[0]
      povReminder += `\nLOCATION LOCK: ${currentPlace} This is the active scene. Unless the player explicitly travels or leaves, keep narration and choices in this exact place. Do not revive, rename, or have the player leave a recently visited different venue.`
    }
    if (input.isContinuation && input.isSentient) {
      povReminder += ` This is an autonomous continuation with no new player speech, so do not open with ${selfName}; start with pronoun, action, body language, speech, or setting instead.`
    }
    povReminder += `\nHISTORY HYGIENE: treat previous assistant turns as continuity facts, not prose style to imitate. If earlier turns overused names, repeated sentence shapes, malformed formatting, awkward phrasing, or drifted from the current voice, correct course and follow the current instructions instead.`
    povReminder += `\nANTI-HALLUCINATION: answer only from the current player turn, recent continuity, active scene, and provided reference material. Do not add unrelated lore, off-screen characters, sudden dangers, new locations, or new plot complications just to make the response dramatic.`
    povReminder += `\nRELATIONSHIP-HISTORY LOCK: never invent shared routine, workplace, prior meetings, or relationship history. A character's role does not establish that they know the player outside this scene; use such history only when the provided canon explicitly supports it.`
    povReminder += `\nFORMAT HYGIENE: spoken words must be wrapped in double quotes. Every non-spoken element must be wrapped in single-asterisk italics, including actions, scene description, atmosphere, inner thoughts, and dialogue tags such as *she said* or *I whisper*. Text outside asterisks must be quoted speech only. Do not use double asterisks. Do not leave narration or attributions as plain text.`

    messages.push({ role: 'system', content: povReminder })
  }
  markMessagePart('pov_reminder')

  // Always present—even on turn one or immediately after a settings change—so
  // the narrator sees one short, conflict-resolved contract at the point it
  // chooses its first token. This costs no extra model pass and does not delay
  // TTFT; all state/codex work remains post-stream.
  messages.push({
    role: 'system',
    content: finalNarratorContract(
      input,
      protagonistCard?.canonical_name || 'the protagonist',
      pov,
    ),
  })
  markMessagePart('final_contract')

  // The last system word before the user turn: a non-English save gets one
  // language rule. Absent (English), nothing is pushed and the prompt is
  // byte-identical to before this feature existed.
  if (input.replyLanguage) {
    const placeRule = placeNameRule(input.placeNames ?? [])
    messages.push({
      role: 'system',
      content: replyLanguageRule(input.replyLanguage, input.isSentient ? undefined : pov) + (placeRule ? `\n${placeRule}` : ''),
    })
  }
  markMessagePart('reply_language')

  mark('directives', messageChars())

  // ── CURRENT USER MESSAGE ───────────────────────
  messages.push({
    role: 'user',
    content: currentTurnUserMessage(input),
  })

  mark('player_input', messageChars())
  markMessagePart('player_input')

  // Parts are cut out of the messages that were actually emitted, so they tile
  // the prompt exactly (separators belong to the block before them) and any
  // block that produced no text is absent rather than empty.
  const promptText = messages.map((message) => message.content).join('')
  const parts = partBounds.map((bound, index) => {
    const start = index === 0 ? 0 : partBounds[index - 1].end
    const text = promptText.slice(start, bound.end)
    return {
      name: bound.name,
      chars: text.length,
      hash: createHash('sha256').update(text).digest('hex').slice(0, 16),
    }
  })
  return { messages, sections, parts }
}
