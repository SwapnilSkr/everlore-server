import { groupTurnProcessor } from './group-turn.processor'
import { runWithLLMTrace, snapshotLLMTrace, setLLMTraceSequence } from '../../src/ai/usage'
import { flushLLMTraces, flushLLMTracesLater, traceLogFields } from '../../src/services/llm-trace.service'
import { env } from '../../src/config/env'
import { startVectorPrefetch } from '../../src/providers/rag.provider'
import { detectSpokenLines } from '../../src/services/media/detection'
import { mediaRevision } from '../../src/services/media/attribution'
import { publishSpokenLines, wireSpokenLines } from '../../src/services/media/events'
import { ObjectId } from 'mongodb'
import { Job } from 'bullmq'
import { mongoColl } from '../../src/config/mongo'
import { getRedisClient } from '../../src/config/redis'
import { callLLMStreamWithFallback, AI_MODELS, narrationTemperature, runWithLLMUsage, isLLMUsageActive, snapshotLLMUsage, embedQuery } from '../../src/ai'
import { isHostFailureError, isRateLimitError } from '../../src/ai/client'
import { buildContextPacket, ragQueryTextFor } from '../../src/services/context-packet.service'
import {
  buildPreNarratorStages,
  buildPrepStages,
  buildTailStages,
  choiceHedgeLogFields,
  slowestTailCall,
  type ChoiceHedgeRoute,
  type TailModelCallStage,
} from '../../src/models/generation-log.model'
import { buildPrompt, continueRun, soloAdultRule, withAdultRule } from '../../src/utils/prompt-builder'
import { storyPlayerGender } from '../../src/models/player-gender'
import { lengthMaxTokens } from '../../src/utils/narrative-styles'
import { NSFW_MODE } from '../../src/utils/chat-modes'
import { parsePlayerInput } from '../../src/utils/player-input-parser'
import { NAME_END, NAME_LOWER, NAME_START, NAME_UPPER } from '../../src/utils/name-match'
import { applyStateMutations, applyFlagMutations } from '../../src/utils/state-mutator'
import { countTokens } from '../../src/utils/token-counter'
import { narrationPersonIssues, normalizeNarrationMarkers, validateProseHygiene } from '../../src/utils/prose-hygiene'
import { idString, parseObjectId } from '../../src/utils/mongo-id'
import { instanceService } from '../../src/services/instance.service'
import { liveInstanceExists } from '../../src/utils/live-instance'
import { generationLockKey, finishGenerationTurn, markGenerationStreamEnd, waitForPriorGeneration } from '../../src/utils/generation-lock'
import { classifyBorderlineIntent } from '../lib/nsfw-classifier'
import { startIntentRouter, decideIntentRoute, resolveNsfwIntent, intentCacheKey, readCachedIntent, cacheIntent, judgeSexualIntent } from '../lib/intent-router'
import { type GenerationOutput, sanitizeChoices } from '../lib/structured-output'
import { makeChoiceTailFilter } from '../lib/choice-tail'
import { makeProseStreamFilter } from '../lib/prose-stream-filter'
import { extractChoiceMetadata, extractSceneWitness, mergeSceneMetadata, filterChoicePairs, choicesNameAnyone, statDescriptors, type MetadataOpts, type SceneMetadata } from '../lib/metadata-extractor'
import { classifyPresenceCodexGaps, isActionableMention, hasSceneParticipationGrammar } from '../lib/presence-gap-detector'
import {
  adjudicateEntityCandidates,
  adjudicatedPersonKeys,
  entityAdjudicationCandidates,
  filterAdjudicatedPresence,
} from '../lib/entity-adjudicator'
import {
  adjudicateSceneEndpoint,
  mergePresenceCandidates,
  citationAdmitsToPresent,
  showsParticipationInPassage,
  narrationOnly,
} from '../lib/scene-endpoint-adjudicator'
import { placeNameGlossary } from '../../src/services/archive-language.service'
import { characterCodexService } from '../../src/services/character-codex.service'
import { kinshipGraphService } from '../../src/services/kinship-graph.service'
import { entityGraphService, normalizeEntityName, placesAreTheSameLocation, isVagueLocationLabel, isBareGenericPlaceLabel } from '../../src/services/entity-graph.service'
import { locationService } from '../../src/services/location.service'
import {
  isExplicitSceneExit,
  hasGroundedWitnessLocationEvidence,
  isSafeWitnessLocationCandidate,
  validatedContainmentHint,
  detectNarratedMovement,
  locationCandidateKey} from '../lib/movement-signal'
import {
  evaluateLocationCitation,
  citationAdmitsLocation,
  passageSituatesViewpoint,
} from '../lib/location-citation'
import { evaluateTimeCitation, citationAdmitsTimeSkip } from '../lib/time-citation'
import { decidePartyDecay, type DriftState } from '../lib/cursor-drift'
import { decideLocation } from '../lib/location-decision'
import {
  decideTravelIntent,
  lastPlacesFromPresence,
  mergePersonPlaces,
  mergeSceneHistoryIntoPlaces,
  occupancyVenueAliases,
  aliasesToBindOnArrival,
  viewpointOwnerName,
  type PendingDestination,
} from '../lib/travel-intent'
import { decidePlacePromotion, classifyPlaceRelation } from '../lib/place-promotion'
import { auditChoicePairs, auditChoices } from '../lib/choice-grounding-audit'
import { classifyChoiceGrounding, computeGroundingContext, type ChoiceGroundingIssue } from '../lib/choice-grounding'
import { detectNarratedTimeSkip } from '../lib/time-skip-signal'
import { detectCompanionJoins, detectCompanionDepartures, detectSoloTravel } from '../lib/party-signal'
import { type WorldFactSource, SOURCE_RANK, confidenceFor, isWorldFactSource } from '../../src/utils/world-authority'
import { timeService } from '../../src/services/time.service'
import { replayProcessor } from './replay.processor'
import { log } from '../../src/utils/logger'
import { recordAnomaly } from '../../src/utils/record-anomaly'
import { projectCharacterEvent } from './character-projection.processor'
import { fenceOnPriorProjection } from '../lib/character-projection-lease'
import { deriveNextSceneState, renderSceneStateForPrompt, PRESENCE_TITLE_WORDS, sceneIdentityKey } from '../../src/services/scene-state.service'
import type { PlayerWorldAction } from '../../src/utils/world-action'
import { dispatchPostProcessOutbox, stagePostProcess } from '../../src/services/post-process-outbox.service'
import {
  activeCastInteractionCandidates,
  extractPlayerInteractionSignals,
} from '../lib/player-interaction-signal'
import type { PlayerInteractionSignalDoc, CharacterLifecycleDeltaDoc } from '../../src/models/world-event.model'
import { extractLifecycleChanges } from '../lib/character-lifecycle-extractor'
import { createExtractorRawSink } from '../lib/extractor-raw'
import { effectiveReplyLanguage, enabledReplyLanguages } from '../../src/utils/reply-language'
import { witnessOf, playerTextOf, previousTurnFor, witnessGlossary, type ChoiceEnglish } from '../../src/utils/witness'
import { screenPlayerInput } from '../../src/utils/input-guard'
import { readPlayerTurn, offeredChipEnglish } from '../lib/player-turn'
import {
  replayWitnessFields,
  runTurnWitness,
  witnessEventFields,
  type TurnWitnessOutcome,
} from '../lib/turn-witness'
import {
  decideReplyLanguage,
  startReplyLanguageCheck,
  type ReplyLanguageCheckResult,
} from '../lib/reply-language-check'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Identity key for the explicit journey UI. Match the presence projection's
 * common article variants without allowing a full codex lookup to summon an
 * absent person into the scene. */
function travelPresenceKey(value: string): string {
  return normalizeEntityName(String(value || ''))
    .replace(/^(?:the|a|an)\s+/, '')
    .trim()
}

function pendingFromSession(session: { pending_destination?: any }): PendingDestination | null {
  const raw = session?.pending_destination
  if (!raw?.name) return null
  return {
    name: String(raw.name),
    entityId: raw.entity_id ? idString(raw.entity_id) : raw.entityId || null,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.map(String) : [],
  }
}

function openingCharacterName(events: any[], names: string[]): string | null {
  const last = [...(events || [])].reverse().find((event) => String(event.data?.ai_response || '').trim())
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

/**
 * Remove only an unfinished trailing fragment from a provider response.
 *
 * A max-token stop often leaves several complete sentences before its final
 * clause. Keeping that complete beat is strictly safer than asking the player
 * to wait through another full generation, and it cannot introduce new story
 * facts. We only accept a prefix whose narration markers and dialogue quotes
 * remain balanced; otherwise the normal retry path handles the rare malformed
 * response.
 */
function completeNarrativePrefix(narrative: string): string | null {
  const normalized = normalizeNarrationMarkers(narrative).trim()
  const endings: number[] = []
  const terminal = /[.!?…](?=(?:["*]|\s|$))/g
  for (let match = terminal.exec(normalized); match; match = terminal.exec(normalized)) {
    endings.push(match.index)
  }

  for (let i = endings.length - 1; i >= 0; i--) {
    let end = endings[i] + 1
    // Include a closing dialogue quote and/or narration marker immediately
    // following the terminal punctuation before testing the candidate.
    while (end < normalized.length && /["*]/.test(normalized[end])) end++
    const candidate = normalized.slice(0, end).trim()
    if (!candidate) continue
    const italicsBalanced = (candidate.match(/\*/g) || []).length % 2 === 0
    const quotesBalanced = (candidate.match(/"/g) || []).length % 2 === 0
    if (italicsBalanced && quotesBalanced) return candidate
  }
  return null
}

const CHOICE_CONTEXT_TOKEN_LIMIT = 3_200

/** The authored opening as the choice writer sees it: the English side of the
 *  seed event (its own prose on an English save), §4/§6. */
export function authoredOpeningForChoice(recentEvents: any[]): string {
  return recentEvents.length === 1 && recentEvents[0]?.data?.model_used === 'seed'
    ? String(witnessOf(recentEvents[0]).ai_response || '').trim()
    : ''
}

/**
 * Build the small, fact-only packet the structured choice model needs to make
 * the same grounded decisions as the narrator. It deliberately excludes the
 * narrator's large static instruction prefix and all raw historical prose, so
 * this second request cannot bloat toward the narration context window or turn
 * earlier dialogue into a copyable completion example.
 */
function buildChoiceDecisionContext(input: {
  isSentient: boolean
  playerName?: string | null
  playerInput: string
  locationContext?: string | null
  timeContext?: string | null
  worldState: Record<string, unknown>
  activeFlags: Record<string, unknown>
  characterCodex: any[]
  loreTexts: string[]
  memoryTexts: string[]
  openThreads: string[]
  sceneSummary?: string | null
  relevantSummaries: string[]
  relationshipFacts: string[]
  positionFacts: string[]
  /** Who is physically in the room. Choices that reference an absent character
   *  are exactly what the grounding guard has to drop after the fact; giving
   *  the choice pass the real roster prevents most of them being minted. */
  sceneStateText?: string
  companionFacts: string[]
  recentEvents: any[]
  /** The authored opening's canon text, already read through `witnessOf` by the
   *  caller. Passed in so the witness read lives at the call site, not inside
   *  this builder (it keeps its small, testable closure). */
  authoredOpening?: string
}): string {
  const sections: string[] = []
  const playerLabel = input.isSentient
    ? `The player is ${input.playerName || 'a separate person interacting with the cast'}.`
    : `The player is the GM-world protagonist${input.playerName ? `, ${input.playerName}` : ''}.`
  sections.push(`WORLD MODE\n${playerLabel}\nCurrent player turn: ${input.playerInput.slice(0, 900) || '(continue)'}`)
  const onlyOpening = String(input.authoredOpening || '').trim()
  if (onlyOpening) {
    sections.push(`AUTHORED OPENING SCENE\n${onlyOpening.slice(0, 1_800)}`)
  }
  if (input.sceneStateText) sections.push(`SCENE STATE (who is physically here)\n${input.sceneStateText.slice(0, 700)}`)
  if (input.locationContext) sections.push(`CURRENT PLACE\n${input.locationContext.slice(0, 700)}`)
  if (input.timeContext) sections.push(`STORY TIME\n${input.timeContext.slice(0, 360)}`)
  if (Object.keys(input.worldState || {}).length || Object.keys(input.activeFlags || {}).length) {
    sections.push(`CURRENT STATE\nStats: ${JSON.stringify(input.worldState || {}).slice(0, 700)}\nFlags: ${JSON.stringify(input.activeFlags || {}).slice(0, 500)}`)
  }

  // Most recent semantic continuity is highly relevant to a player's next
  // move, so reserve it before the larger cast/retrieval sections consume the
  // bounded packet.
  const recent = input.recentEvents.slice(-4).map((event) => {
    const ledger = event?.data?.beat_ledger
    const facts = [
      ...(Array.isArray(ledger?.npc_beats) ? ledger.npc_beats.map((beat: any) => `${beat.character}: ${beat.intent}`).filter(Boolean) : []),
      ledger?.consequence ? `Consequence: ${ledger.consequence}` : '',
      ledger?.unresolved_hook ? `Open pressure: ${ledger.unresolved_hook}` : '',
    ].filter(Boolean)
    return facts.length ? `- Turn ${event?.sequence || '?'}: ${facts.join('; ')}` : ''
  }).filter(Boolean)
  if (recent.length) sections.push(`RECENT SEMANTIC CONTINUITY\n${recent.join('\n')}`)

  const cast = (input.characterCodex || []).slice(0, 16).map((card) => {
    const name = String(card?.canonical_name || '').trim()
    if (!name) return ''
    const details = [
      card.role,
      card.persona,
      Array.isArray(card.immutable_facts) ? card.immutable_facts.slice(0, 2).join('; ') : '',
      Array.isArray(card.mutable_state) ? card.mutable_state.slice(0, 2).join('; ') : '',
      card.disposition_to_player ? `Disposition: ${card.disposition_to_player}` : '',
      card.relationship_state?.summary ? `Bond: ${card.relationship_state.summary}` : '',
    ].filter(Boolean).join(' — ')
    return `- ${name}${details ? `: ${String(details).slice(0, 420)}` : ''}`
  }).filter(Boolean)
  if (cast.length) sections.push(`ACTIVE CAST & CHARACTER FACTS\n${cast.join('\n')}`)

  const canon = [
    ...input.relationshipFacts.slice(0, 10),
    ...input.positionFacts.slice(0, 8),
    ...input.companionFacts.slice(0, 6),
  ].filter(Boolean)
  if (canon.length) sections.push(`CANON BRIEF\n${canon.map((fact) => `- ${String(fact).slice(0, 260)}`).join('\n')}`)
  if (input.sceneSummary) sections.push(`SCENE SUMMARY\n${input.sceneSummary.slice(0, 650)}`)
  if (input.openThreads.length) sections.push(`OPEN THREADS\n${input.openThreads.slice(0, 5).map((item) => `- ${String(item).slice(0, 260)}`).join('\n')}`)
  if (input.relevantSummaries.length) sections.push(`RELEVANT PAST CHAPTERS\n${input.relevantSummaries.slice(0, 3).map((item) => `- ${String(item).slice(0, 360)}`).join('\n')}`)
  if (input.loreTexts.length) sections.push(`RETRIEVED LORE\n${input.loreTexts.slice(0, 4).map((item) => `- ${String(item).slice(0, 420)}`).join('\n')}`)
  if (input.memoryTexts.length) sections.push(`RETRIEVED MEMORIES (past facts — do not restage completed meetings, notes, or appointments)\n${input.memoryTexts.slice(0, 5).map((item) => `- ${String(item).slice(0, 360)}`).join('\n')}`)

  const out: string[] = []
  let used = 0
  for (const section of sections) {
    const tokens = countTokens(section)
    if (used + tokens > CHOICE_CONTEXT_TOKEN_LIMIT) break
    out.push(section)
    used += tokens
  }
  return out.join('\n\n')
}

/** An explicit player destination is a semantic commitment, not a stylistic
 * suggestion. This check is diagnostic only: by the time all prose is available
 * it has already streamed to the player, so rejecting it here turns a harmless
 * narrator omission into a visibly completed turn that gets deleted. The player
 * destination remains the authoritative location transition below. */
function narrativeHonorsDestination(narrative: string, destination: string): boolean {
  const meaningful = String(destination || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]+/g, ' ')
    .split(/\s+/)
    .filter(
      (word) =>
        word.length >= 3 && !new Set(['the', 'and', 'for', 'into', 'toward', 'towards', 'local', 'place']).has(word),
    )
  if (!meaningful.length) return true
  const text = String(narrative || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]+/g, ' ')
  return meaningful.every((word) => new RegExp(`\\b${escapeRegExp(word)}\\b`).test(text))
}

/**
 * Deterministically pull the name the PLAYER introduces for THEMSELVES from
 * their first-person input ("I'm Kael", "my name is Swapnil", "call me Alex",
 * "I am Lena"). Sentient worlds frequently start with no authored persona name,
 * so the player names themselves in chat — and that name must NOT become a codex
 * card alongside the existing "The Player" entity (the dual-identity bug). Only a
 * proper-cased name (1-3 tokens) is accepted, so an "I am tired" never matches.
 */
const PROPER_CASE_START = new RegExp(`^[${NAME_UPPER}]`)

export function detectSelfIntroName(input: string): string | null {
  const text = String(input || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return null
  // Capture a Proper-Cased name (1-3 tokens) immediately after a first-person
  // self-introduction trigger. The trigger match is case-insensitive; the
  // captured name must still be Proper-Cased (enforced post-capture) so "I am
  // tired" never matches but "I am Lena" does.
  const proper = `([A-Za-z${NAME_LOWER}${NAME_UPPER}][A-Za-z${NAME_LOWER}${NAME_UPPER}'’-]+(?:\\s+[A-Za-z${NAME_LOWER}${NAME_UPPER}'’-]+){0,2})`
  const patterns = [
    new RegExp(`\\b(?:my name is|call me|i am called|they call me|name['’]s)\\s+${proper}`, 'i'),
    new RegExp(`\\b(?:i am|i['’]m|im)\\s+${proper}`, 'i'),
  ]
  // Frequent first-person continuations that look like a name but aren't.
  const STOP = new Set([
    'sorry',
    'here',
    'fine',
    'okay',
    'ok',
    'good',
    'ready',
    'back',
    'afraid',
    'sure',
    'glad',
    'happy',
    'tired',
    'done',
    'not',
    'the',
    'a',
    'an',
    'going',
    'trying',
    'looking',
    'just',
    'still',
    'so',
    'really',
    'very',
  ])
  for (const re of patterns) {
    const m = text.match(re)
    if (!m || !m[1]) continue
    const name = m[1].trim()
    const firstToken = name.split(/\s+/)[0] || ''
    // The first token must be capitalized in the ORIGINAL text — a real name.
    if (!PROPER_CASE_START.test(firstToken)) continue
    if (STOP.has(name.toLowerCase()) || STOP.has(firstToken.toLowerCase())) continue
    return name
  }
  return null
}

function positiveLocationStateFromInput(input: string, placeName?: string | null): string[] {
  const text = String(input || '').toLowerCase()
  if (!text) return []
  const place = placeName || 'the current place'
  if (/\b(sanctify|sanctifies|sanctified|consecrate|consecrates|consecrated|bless|blessed)\b/.test(text)) {
    return [`${place} has been sanctified`]
  }
  if (/\b(heal|heals|healed|restore|restores|restored|renew|renews|renewed|repair|repairs|repaired)\b/.test(text)) {
    return [`${place} has been restored`]
  }
  if (/\b(cleanse|cleanses|cleansed|purify|purifies|purified)\b/.test(text)) {
    return [`${place} has been cleansed`]
  }
  if (/\b(seal|seals|sealed)\b/.test(text)) {
    return [`${place} has been sealed`]
  }
  return []
}

const MAX_CONTEXT_TOKENS = 6000
/** Turns of one continuous scene that fold into a single recap (non-overlapping). */
const SCENE_SUMMARY_BLOCK = 12
/** Human labels for calendar-tick spans (keys arrive from the client). */
const TIME_ADVANCE_LABELS: Record<string, string> = {
  hours: 'several hours',
  day: 'a day',
  days: 'several days',
  season: 'a season',
}

function worldActionNarration(action: PlayerWorldAction | undefined): string {
  if (!action) return ''
  if (action.kind === 'travel') {
    const company = action.companions.length ? ` with ${action.companions.join(', ')}` : ' alone'
    return `*I travel to ${action.destination}${company}.*`
  }
  const correction = action.correction ? 'Actually, ' : ''
  return `*${correction}${action.character} is my ${action.relation}.*`
}

function worldActionDirective(action: PlayerWorldAction): string {
  if (action.kind === 'travel') {
    const company = action.companions.length ? action.companions.join(', ') : 'the player alone'
    const time = action.timeAdvance
      ? ` The player explicitly chose a ${TIME_ADVANCE_LABELS[action.timeAdvance]} passage.`
      : ' Do not imply an additional calendar skip unless the player chose one.'
    return `[PLAYER WORLD ACTION — TRAVEL: The player has already committed to travelling to ${action.destination} with ${company}.${time} Narrate the journey and arrival grounded in established canon. Do not redirect, veto, or reinterpret the destination or travelling party.]`
  }
  return `[PLAYER WORLD ACTION — RELATIONSHIP: The player ${action.correction ? 'corrected' : 'confirmed'} that ${action.character} is their ${action.relation}. Treat this as established canon. Acknowledge it naturally; do not question or reinterpret the relationship.]`
}
/** Min turns between fate-seeded tick beats — keeps old promises from nagging. */
const FATE_SEED_COOLDOWN_TURNS = 8
/** How long the tail may hold this turn's persisted intent for a same-turn
 *  router answer that was still in flight when the turn routed. Runs after the
 *  prose has streamed; the request itself is cut at the transport's 6 s. */
const LATE_ROUTER_INTENT_WAIT_MS = 3000


export async function generationProcessor(job: Job): Promise<{ eventId: string; sequence: number } | void> {
  // Where the queue's job clock starts. `end_to_end_ttft_ms` starts earlier still
  // (the socket message, in `dispatch`), and the two are not the same instant.
  const jobStartedAt = Date.now()
  // Replay turns reuse the generation queue/worker but follow a distinct path:
  // they stream an alternative for an existing event instead of appending one.
  if (job.data?.mode === 'replay') {
    return replayProcessor(job)
  }
  if (!isLLMUsageActive()) {
    return runWithLLMTrace({ instance_id: job.data.instanceId, player_id: job.data.playerId },
      () => runWithLLMUsage(() => generationProcessor(job).catch(async (error: unknown) => {
        if (job.data.guestSession) await flushLLMTraces(snapshotLLMTrace()).catch(() => log.warn('llm_trace.flush_failed'))
        else flushLLMTracesLater(snapshotLLMTrace())
        throw error
      })))
  }

  const {
    instanceId,
    playerId,
    userMessage,
    isContinuation = false,
    timeAdvance,
    worldAction,
    session: dispatchedSession,
    userNsfwEnabled,
  } = job.data

  if (dispatchedSession.kind === 'group') {
    if (!(await liveInstanceExists(parseObjectId(instanceId)))) return
    return groupTurnProcessor(job)
  }

  // Input-only work starts at pickup, ahead of the live check and prior tail.
  // The routing snapshot is read synchronously immediately before narration.
  const routerText = isContinuation ? '' : worldActionNarration(worldAction) || userMessage
  // A tapped button or a drafted line already asked the judge, and its answer is
  // cached under this save and this exact text (see the tail below and the
  // `draft` frame). Find it before the turn starts so nothing is asked or waited
  // for. One GET; on any error it is undefined and the router runs as today.
  const precomputed = env.NSFW_INTENT_CACHE === 'on' && !isContinuation
    ? await readCachedIntent(getRedisClient(), intentCacheKey(playerId, instanceId, routerText))
    : undefined
  const intentRouter = startIntentRouter({
    capable: !!dispatchedSession.is_nsfw_capable, enabled: !!userNsfwEnabled,
    mode: dispatchedSession.mode,
    text: routerText,
    precomputed,
  })
  // Reply-language writing detection starts here too, beside the adult check,
  // from what dispatch already knows. The chip test needs the packet, so a tap
  // can only be discarded afterwards; neither check waits for the other.
  const replyLanguageEnabling = enabledReplyLanguages()
  const replyLanguageCheck = startReplyLanguageCheck({
    enabledCodes: replyLanguageEnabling.map((entry) => entry.code),
    isTyped: !isContinuation && !worldAction,
    source: dispatchedSession.reply_language_source,
    checks: Number(dispatchedSession.reply_language_checks) || 0,
    replyLanguage: effectiveReplyLanguage(dispatchedSession.reply_language)?.code,
    text: userMessage,
  })
  try {
  // The query embedding is the slowest thing prep waits on (p50 539 ms, p90
  // 3.5 s against 2 ms for a Mongo read), and nothing about it depends on the
  // live check, the fence or the recent-events read. So it starts first and
  // settles on its own: RAG's own call lands on this flight and costs nothing.
  // Deliberately not awaited — and its rejection is swallowed here, so a dropped
  // embedding can never surface as an unhandled rejection.
  let earlyEmbedding: Promise<number[]> | undefined
  let earlyEmbedStarted = false
  const startQueryEmbedding = (text: string) => {
    if (earlyEmbedStarted) return
    earlyEmbedStarted = true
    earlyEmbedding = embedQuery(text)
    void earlyEmbedding.catch(() => {})
  }
  // A continuation searches its own previous narration, which only the packet
  // has in hand, so those turns keep starting the embed inside the packet.
  if (!isContinuation && !worldAction) {
    startQueryEmbedding(ragQueryTextFor({ isContinuation, userMessage }))
  }

  const liveCheckStartedAt = Date.now()
  if (!(await liveInstanceExists(parseObjectId(instanceId)))) return
  const liveCheckMs = Date.now() - liveCheckStartedAt
  let confirmedWorldAction = worldAction as PlayerWorldAction | undefined
  const actionTimeAdvance = confirmedWorldAction?.kind === 'travel' ? confirmedWorldAction.timeAdvance : undefined
  const actionTimeAdvanceLabel = actionTimeAdvance ? TIME_ADVANCE_LABELS[actionTimeAdvance] : undefined

  const workerStartedAt = Date.now()
  // Separate queue wait, worker context construction, and provider TTFT. The
  // user experiences all three; only the last is model/provider latency.
  const enqueuedAt = Number(job.timestamp) || workerStartedAt
  const queueWaitMs = Math.max(0, workerStartedAt - enqueuedAt)
  // Falls back to the enqueue stamp when a caller omits the request time, which
  // makes `pre_narrator_stages.dispatch` 0 rather than a nonsense negative.
  const requestStartedAt = Number(job.data?.requestedAt) || enqueuedAt
  // The context packet is deliberately rich, and can take a moment on a cold
  // vector/database path. Tell the client which phase it is in immediately so
  // an otherwise blank first-token wait never looks like a stuck send.
  const redis = getRedisClient()
  await redis.publish(`user:${playerId}:events`, JSON.stringify({ type: 'generation_started', instanceId, jobId: String(job.id) }))

  const vectorPrefetch = env.OVERLAP_PREFETCH === 'on' && earlyEmbedding ? startVectorPrefetch({
    priorTurnId: job.data.priorTurnId, isContinuation, worldAction,
    inputs: {
      queryText: ragQueryTextFor({ isContinuation, userMessage }),
      maxLoreResults: dispatchedSession.max_lore_results || 10,
      maxMemoryResults: dispatchedSession.max_context_memories || 25,
      templateId: String(dispatchedSession.template_id), instanceId,
      timelineId: dispatchedSession.current_time_anchor?.timeline_id || 'main',
    },
    embedding: earlyEmbedding,
  }) : undefined

  // Only the live check and input-only speculation precede this gate.
  // In particular, dispatch's session can predate the prior tail's cache write.
  const priorTurnWaitMs = await waitForPriorGeneration(
    redis, generationLockKey(playerId, instanceId), String(job.id), job.data.priorTurnId,
  )
  let session = dispatchedSession
  if (job.data.priorTurnId) {
    await redis.del(`session:${instanceId}`)
    session = await instanceService.loadSession(instanceId, playerId)
  }

  // A journey can take only established characters physically in the last
  // settled scene. The UI applies the same rule, but this server-side gate is
  // authoritative: a raw presence label may be a capitalized place, and the
  // global codex must not become a teleport/summon menu through a crafted or
  // stale client payload.
  if (confirmedWorldAction?.kind === 'travel' && confirmedWorldAction.companions.length) {
    try {
      const instanceObjectId = parseObjectId(instanceId)
      const [latest, cards, locations] = await Promise.all([
        mongoColl.events().findOne(
          { instance_id: parseObjectId(instanceId) },
          {
            sort: { sequence: -1 },
            projection: { 'data.present_characters': 1 },
          },
        ),
        mongoColl
          .characters()
          .find({ instance_id: instanceObjectId }, { projection: { canonical_name: 1, aliases: 1, role: 1 } })
          .toArray(),
        mongoColl
          .entities()
          .find(
            {
              instance_id: instanceObjectId,
              type: 'location',
              status: { $ne: 'archived' },
            },
            { projection: { name_normalized: 1, aliases: 1 } },
          )
          .toArray(),
      ])
      const present = Array.isArray(latest?.data?.present_characters)
        ? latest.data.present_characters.filter((name: unknown): name is string => typeof name === 'string')
        : []
      const presentKeys = new Set(present.map(travelPresenceKey).filter(Boolean))
      const characterKeys = new Set<string>()
      for (const card of cards) {
        if (
          String(card.role || '')
            .trim()
            .toLowerCase() === 'location'
        )
          continue
        characterKeys.add(travelPresenceKey(card.canonical_name))
        for (const alias of card.aliases || []) characterKeys.add(travelPresenceKey(alias))
      }
      const locationKeys = new Set<string>()
      for (const location of locations) {
        locationKeys.add(travelPresenceKey(location.name_normalized))
        for (const alias of location.aliases || []) locationKeys.add(travelPresenceKey(alias))
      }
      const companions = confirmedWorldAction.companions.filter(
        (name) =>
          presentKeys.has(travelPresenceKey(name)) &&
          characterKeys.has(travelPresenceKey(name)) &&
          !locationKeys.has(travelPresenceKey(name)),
      )
      if (companions.length !== confirmedWorldAction.companions.length) {
        log.warn('travel.absent_companions_removed', {
          jobId: job.id,
          instanceId,
          requested: confirmedWorldAction.companions,
          allowed: companions,
        })
        confirmedWorldAction = { ...confirmedWorldAction, companions }
      }
    } catch (err) {
      // Fail closed: a travel still works solo, but a database read failure must
      // never turn an unknown presence set into permission to bring anyone.
      log.warn('travel.presence_check_failed', {
        jobId: job.id,
        instanceId,
        error: (err as Error).message,
      })
      confirmedWorldAction = { ...confirmedWorldAction, companions: [] }
    }
  }

  // A continue with a time span becomes a calendar tick: story time advances.
  const timeAdvanceLabel: string | undefined =
    isContinuation && timeAdvance ? TIME_ADVANCE_LABELS[String(timeAdvance)] : undefined

  // On a "continue" turn the player says nothing — the world advances on its
  // own. We feed the model a directive (but store no player input on the event).
  const actionNarration = worldActionNarration(confirmedWorldAction)
  // A world action's query text is its narration, which exists only after the
  // travel party has been validated above — start it here, still before the
  // fence and the recent-events read. Same expression the packet is given below,
  // through the same helper, so the two can never disagree.
  if (!isContinuation) {
    startQueryEmbedding(ragQueryTextFor({ isContinuation, userMessage: actionNarration || userMessage }))
  }
  // Everything this turn derives from the player's own words lives in ONE pure
  // helper (§4 of reply-language.md). The post-stream half calls it again with
  // the hidden English copy, so the two readings can never disagree about where
  // the player went or what they committed to. An English turn passes the same
  // text twice and gets exactly the values that used to be computed inline here.
  const priorPending = pendingFromSession(session)
  const nativePlayerText = isContinuation ? '' : actionNarration || userMessage
  const worldActionPrompt = confirmedWorldAction ? worldActionDirective(confirmedWorldAction) : undefined
  const playerTurn = readPlayerTurn({
    playerText: nativePlayerText,
    isContinuation,
    worldAction: confirmedWorldAction,
    actionNarration,
    worldActionDirective: worldActionPrompt,
    priorPending,
    cursorName: (session as { current_location?: { name?: string } }).current_location?.name || null,
  })
  let parsedPlayerInput = playerTurn.parsed
  // The player's NATIVE turn, as today: the choice pass and the stored event
  // keep it even when the deterministic reading used a tapped chip's English.
  const nativePlayerInputRaw = playerTurn.parsed.raw
  let explicitPhysicalDestination = playerTurn.explicitPhysicalDestination
  let playerSceneTransition = playerTurn.playerSceneTransition
  let playerForcesFreshCast = playerTurn.playerForcesFreshCast
  let promptUserMessage = playerTurn.promptUserMessage
  // World actions are structured control-plane commands, not chat authored by
  // the player. Keep their canonical payload on `data.world_action` and their
  // result in the travel/kinship ledgers; never persist the synthetic
  // `*I travel to …*` helper as a player message.
  const storedPlayerInput = isContinuation || confirmedWorldAction ? '' : userMessage
  const storedPlayerSpokenInput = confirmedWorldAction ? '' : playerTurn.narratorParsed.spoken
  const storedPlayerNarrationFacts = confirmedWorldAction ? [] : playerTurn.narratorParsed.narrationFacts
  const classifyText = isContinuation ? '' : actionNarration || userMessage

  // The turn lock's TTL is kept alive by the worker-level heartbeat (see
  // worker/index.ts); we only need to release it explicitly on success below.
  const lockKey = generationLockKey(playerId, instanceId)
  const instanceOid = parseObjectId(instanceId)
  const playerOid = parseObjectId(playerId)
  const extractorRaw = createExtractorRawSink()

  // The language check started at pickup. A failed call changes nothing and
  // never counts as a check; the guard keeps an explicit player choice winning.
  let replyLanguageApplied = false
  let replyLanguageWrite: Promise<void> = Promise.resolve()

  // The session changes at once, so a result that beat the prompt costs it no
  // database wait; the write is joined before the session is saved.
  const applyReplyLanguageResult = async (result: ReplyLanguageCheckResult | null) => {
    if (replyLanguageApplied) return
    replyLanguageApplied = true
    if (!result) return
    const before = {
      reply_language: session.reply_language,
      reply_language_source: session.reply_language_source,
    }
    const checks = Number(session.reply_language_checks) || 0
    const next = decideReplyLanguage({
      result,
      checks,
      replyLanguage: effectiveReplyLanguage(session.reply_language)?.code,
    })
    session.reply_language_checks = checks + 1
    if (!next) {
      await mongoColl.worldInstances().updateOne({ _id: instanceOid }, { $inc: { reply_language_checks: 1 } })
      return
    }
    session.reply_language = next.code
    session.reply_language_source = 'writing'
    const writtenCode = next.code ?? 'en'
    try {
      const guarded = await mongoColl.worldInstances().updateOne(
        { _id: instanceOid, reply_language_source: { $ne: 'player' } },
        {
          $inc: { reply_language_checks: 1 },
          $set: { reply_language_source: 'writing', ...(next.code ? { reply_language: next.code } : {}) },
          ...(next.code ? {} : { $unset: { reply_language: '' } }),
        },
      )
      if (guarded.matchedCount > 0) {
        // The account remembers the last language a save of theirs settled in
        // by writing; the next save starts there. Never awaited before the prompt.
        // Its own failure must not undo the save's language, which is already stored.
        await mongoColl
          .users()
          .updateOne({ _id: playerOid }, { $set: { 'preferences.reply_language_written': writtenCode } })
          .catch(() => {})
        return
      }
      // The player chose a language while this turn ran: their choice stands.
      const saved = await mongoColl.worldInstances().findOne(
        { _id: instanceOid },
        { projection: { reply_language: 1, reply_language_source: 1 } },
      )
      session.reply_language = effectiveReplyLanguage(saved?.reply_language)?.code
      session.reply_language_source = saved?.reply_language_source
    } catch (err) {
      Object.assign(session, before)
      throw err
    }
  }

  // Started during context assembly, never awaited before buildPrompt/stream.
  // If it settles in the existing context window, the current narrator can use
  // it; otherwise it becomes continuity for the next turn after this prose has
  // safely streamed. It can never reject or replace a visible response.
  let interactionSignalPromise: Promise<PlayerInteractionSignalDoc[]> | null = null
  let settledInteractionSignals: PlayerInteractionSignalDoc[] = []
  let interactionSignalSettled = false

  // Both of these depend only on the instance, not on the packet, but are used
  // just after it — so they run alongside context assembly instead of queueing
  // behind it. Same `.catch` fallbacks; awaited only where they are read.
  const allKnownPlacesPromise = entityGraphService
    .listKnownLocations(instanceId, 30)
    .catch(() => [] as { name: string; aliases: string[]; entityId?: string; lastSeenSequence?: number; parentId?: string | null; placeKind?: string | null }[])
  const graphPeoplePromise = entityGraphService.listCharacterLastPlaces(instanceId).catch(() => [])
  // pt/es: the place names the Places tab shows, read from the same cache and
  // started now so the prompt never waits on it; misses fill for the next turn.
  const placeNamesPromise = allKnownPlacesPromise
    .then((places) => placeNameGlossary(instanceId, effectiveReplyLanguage(session.reply_language), places.map((place) => place.name)))
    .catch(() => [] as Array<{ name: string; shown: string }>)

  // ── FENCE ───────────────────────────────────────────────────────────────
  // Healthy in-flight extraction never holds up the narrator. Repair missing
  // work in the background; the projection tail enforces sequence ordering.
  const fenceStartedAt = Date.now()
  await fenceOnPriorProjection({ instanceId, playerId }, projectCharacterEvent)
  const fenceMs = Date.now() - fenceStartedAt

  // Explicit context packet, assembled here in the worker so RETRIEVAL RUNS
  // BEFORE CODEX SELECTION: cards pin both for names in the player's input and
  // for characters the retrieved memories are about (indirect references).
  const packet = await buildContextPacket({
    vectorPrefetch,
    instanceId,
    playerId,
    session,
    userMessage: actionNarration || userMessage,
    isContinuation,
    onActiveCastReady: ({ characterCodex, currentSequence, presentNames, recentTurns }) => {
      if (isContinuation || confirmedWorldAction || interactionSignalPromise) return
      const candidates = activeCastInteractionCandidates(characterCodex, presentNames)
      interactionSignalPromise = extractPlayerInteractionSignals({
        playerInput: storedPlayerInput,
        candidates,
        sequence: currentSequence + 1,
        recentTurns,
        onRaw: extractorRaw.capture('player_interaction'),
      }).then((signals) => {
        settledInteractionSignals = signals
        interactionSignalSettled = true
        return signals
      })
    },
  })
  const packetReturnedAt = Date.now()
  const contextLatencyMs = packetReturnedAt - workerStartedAt
  const {
    recentEvents,
    characterCodex,
    loreTexts,
    memoryTexts,
    openThreads,
    currentTimeAnchor,
    timeContext,
    currentLocation,
    locationContext: packetLocationContext,
  } = packet

  // The chip test needs the packet's newest event. A tapped chip started a
  // check at pickup like any typed line; discard its answer and its count.
  if (replyLanguageCheck.started) {
    const newestEvent = recentEvents[recentEvents.length - 1]
    const offered = Array.isArray(newestEvent?.data?.choices)
      ? newestEvent.data.choices.map((choice: any) => ({ send: choice?.send, label: choice?.label }))
      : []
    if (replyLanguageCheck.isOfferedChip(offered)) replyLanguageCheck.discard()
  }
  const allKnownPlaces = await allKnownPlacesPromise
  const knownPlaces = mergeSceneHistoryIntoPlaces(
    allKnownPlaces.filter((place) => isSafeWitnessLocationCandidate(place.name)),
    recentEvents.map((event: any) => ({
      name: event.location_anchor?.name || event.data?.location_anchor?.name || null,
      entityId: event.location_anchor?.entity_id
        ? idString(event.location_anchor.entity_id)
        : event.data?.location_anchor?.entity_id
          ? idString(event.data.location_anchor.entity_id)
          : null,
      sequence: Number(event.sequence || 0),
      playerInput: playerTextOf(event, event.userMessage),
    })),
  )
  const graphPeople = await graphPeoplePromise
  const scenePresence = recentEvents.map((event: any) => ({
    locationName: event.location_anchor?.name || event.data?.location_anchor?.name || null,
    locationEntityId: event.location_anchor?.entity_id
      ? idString(event.location_anchor.entity_id)
      : event.data?.location_anchor?.entity_id
        ? idString(event.data.location_anchor.entity_id)
        : null,
    present: (Array.isArray(event.data?.present_characters) ? event.data.present_characters : []).map((entry: any) =>
      typeof entry === 'string' ? entry : String(entry?.name || ''),
    ).filter(Boolean),
  }))
  const rosterPeople = [
    ...graphPeople,
    ...((characterCodex as any[]) || []).map((card) => ({
      name: String(card.canonical_name || ''),
      aliases: (card.aliases || []) as string[],
    })),
    ...scenePresence.flatMap((scene) => scene.present.map((name: string) => ({ name, aliases: [] as string[] }))),
  ].filter((person) => person.name)
  const personPlaces = mergePersonPlaces(graphPeople, lastPlacesFromPresence(rosterPeople, scenePresence))
  const playerName = viewpointOwnerName({
    isSentient: !!session.is_sentient,
    protagonistCardName: (characterCodex as any[]).find((c) => c.is_protagonist)?.canonical_name,
    personaName: session.persona_snapshot?.name,
    templateProtagonistName: session.protagonist?.name,
  })
  // The map reading: same inputs the helper was given above, so the two halves
  // of the turn can never disagree about where the player meant to go.
  const travelPlaces = knownPlaces.map((place) => ({
    name: place.name,
    aliases: place.aliases,
    entityId: place.entityId || null,
    lastSeenSequence: place.lastSeenSequence,
    mentionCount: place.mentionCount,
    parentId: place.parentId ?? null,
    placeKind: place.placeKind ?? null,
  }))
  const readTravel = (playerInput: string) =>
    decideTravelIntent({
      playerInput,
      isContinuation,
      cursorName: currentLocation?.name || null,
      cursorEntityId: currentLocation?.entity_id ? idString(currentLocation.entity_id) : null,
      knownPlaces: travelPlaces,
      personPlaces,
      pending: priorPending,
      playerName,
    })
  const readTurn = (playerText: string, travel?: ReturnType<typeof readTravel>) =>
    readPlayerTurn({
      playerText,
      narratorText: nativePlayerText,
      isContinuation,
      worldAction: confirmedWorldAction,
      actionNarration,
      worldActionDirective: worldActionPrompt,
      priorPending,
      // The pre-packet directive reads the cached session cursor; the map's own
      // directive reads the packet cursor. Same two values the inline code read.
      cursorName: (session as { current_location?: { name?: string } }).current_location?.name || null,
      travelCursorName: currentLocation?.name || null,
      ...(travel ? { travel } : {}),
    })

  // §2: a tapped chip whose English is stored is known the moment the packet is
  // in, and its English is what the deterministic reading must use — a tapped
  // "go to the market" has to move the player the way the English says. What
  // the narrator is shown as the player's words, and what is stored, stay native.
  const knownPlayerEnglish =
    (effectiveReplyLanguage(session.reply_language) !== undefined) && !isContinuation && !confirmedWorldAction
      ? offeredChipEnglish(userMessage, recentEvents[recentEvents.length - 1])
      : undefined
  const readingText = knownPlayerEnglish !== undefined ? knownPlayerEnglish : nativePlayerText
  let travel = readTravel(readTurn(readingText).parsed.raw)
  // The cursor is held on an intent because the narrator was told not to arrive.
  // On a non-English turn the English reading only exists after the stream, so
  // the hold follows what the narrator was actually told: holding against prose
  // that already arrived would leave the map behind the story.
  const narratorToldToStay = travel.kind === 'intent'
  const settledTurn = readTurn(readingText, travel)
  parsedPlayerInput = settledTurn.parsed
  explicitPhysicalDestination = settledTurn.explicitPhysicalDestination
  playerSceneTransition = settledTurn.playerSceneTransition
  playerForcesFreshCast = settledTurn.playerForcesFreshCast
  promptUserMessage = settledTurn.promptUserMessage
  const locationContext =
    priorPending?.name && travel.kind !== 'arrival' && travel.kind !== 'owned_leave'
      ? `${packetLocationContext || ''}
${
  effectiveReplyLanguage(session.reply_language) !== undefined && knownPlayerEnglish === undefined
    // Native words give no travel reading, so "I go in" would be told to stay.
    ? `Earlier the player meant to go to ${priorPending.name}. If their words this turn take them there, narrate the arrival. Otherwise stay at the current place and do not bring people from there into this scene.`
    : `The player intends to go to ${priorPending.name} but has not arrived. Stay at the current place. Do not narrate arrival there. Do not bring people from that destination into this scene.`
}`.trim()
      : packetLocationContext
  const activeSummary = packet.sceneSummary
  const nextSequence = packet.currentSequence + 1
  setLLMTraceSequence(nextSequence)

  // Fate seeding: on a calendar tick, the highest-importance open thread may
  // come due — but only past the cooldown, so the world doesn't feel like a
  // debt collector opening every time skip with an old promise.
  let fateThread: string | undefined
  if ((timeAdvanceLabel || actionTimeAdvanceLabel) && openThreads.length > 0) {
    try {
      const inst = await mongoColl
        .worldInstances()
        .findOne({ _id: instanceOid }, { projection: { 'meta.last_fate_seed_sequence': 1 } })
      const lastSeed = inst?.meta?.last_fate_seed_sequence || 0
      if (nextSequence - lastSeed >= FATE_SEED_COOLDOWN_TURNS) {
        fateThread = openThreads[0]
      }
    } catch {
      // Seeding is an enhancement; the tick proceeds without it.
    }
  }

  const tickDirective = timeAdvanceLabel
    ? `[TIME ADVANCES: ${timeAdvanceLabel} pass(es) in the story. Narrate this span as a flowing interlude, then land on a concrete new beat.
- Show what changed across the span: characters pursued their own lives, recent events settled into consequences, the world moved without the player.
- Stay grounded in established canon, current world state, and active flags. Do not invent major new characters, locations, or lore.
- End IN SCENE on a specific moment — an arrival, an encounter, a discovery, a change — that naturally invites the player's next move. Do not ask the player what they do.${
        fateThread
          ? `\n- During this span, an unresolved matter comes due. Weave its consequence into the new beat naturally and concretely (do not resolve it on the player's behalf): ${fateThread}`
          : ''
      }]`
    : undefined

  // Prompt/choice construction is route-independent (always plain prose).
  // Decide only after it is built to give the input-only check all prep headroom.
  // Choices are deliberately NOT authored in a prose-model tail. Different
  // narrators treat markdown/quotes inconsistently, which can mix the chip
  // heading with its prefilled value. The structured choice pass below is now
  // authoritative and receives a bounded equivalent of the narrator's story
  // context, so it stays grounded without depending on tail syntax.
  // The save's first typed turn waits at the prompt for the answer, at most
  // 700 ms counted from where prep ended; a settled answer is used at once and
  // every later turn never waits. An answer that misses the prompt applies to
  // the next turn after this prose has streamed.
  const replyLanguagePrepEndedAt = Date.now()
  if (replyLanguageCheck.started) await replyLanguageCheck.waitAtPrompt(replyLanguagePrepEndedAt)
  if (replyLanguageCheck.settled() && !replyLanguageCheck.discarded() && !replyLanguageApplied) {
    replyLanguageWrite = applyReplyLanguageResult(replyLanguageCheck.result()).catch(() => {})
  }
  const turnReplyLanguage = effectiveReplyLanguage(session.reply_language)

  const promptStartedAt = Date.now()
  // The protagonist card is the choice pass's anchor too: find it once, from the
  // codex the packet already returned. In a GM world (not sentient) that card
  // IS the player's character, so neither prompt gets a gender line; a sentient
  // world's locked protagonist never suppresses it, and a persona still wins.
  const protagonistCard = (characterCodex as any[]).find((c) => c.is_protagonist)
  const turnPlayerGender = storyPlayerGender(
    session.player_gender ?? 'unknown',
    protagonistCard,
    !!session.persona_snapshot,
    !!session.is_sentient,
  )
  const placeNames = turnReplyLanguage ? await placeNamesPromise : []
  const prompt = buildPrompt({
    seedPrompt: session.seed_prompt,
    isSentient: session.is_sentient,
    worldState: session.world_state,
    activeFlags: session.active_flags,
    globalLore: session.global_lore,
    retrievedLore: loreTexts,
    retrievedMemories: memoryTexts,
    openThreads,
    sceneSummary: activeSummary,
    relevantSummaries: packet.relevantSummaries,
    relationshipFacts: packet.relationshipFacts,
    positionFacts: packet.positionFacts,
    sceneStateText: renderSceneStateForPrompt(packet.sceneState),
    companionFacts: packet.companionFacts,
    recentEvents,
    currentInteractionSignals: interactionSignalSettled ? settledInteractionSignals : [],
    userMessage: tickDirective ?? promptUserMessage,
    // What the narrator is shown as the player's own words stays native, even
    // when the deterministic reading above was made from a tapped chip's English.
    userSpokenInput: settledTurn.narratorParsed.spoken,
    userNarrationFacts: settledTurn.narratorParsed.narrationFacts,
    isContinuation,
    maxTokens: MAX_CONTEXT_TOKENS,
    narrationPov: session.narration_pov,
    chatMode: session.mode,
    narrativeStyle: session.narrative_style,
    narrationTone: session.narration_tone,
    toneExampleSeed: instanceId,
    styleNotes: session.style_notes,
    playerPersona: session.persona_snapshot || null,
    // A session cached before this field existed reads as unknown rather than
    // silent: the narrator still gets the neutral rule for this turn — unless
    // the save's protagonist is the character the player authored.
    playerGender: turnPlayerGender,
    messageLength: session.message_length,
    characterCodex,
    deceasedCharacterNames: packet.deceasedCharacterNames,
    timeContext,
    locationContext,
    focusCharacterName: (() => {
      const focusedId = session.focus_character_id
      if (!focusedId) return undefined
      const focused = (characterCodex as any[]).find((c) => idString(c._id) === focusedId)
      return focused?.canonical_name
    })(),
    // Always request plain prose: it lets us stream tokens to the player as they
    // arrive (low TTFT), and uncensored models can't do the JSON envelope anyway.
    // Structured fields (stats/flags/scene tag) are derived in a cheap pass below.
    proseOnly: true,
    emitChoices: false,
    replyLanguage: turnReplyLanguage,
    ...(placeNames.length ? { placeNames } : {}),
  })
  // Packet return to prompt start is the only prep time between the two phases
  // that is not already staged by the packet itself.
  const prepStages = buildPrepStages({
    live_check: liveCheckMs,
    prior_turn_wait: priorTurnWaitMs,
    fence: fenceMs,
    ...packet.prepStages,
    post_packet: promptStartedAt - packetReturnedAt,
  })

  const choicePlayerName = session.is_sentient
    ? session.persona_snapshot?.name || null
    : (characterCodex as any[]).find((card) => card?.is_protagonist)?.canonical_name || session.protagonist?.name || null
  const choiceDecisionContext = buildChoiceDecisionContext({
    isSentient: !!session.is_sentient,
    playerName: choicePlayerName,
    playerInput: confirmedWorldAction ? actionNarration : isContinuation ? 'Continue the current scene.' : nativePlayerInputRaw,
    locationContext,
    timeContext,
    worldState: session.world_state || {},
    activeFlags: session.active_flags || {},
    characterCodex: characterCodex as any[],
    loreTexts,
    memoryTexts,
    openThreads,
    sceneSummary: activeSummary,
    relevantSummaries: packet.relevantSummaries,
    relationshipFacts: packet.relationshipFacts,
    positionFacts: packet.positionFacts,
    sceneStateText: renderSceneStateForPrompt(packet.sceneState),
    companionFacts: packet.companionFacts,
    recentEvents,
    // Read through `witnessOf` at the call site (§4, §6): an English save gets
    // the authored opening's own prose, a player-made non-English opening its
    // English copy. The builder only ever sees the resulting string.
    authoredOpening: authoredOpeningForChoice(recentEvents),
  })
  const choiceContextTokens = countTokens(choiceDecisionContext)

  // Stream the narrative token-by-token so the player sees words within ~1s
  // instead of waiting for the full completion. Deltas ride the same Redis
  // pub/sub channel that the API forwards to the player's WebSocket.
  const channel = `user:${playerId}:events`
  const genStart = Date.now()
  // `end_to_end_ttft_ms` runs from the player's message to the first token, but
  // `context_latency_ms` covers only the packet and `ttft_ms` only the host's
  // wait. These are the intervals that used to leak between them. `prompt_build`
  // contains `post_packet`: prep_stages answers where PREP went, this answers
  // what ran between the socket and the narrator.
  const preNarratorStages = buildPreNarratorStages({
    dispatch: Math.max(0, enqueuedAt - requestStartedAt),
    queue_wait: Math.max(0, jobStartedAt - enqueuedAt),
    job_setup: Math.max(0, liveCheckStartedAt - jobStartedAt),
    prompt_build: Math.max(0, genStart - packetReturnedAt),
  })
  let ttftMs = 0
  let firstTokenAt = 0
  let lastTokenAt = 0
  // When the narrator emits its own choices, strip the trailing CHOICES block out
  // of the player-facing delta stream so the marker/choices never render as prose.
  // Always filter choice-protocol syntax, even when narrator-owned choices are
  // disabled. A model may still hallucinate an old `==CHOICES==` menu; those
  // rows are never player-facing prose and must not duplicate the app chips.
  const choiceFilter = makeChoiceTailFilter()
  const proseFilter = makeProseStreamFilter()
  let visibleAttemptMarked = false
  const markVisibleAttempt = () => {
    if (visibleAttemptMarked) return
    visibleAttemptMarked = true
    // Once a player has received prose, a BullMQ retry would generate a second
    // incompatible answer for the same turn. `discard` is local to this active
    // job and stops BullMQ from scheduling that replacement on a later tail
    // failure. The data marker lets the worker's failure observer suppress its
    // generic reset notification as well.
    job.discard()
    job.data.visibleStreamStarted = true
    void job.updateData(job.data).catch((err) => {
      log.warn('generation.visible_stream_marker_failed', {
        jobId: job.id,
        instanceId,
        error: (err as Error).message,
      })
    })
  }
  const publishDelta = (delta: string) => {
    if (!delta) return
    redis.publish(channel, JSON.stringify({ type: 'generation_delta', instanceId, jobId: String(job.id), delta }))
  }
  let streamedVisibleProse = ''
  const publishVisibleDelta = (delta: string) => {
    const visibleDelta = choiceFilter.push(delta)
    if (visibleDelta) {
      markVisibleAttempt()
      streamedVisibleProse += visibleDelta
      publishDelta(visibleDelta)
    }
    // A destination-bound turn is still provisional until the completed prose
    // passes the destination-commitment guard below. Do not show a settled end
    // state (or enable its choices) only to reset it milliseconds later.
    if (choiceFilter.inTail() && !explicitPhysicalDestination) {
      publishStreamEnd(choiceFilter.prose())
    }
  }
  // The visible stream ends — and the typing indicator stops — when this fires. We
  // send it the INSTANT the choices sentinel is seen (the story prose is complete
  // there), not after the model finishes writing the hidden choices tail. Guarded
  // so it's published exactly once.
  let streamEnded = false
  let streamEndPublish: Promise<void> | undefined
  const publishStreamEnd = (narrative: string) => {
    if (streamEnded) return
    streamEnded = true
    streamEndPublish = markGenerationStreamEnd(
      redis, lockKey, String(job.id), channel,
      JSON.stringify({
        type: 'generation_stream_end',
        instanceId,
        jobId: String(job.id),
        narrative: narrative.trim(),
      }),
    )
    // Awaited at the end of narration; attach a handler now for early failures.
    void streamEndPublish.catch(() => {})
  }
  // Reset only when no usable prose ever reached the player. Once a turn has
  // visibly started, its output is an interaction contract: quality and length
  // misses become prompt feedback for future turns, never a mid-stream restart.
  let resetPublished = false
  const publishGenerationReset = async () => {
    if (resetPublished) return
    resetPublished = true
    try {
      await redis.publish(channel, JSON.stringify({ type: 'generation_reset', instanceId, jobId: String(job.id) }))
    } catch (resetErr) {
      log.warn('generation.reset_publish_failed', {
        jobId: job.id,
        instanceId,
        error: (resetErr as Error).message,
      })
    }
  }

  let streamFailure: unknown = null
  let fallbackAttempts: Array<{ from: string; to: string }> = []
  let narrationRoute: { provider?: string; hedged: boolean; hedgeWinner?: 'primary' | 'hedge' } = { hedged: false }
  // The fallback lexicon is English vocabulary, so it scores native Portuguese
  // and Spanish at zero: a non-English save holds routing a little longer for the
  // router's own answer instead of losing the turn to that zero. English saves
  // take the byte-identical path with no wait.
  if (turnReplyLanguage) await intentRouter.waitSinceStart(env.NSFW_SAME_TURN_ROUTER_NON_EN_WAIT_MS)
  const routingDecidedAt = Date.now()
  const { trace: sameTurnRouterTrace, routerSettled, sceneClassification,
    currentTurnScore, borderlineForIntent } = decideIntentRoute({
    router: intentRouter, capable: !!session.is_nsfw_capable,
    enabled: !!userNsfwEnabled, mode: session.mode, text: classifyText, recentEvents,
    language: turnReplyLanguage?.code,
  })
  const intentRouterLogFields = {
    same_turn_router: sameTurnRouterTrace,
    routing_decided_at: new Date(routingDecidedAt),
    pickup_to_routing_ms: routingDecidedAt - jobStartedAt,
  }
  const isNsfwTurn = sceneClassification === 'nsfw'
  // Only the adult narrator gets the adult rule, so a normal turn's prompt is unchanged.
  const narrationPrompt = isNsfwTurn
    ? withAdultRule(prompt, soloAdultRule({
      characterName: session.is_sentient ? protagonistCard?.canonical_name : undefined, playerGender: turnPlayerGender,
      // This turn counts too when it is itself a Continue.
      continueRun: isContinuation ? continueRun(recentEvents) + 1 : 0,
    }))
    : prompt
  let modelId = isNsfwTurn
    ? session.model_preferences?.narration_nsfw || AI_MODELS.narrationNsfw
    : session.model_preferences?.narration_sfw || AI_MODELS.narrationSfw
  const requestedModelId = modelId
  const narrationFallbackModels = isNsfwTurn
    ? AI_MODELS.narrationNsfwFallbacks
    : AI_MODELS.narrationSfwFallbacks
  try {
    const narration = await callLLMStreamWithFallback(
      {
        model: modelId,
        purpose: 'narration',
        messages: narrationPrompt.messages,
        promptSections: narrationPrompt.sections,
        promptParts: narrationPrompt.parts,
        temperature: narrationTemperature(modelId),
        maxTokens: lengthMaxTokens(session.message_length),
        sessionId: instanceId,
      },
      narrationFallbackModels,
      (chunk) => {
        // First streamed delta = the latency the player actually feels.
        if (ttftMs === 0) {
          firstTokenAt = Date.now()
          ttftMs = firstTokenAt - genStart
        }
        lastTokenAt = Date.now()
        publishVisibleDelta(proseFilter.push(chunk))
        // Once the sentinel arrives, all prose is in and the rest is hidden choices —
        // close the visible stream now so the indicator doesn't hang through them.
      },
      ({ from, to, error }) => {
        // This happens only before any prose was published. The client keeps its
        // existing loading state, so the reroute is invisible to the player.
        log.warn('generation.model_rate_limited_fallback', {
          jobId: job.id,
          instanceId,
          from,
          to,
          // A single-host model cannot fail over inside OpenRouter, so a 5xx, a
          // timeout or a dropped connection reroutes the turn like a 429 does.
          reason: isHostFailureError(error) && !isRateLimitError(error) ? 'host_failed' : 'rate_limited',
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
    modelId = narration.model
    fallbackAttempts = narration.fallbackAttempts
    narrationRoute = { provider: narration.provider, hedged: narration.hedged, hedgeWinner: narration.hedgeWinner }
  } catch (err) {
    streamFailure = err
  }
  // Flush a JSON-envelope recovery (normally empty) before flushing the choice
  // filter's held-back sentinel tail.
  publishVisibleDelta(proseFilter.end())
  if (proseFilter.malformedNarrativeEnvelope()) {
    // The filter withheld a broken legacy JSON envelope. Reset the provisional
    // bubble and retry this turn; protocol text must never become playable prose.
    await publishGenerationReset()
    throw new Error('LLM stream ended with a malformed narrative envelope')
  }
  // Flush the small held-back tail (kept so a partial sentinel never flashes).
  publishDelta(choiceFilter.end())
  // The prose the player saw — with the choices tail removed when present.
  const prose = choiceFilter.prose()
  if (streamFailure && !prose.trim()) {
    await publishGenerationReset()
    throw streamFailure
  }
  if (streamFailure) {
    log.warn('generation.provider_interrupted_after_visible_prose', {
      jobId: job.id,
      instanceId,
      visibleCharacters: streamedVisibleProse.length,
      error: (streamFailure as Error).message,
    })
  }
  // The last streamed token, not the end of the turn: everything after this
  // (persistence, post-stream extraction) is the tail the composer waits on.
  const streamEndedAt = Date.now()
  // A check that missed the prompt is applied after the prose has streamed, in
  // parallel with extraction, before the end-of-turn session is written so the
  // cached session carries the new language. A discarded chip never counts.
  // It can never fail the turn.
  const replyLanguageApply =
    replyLanguageCheck.started && !replyLanguageApplied && !replyLanguageCheck.discarded()
      ? replyLanguageCheck.promise
          .then((result) => applyReplyLanguageResult(result))
          .catch(() => {})
      : replyLanguageWrite
  const latencyMs = streamEndedAt - genStart
  const streamMs = firstTokenAt > 0 ? streamEndedAt - firstTokenAt : 0
  const endToEndTtftMs = firstTokenAt > 0 ? firstTokenAt - requestStartedAt : 0

  log.info('generation.stream', {
    jobId: job.id,
    instanceId,
    // This is the player-facing streaming narrator. Hygiene uses the stable
    // metadata model later, off the TTFT path, and is reported separately so
    // operational logs cannot make a DeepSeek narration look like gpt-4o-mini.
    model: modelId,
    requestedModel: requestedModelId,
    fallbackAttempts,
    hygieneModel: AI_MODELS.metadata,
    contextLatencyMs,
    queueWaitMs,
    ttftMs,
    endToEndTtftMs,
    latencyMs,
    choiceContextTokens,
  })

  // Guard: choices_ready is published AT MOST ONCE per turn. Do not publish
  // narrator-tail choices until the full structural + grounding audit has run:
  // showing a fast malformed chip and silently replacing it later is worse UX
  // than a brief post-prose preparation state.
  let choicesReadySent = false
  // When the buttons reached the player, for the turn log's `choices_ready_ms`.
  let choicesReadyAt = 0

  // A tap sends the button's own `send` text, so judging each button now means the
  // next turn usually finds its answer already in the cache instead of waiting on
  // a model call. Fired after the buttons are published, never awaited on the
  // turn, gated exactly like the router (adult-capable, player opted in, not the
  // authored adult mode), and every error is swallowed.
  const precomputeChoices = (offered: Array<{ send?: string }> | undefined) => {
    if (env.NSFW_INTENT_CACHE !== 'on') return
    if (!session.is_nsfw_capable || !userNsfwEnabled || session.mode === NSFW_MODE) return
    for (const choice of offered ?? []) {
      const send = choice?.send
      if (typeof send !== 'string' || send.trim().length === 0) continue
      void judgeSexualIntent(send)
        .then((answer) => answer === undefined
          ? undefined
          : cacheIntent(redis, intentCacheKey(playerId, instanceId, send), answer, 1800))
        .catch(() => {})
    }
  }

  // RAW witness prose: what the model actually generated. All world-state
  // extractors (metadata, choice grounding, codex, kinship, memory) witness
  // THIS. If a provider stopped in a
  // dangling final clause, discard only that clause first — it contains no
  // complete fact and must never enter canonical history.
  let rawNarrative = prose.trim()

  if (explicitPhysicalDestination && !narrativeHonorsDestination(rawNarrative, explicitPhysicalDestination)) {
    log.warn('generation.destination_not_named', {
      jobId: job.id,
      instanceId,
      destination: explicitPhysicalDestination,
      // Compact only for diagnostics; prose remains the streamed story, never a
      // post-hoc retry trigger.
      narrativeCharacters: rawNarrative.length,
    })
  }

  const characterNames = (characterCodex || []).map((c: any) => c.canonical_name)
  const playerAddressMode = session.is_sentient
    ? 'you'
    : session.narration_pov === 'first'
      ? 'self'
      : 'role'
  const streamIssues = validateProseHygiene({
    narrative: rawNarrative,
    characterNames,
    messageLength: session.message_length,
    playerAddressMode,
    replyLanguage: turnReplyLanguage?.code,
  })
  const lengthIssueCodes = streamIssues
    .filter((issue) =>
      [
        'length_too_short',
        'length_too_long',
        'short_reply_overexpanded',
        'long_reply_underdeveloped',
        'too_many_paragraphs',
        'too_few_paragraphs',
      ].includes(issue.code),
    )
    .map((issue) => issue.code)
  if (lengthIssueCodes.length > 0) {
    // Length is enforced up front by the prompt + output ceiling. If a model
    // still misses it, record the miss for the next-turn reminder—never reset,
    // rewrite, or retry prose that the player is already reading.
    log.info('generation.length_target_missed', {
      jobId: job.id,
      instanceId,
      requestedLength: session.message_length,
      issues: lengthIssueCodes,
    })
  }
  if (streamIssues.some((issue) => issue.code === 'incomplete_ending')) {
    const completePrefix = completeNarrativePrefix(rawNarrative)
    if (completePrefix) {
      log.warn('generation.trailing_fragment_discarded', {
        jobId: job.id,
        instanceId,
        model: modelId,
        originalCharacters: rawNarrative.length,
        keptCharacters: completePrefix.length,
      })
      rawNarrative = completePrefix
    } else {
      // Never replace an already streamed response with a second model pass.
      // Preserve the visible prose and let the next-turn prompt correct the
      // incomplete-ending warning instead of making the reader watch it start over.
      log.warn('generation.incomplete_stream_preserved', {
        jobId: job.id,
        instanceId,
        model: modelId,
        visibleCharacters: streamedVisibleProse.length,
      })
    }
  }

  // No tail (flag off, or narrator emitted none) → close the stream after the
  // completion guard has processed it. This never swaps out visible prose for
  // a fresh generation just because it missed a quality target.
  publishStreamEnd(rawNarrative)
  await streamEndPublish

  // ── THE WITNESS (§4) ──────────────────────────────────────────────────────
  // The hidden English copy of a non-English turn, made once, straight after
  // the stream closes and BEFORE any extractor: everything below that decides
  // what happened then reads the English, and only the few native uses named in
  // the phase doc keep `nativeNarrative`. It never runs for an English save, so
  // that path takes no await, no model call and moves no value.
  const nativeNarrative = rawNarrative
  let acceptedWitness: { player: string; prose: string } | null = null
  let witnessLanguage: { code: string; name: string } | null = null
  // Stays undefined on an English turn, so its stage is absent and never a 0.
  let witnessMs: number | undefined
  // Declared here, before the copy, so a non-English turn can start the button
  // half first: none of these reads the English copy.
  // Anchor choice generation to the player's identity so the choice viewpoint
  // can't drift. GM worlds: the protagonist card IS the player's character.
  // Sentient worlds: the player is the persona talking to the locked character.
  const choiceProtagonist = session.is_sentient
    ? session.persona_snapshot?.name
      ? { name: session.persona_snapshot.name, aliases: [] }
      : null
    : protagonistCard
      ? {
          name: protagonistCard.canonical_name,
          aliases: protagonistCard.aliases || [],
        }
      : session.persona_snapshot?.name
        ? { name: session.persona_snapshot.name, aliases: [] }
        : null
  // Known cast for name normalization: the selected codex minus the PLAYER, so
  // present_characters + choice references come back as canonical names the app
  // can match exactly (instead of whatever alias/role the prose used). In GM
  // worlds the player IS the is_protagonist card, so drop it; in sentient worlds
  // the player is the (un-carded) persona and the is_protagonist card is the AI
  // character the player talks to — very much an "other", so keep it.
  const choiceRoster = (characterCodex as any[])
    .filter((c) => c.canonical_name && (session.is_sentient || !c.is_protagonist))
    .map((c) => ({
      name: c.canonical_name as string,
      aliases: (c.aliases || []) as string[],
    }))
  // Presence persists across a continuous scene: seed the extractor with whoever
  // was present at the end of the most recent main-story turn, so a character
  // still in the room but not named this passage isn't dropped to "elsewhere".
  const priorPresent: string[] = (() => {
    for (let i = (recentEvents as any[]).length - 1; i >= 0; i--) {
      const pc = (recentEvents as any[])[i]?.data?.present_characters
      if (Array.isArray(pc)) return pc.filter((n) => typeof n === 'string')
    }
    return []
  })()
  // ── TAIL CLOCK ───────────────────────────────────────────────────────────
  // The post-stream calls run concurrently, so each is timed on its own inside
  // the batch and `extraction_join` is the batch. Each call reports from its own
  // gate, inside its own lib, so a skipped call leaves no entry and never a 0 —
  // and if a lib's gate changes, its timing follows without a second copy here.
  const tailCallMs: Partial<Record<TailModelCallStage, number>> = {}
  const recordTailStage = (stage: TailModelCallStage, ms: number) => { tailCallMs[stage] = ms }
  const choiceRoute: ChoiceHedgeRoute = { hedged: false }
  let choiceFirstTokenMs: number | undefined
  let choiceModel: string | undefined
  const metaStats = statDescriptors(session.stat_definitions || session.world_state)
  const metaFlags = Object.keys(session.active_flags || {})
  // The button half's result on its own, before the split ledger join: the ledger
  // is not needed by the button audit or the publish, so the buttons must not
  // wait 2-5 s for it.
  let choicesSettled!: (result: SceneMetadata) => void
  const choicesOnly = new Promise<SceneMetadata>((r) => { choicesSettled = r })
  // Built at CALL time: an early button launch (below) reads the native values,
  // the launch after the copy reads exactly today's object.
  const buildMetaOpts = (): MetadataOpts => ({
    onChoices: (result) => choicesSettled(result),
    isSentient: session.is_sentient,
    currentLocationName: currentLocation?.name || null,
    priorPresent,
    // Open configurations entering this turn, so the witness can close the
    // ones this passage ends instead of leaving them to outlive the story.
    priorPhysical: (packet.sceneState?.physical || []).map((fact) => fact.statement),
    protagonist: choiceProtagonist,
    roster: choiceRoster,
    knownPlaces,
    playerInput: parsedPlayerInput.raw,
    // The world premise/lore, so the extractor can tell a LITERAL ghost (a real
    // spirit in a horror/fantasy world) from a FIGURATIVE one (a metaphor for an
    // overlooked person in a grounded drama) instead of reifying the metaphor
    // into a "ask her about the ghost" choice.
    worldContext: [session.seed_prompt, session.global_lore].filter(Boolean).join('\n'),
    // WHAT HAS ALREADY BEEN SUGGESTED AND PASSED OVER.
    //
    // The choice half had no memory of its own output, so a standing
    // situation kept producing the same obvious move. Measured over one live
    // 83-turn save: 323 choices, 242 distinct, and "Challenge Isolde's
    // authority" offered SIXTEEN times across the scene it belonged to. The
    // player declined it every time; the set never moved on.
    //
    // A label the player actually SENT is dropped from the list — they took
    // that path, so it is no longer an unanswered suggestion, and repeating
    // a variant of it may well be the right next move.
    recentChoiceLabels: (() => {
      const taken = new Set(
        (packet.recentEvents || [])
          .map((event: any) => normalizeEntityName(String(event?.data?.player_input || '')))
          .filter(Boolean),
      )
      return (packet.recentEvents || [])
        .slice(-6)
        .flatMap((event: any) => (event?.data?.choices || []) as any[])
        .map((choice: any) => String(choice?.label || '').trim())
        .filter((label: string) => label && !taken.has(normalizeEntityName(label)))
    })(),
    choiceContext: choiceDecisionContext,
    // First-person buttons are the player's own words, so the choice half is
    // told the same effective gender the narrator got.
    playerGender: turnPlayerGender,
    // §6: the choice half reads the NATIVE prose and native player turn; the
    // witness half and the ledger read the English copy passed as `narrative`.
    ...(turnReplyLanguage
      ? {
          choiceLanguage: {
            name: turnReplyLanguage.name,
            narrative: nativeNarrative,
            playerInput: nativePlayerInputRaw,
          },
          // Present only on the launch AFTER the copy; an early launch takes the
          // English line through `englishTurn` instead.
          ...(acceptedWitness ? { playerInputEnglish: acceptedWitness.player } : {}),
        }
      : {}),
    onRaw: (stage, raw) => extractorRaw.capture(stage)(raw),
    // Each call reports its own start-to-settle; the pair runs in parallel, so
    // measuring outside it would report the join twice. `beat_ledger` appears
    // only when the choices pass is split.
    onStage: recordTailStage,
    onChoiceHedge: () => { choiceRoute.hedged = true },
    onChoiceFirstToken: (ms, winner) => {
      choiceFirstTokenMs = ms
      choiceRoute.winner = winner
    },
    onChoiceModel: (model) => { choiceModel = model },
  })
  // The button call needs nothing the copy makes. On a non-English turn it
  // starts now and is handed the copy's two English values when they settle;
  // the ledger's player turn and the English repeat check wait for them. An
  // English turn creates neither, so its path is unchanged.
  let englishDone!: (v: { playerInput: string | null | undefined; playerInputEnglish: string | null | undefined; narrative: string }) => void
  const englishReady = turnReplyLanguage
    ? new Promise<{ playerInput: string | null | undefined; playerInputEnglish: string | null | undefined; narrative: string }>((r) => { englishDone = r })
    : undefined
  const earlyChoiceHalf = englishReady
    ? extractChoiceMetadata(englishReady.then((e) => e.narrative), metaStats, metaFlags,
        { ...buildMetaOpts(), englishTurn: englishReady.then(({ playerInput, playerInputEnglish }) => ({ playerInput, playerInputEnglish })) })
    : undefined
  if (turnReplyLanguage) {
    witnessLanguage = { code: turnReplyLanguage.code, name: turnReplyLanguage.name }
    const newestEvent = recentEvents[recentEvents.length - 1]
    const presentNow: string[] = Array.isArray(newestEvent?.data?.present_characters)
      ? newestEvent.data.present_characters.filter((n: unknown): n is string => typeof n === 'string')
      : []
    const protagonistCardName =
      (characterCodex as any[]).find((card) => card?.is_protagonist)?.canonical_name || session.protagonist?.name || null
    // §4/§7: the same glossary builder every flow uses (replay, edit, select),
    // so the copy is always given the same person and place names.
    const { people, places } = witnessGlossary({
      cards: characterCodex as any[],
      present: presentNow,
      personaName: session.persona_snapshot?.name,
      protagonistName: protagonistCardName,
      graphPeople: graphPeople.map((person) => person.name),
      places: knownPlaces,
      currentLocationName: currentLocation?.name,
    })
    const witnessStartedAt = Date.now()
    const outcome: TurnWitnessOutcome = await runTurnWitness({
      language: witnessLanguage,
      // Continue and world action: the player part is as today (empty in both),
      // so only the prose is copied.
      playerNative: storedPlayerInput,
      proseNative: nativeNarrative,
      ...(knownPlayerEnglish !== undefined ? { knownPlayerEnglish } : {}),
      ...(newestEvent ? { previous: previousTurnFor(newestEvent) } : {}),
      worldContext: [session.seed_prompt, session.global_lore].filter(Boolean).join('\n'),
      people,
      places,
      pov: session.narration_pov === 'first' ? 'first' : 'third',
      playerName,
      protagonistName: protagonistCardName,
      isSentient: !!session.is_sentient,
    })
    witnessMs = Math.max(0, Date.now() - witnessStartedAt)
    if (outcome.status === 'accepted') {
      acceptedWitness = { player: outcome.player, prose: outcome.prose }
      rawNarrative = outcome.prose
      // The values derived from the player's text move with it, through the
      // same helper, so the cursor, scene break and fresh-cast rule read the
      // English. Time labels are recomputed below from `parsedPlayerInput.raw`.
      if (!isContinuation && !confirmedWorldAction) {
        parsedPlayerInput = parsePlayerInput(outcome.player)
        travel = readTravel(parsedPlayerInput.raw)
        const englishTurn = readTurn(parsedPlayerInput.raw, travel)
        parsedPlayerInput = englishTurn.parsed
        explicitPhysicalDestination = englishTurn.explicitPhysicalDestination
        playerSceneTransition = englishTurn.playerSceneTransition
        playerForcesFreshCast = englishTurn.playerForcesFreshCast
      }
    } else if (outcome.status === 'rejected') {
      log.warn('witness.failed', {
        jobId: job.id,
        instanceId,
        sequence: nextSequence,
        reason: outcome.reason,
        attempts: outcome.attempts,
      })
      // An anomaly the way this processor records the others: ids and a reason,
      // never any of the player's text.
      void recordAnomaly({
        instanceId: instanceOid,
        playerId: playerOid,
        eventId: null,
        sequence: nextSequence,
        type: 'witness_failed',
        severity: 'warn',
        details: `${outcome.reason}:attempts=${outcome.attempts}`,
      })
    }
    // The stage's ms also goes into `tail_stages`; attempts and verdict live here.
    log.info('witness.copy', {
      jobId: job.id,
      instanceId,
      sequence: nextSequence,
      lang: witnessLanguage.code,
      status: outcome.status,
      ms: witnessMs,
      attempts: 'attempts' in outcome ? outcome.attempts : 0,
    })
    // §7: after the reply, the ENGLISH hard input guard reads the English player
    // text. A match is a note for review; it removes and blocks nothing.
    if (acceptedWitness && acceptedWitness.player.trim()) {
      const guard = screenPlayerInput(acceptedWitness.player)
      if (guard.blocked) {
        log.warn('input_guard.after_reply', {
          jobId: job.id,
          instanceId,
          sequence: nextSequence,
          category: guard.category,
        })
        void recordAnomaly({
          instanceId: instanceOid,
          playerId: playerOid,
          eventId: null,
          sequence: nextSequence,
          type: 'input_guard_after_reply',
          severity: 'warn',
          details: String(guard.category),
        })
      }
    }
  }

  // The copy has settled, so the button call that started before it gets the two
  // English values it waited for. A rejected copy leaves the line undefined and
  // the prose native — exactly what the launch after the copy used to pass.
  englishDone?.({
    playerInput: parsedPlayerInput.raw,
    playerInputEnglish: acceptedWitness?.player,
    narrative: rawNarrative,
  })

  const previousOpeningName = openingCharacterName(recentEvents || [], characterNames)
  // A live stream is an interaction contract: once prose is visible, no
  // post-stream system may silently rewrite it into a different scene. Hygiene
  // therefore audits the exact streamed witness and supplies corrections to the
  // next prompt; it does not produce a second, canonical version of this turn.
  // Replay/edit flows are unstreamed replacements and retain their dedicated
  // hygiene-repair path in memory.service.
  const proseHygieneIssues = [
    ...validateProseHygiene({
      // Hygiene audits the prose that streamed, native, on every save (§4).
      narrative: nativeNarrative,
      characterNames,
      messageLength: session.message_length,
      playerAddressMode,
      previousOpeningNames: previousOpeningName ? [previousOpeningName] : [],
      avoidOpeningNames: characterNames,
      replyLanguage: turnReplyLanguage?.code,
    }),
    // The person test reads ENGLISH only: the reply on an English save, the
    // hidden English copy otherwise (a rejected copy is null, so no check).
    ...narrationPersonIssues({
      englishNarrative: witnessLanguage ? acceptedWitness?.prose ?? null : nativeNarrative,
      playerAddressMode,
    }),
  ]

  const persistedDeceasedKeys = new Set(packet.deceasedCharacterNames.map((name) => normalizeEntityName(name)))
  // Places are a separate graph type from people. Keep their names available to
  // every downstream presence seam so a capitalized city/landmark cannot become
  // a participant merely because the narrator personifies it.
  // Built from the UNFILTERED list on purpose. This set stops a city or a
  // landmark being read as a person; a node too malformed to be canon is still
  // not a person, so nothing is gained by letting it through here.
  const knownPlacePresenceKeys = new Set<string>()
  for (const place of allKnownPlaces) {
    const canonical = normalizeEntityName(place.name || '')
    if (canonical) knownPlacePresenceKeys.add(canonical)
    for (const alias of place.aliases || []) {
      const key = normalizeEntityName(alias || '')
      if (key) knownPlacePresenceKeys.add(key)
    }
  }
  if (currentLocation?.name) {
    const key = normalizeEntityName(currentLocation.name)
    if (key) knownPlacePresenceKeys.add(key)
  }
  const priorCardNamesForPresence = (characterCodex as any[])
    .flatMap((card) => [card?.canonical_name, ...((card?.aliases as string[]) || [])])
    .filter((name): name is string => typeof name === 'string' && !!name.trim())
  const entityCandidates = entityAdjudicationCandidates({
    prose: rawNarrative,
    knownNames: priorCardNamesForPresence,
    exclude: [...knownPlacePresenceKeys, choiceProtagonist?.name || '', ...(choiceProtagonist?.aliases || [])],
  })
  // `extraction_join` is the batch, timed from here; each call reports from its
  // own gate (declared above).
  const tailExtractionStartedAt = Date.now()
  // This semantic classification is intentionally post-stream and parallel to
  // hygiene + metadata. It can only gate unfamiliar-candidate promotion; it
  // cannot write prose or alter established cast/canon by itself.
  const entityAdjudicationPromise = adjudicateEntityCandidates({
    prose: rawNarrative,
    candidates: entityCandidates,
    knownCast: priorCardNamesForPresence,
    knownPlaces: knownPlaces.map((place) => place.name),
    worldContext: [session.seed_prompt, session.global_lore].filter(Boolean).join('\n'),
    onRaw: extractorRaw.capture('entity_adjudication'),
    onStage: recordTailStage,
  })
  const metaOpts = buildMetaOpts()
  // A non-English turn started this call before the copy; its ledger and the
  // English repeat check were handed the copy's values.
  const choiceHalfPromise = earlyChoiceHalf ?? extractChoiceMetadata(rawNarrative, metaStats, metaFlags, metaOpts)
  const witnessHalfPromise = extractSceneWitness(rawNarrative, metaOpts, metaStats, metaFlags)
  const metaPromise = Promise.all([witnessHalfPromise, choiceHalfPromise])
    .then(([witness, choice]) => mergeSceneMetadata(witness, choice))
  // Do not wait for the broad metadata pass just to build a candidate set. The
  // endpoint judge receives the prior cast, every known card/alias, and the
  // same gated walk-on candidates the entity judge sees. That is sufficient to
  // verify physical co-location while keeping this call in the post-stream
  // parallel batch rather than adding a second completion-time round trip.
  const endpointAdjudicationPromise = adjudicateSceneEndpoint({
    prose: rawNarrative,
    playerInput: parsedPlayerInput.raw,
    candidates: [
      ...priorPresent,
      ...choiceRoster.flatMap((card) => [card.name, ...(card.aliases || [])]),
      ...entityCandidates.map((candidate) => candidate.display),
    ],
    onRaw: extractorRaw.capture('scene_endpoint'),
    onStage: recordTailStage,
  })
  // Set when the deaths call's first answer was slow or failed and its one
  // backup request went out; logged as `deaths_hedged`.
  let deathsHedged = false
  const deathExtractionPromise = extractLifecycleChanges({
    prose: rawNarrative,
    // What the player authored inside *asterisks* this turn. It is canon, and
    // it is the only thing that can bring someone back in the same breath the
    // prose lays them down — the story does not get a veto over the player's
    // own pen.
    playerNarration: parsedPlayerInput.narrationFacts,
    // The whole line, and the two turns before: a "he" named last turn, a lie
    // or a faked death set up last turn, a funeral the check missed.
    playerTurn: storedPlayerInput,
    earlierTurns: recentEvents.slice(-2).map((event: any) => ({
      player: playerTextOf(event, event.userMessage),
      prose: String(witnessOf(event).ai_response || ''),
    })),
    // Everyone this save knows, living and dead — NOT the narrator's ranked
    // pool, which is empty on opening turns and never contains the dead.
    candidates: packet.lifecycleRoster || [],
    deceasedNames: packet.deceasedCharacterNames || [],
    sequence: nextSequence,
    onRaw: extractorRaw.capture('character_deaths'),
    onStage: recordTailStage,
    onHedge: () => { deathsHedged = true },
  })
  // ── CHOICE-AUDIT PREPARE (before the join) ────────────────────────────────
  // Nothing here reads the witness half, the entity adjudication or the
  // endpoint: the life-state filters need only the deaths, and the grounding
  // read is a pre-turn kinship READ. Hoisted so the buttons can be finished and
  // published the moment their own call is back, without waiting out the tail.
  const castVocab = (characterCodex as any[]).flatMap((c) => [
    c?.canonical_name,
    c?.name_normalized,
    c?.role,
    ...((c?.aliases as string[]) || []),
  ])
  // Authoritative source: the kinship GRAPH as it stood after PRIOR turns (a cheap
  // pre-turn READ — the graph for THIS turn is written later on the tail). Gives
  // the player's actual relatives' labels, perspective-correct. GM worlds anchor on
  // the protagonist card's entity; sentient/empty fall back to cast+prose. Flag
  // KINSHIP_GRAPH_READS=off disables consumption (write path keeps shadowing).
  const graphLabelsPromise: Promise<string[]> = (async () => {
    let labels: string[] = []
    if (process.env.KINSHIP_GRAPH_READS !== 'off' && !session.is_sentient) {
      const selfReadId = protagonistCard?.entity_id ? idString(protagonistCard.entity_id) : null
      if (selfReadId) {
        const summary = await kinshipGraphService.kinSummary(idString(instanceId), selfReadId).catch(() => ({
          kinds: new Set(),
          labelsByKind: {} as Record<string, string[]>,
        }))
        labels = Object.values(summary.labelsByKind).flat() as string[]
      }
    }
    return labels
  })()
  // Pass the grounded narrator prose so a relative introduced THIS turn (not yet
  // in the pre-turn codex) isn't mistaken for a fabrication; and the world
  // premise/lore so a SUPERNATURAL being only survives when the world establishes
  // it as real (otherwise "Ask her about the ghost" for a metaphorical ghost in a
  // grounded drama is dropped — the prompt rule alone is unreliable on the small
  // model). Real ghosts in a horror world: their premise names them or they're carded.
  const worldText = [session.seed_prompt, session.global_lore].filter(Boolean).join('\n')
  const groundingOpts = {
    protagonist: choiceProtagonist,
    isSentient: !!session.is_sentient,
    currentLocationName: currentLocation?.name || null,
  }
  // (a) life-state filters, (e) grounding audit and (f) the final assignment,
  // all on local copies, unchanged in order and logic.
  let choiceDropped: { choice: GenerationOutput['choices'][number]; issues: ChoiceGroundingIssue[] }[] = []
  const finishChoices = (
    choicesIn: GenerationOutput['choices'],
    choicesEnIn: ChoiceEnglish[] | undefined,
    deltas: CharacterLifecycleDeltaDoc[],
    labels: string[],
  ): { choices: GenerationOutput['choices']; choices_en: ChoiceEnglish[] | undefined } => {
    let choices = choicesIn
    let choicesEn = choicesEnIn
    const deceasedThisTurn = new Set(deltas.map((delta) => delta.name_normalized))
    const blockedLifeStateKeys = new Set([...persistedDeceasedKeys, ...deceasedThisTurn])
    const blockedLifeStateNames = [...packet.deceasedCharacterNames, ...deltas.map((delta) => delta.name)]
    // §6: both life-state filters keep the native chip and its English pair in
    // step, and test the ENGLISH pair (that is the language the guard reads).
    const filterPairs = (keep: (text: string) => boolean) => {
      const filtered = filterChoicePairs(
        choices,
        choicesEn,
        (choice, english) => keep(`${(english ?? choice).label} ${(english ?? choice).send}`),
      )
      choices = filtered.choices
      if (choicesEn !== undefined) choicesEn = filtered.choices_en
    }
    if (deceasedThisTurn.size) {
      filterPairs((text) =>
        !deltas.some((delta) => new RegExp(`${NAME_START}${escapeRegExp(delta.name)}${NAME_END}`, 'i').test(text)),
      )
    }
    // Choices come solely from the schema-enforced choice metadata pass. The
    // prose narrator never controls their wire format or their visibility.
    if (blockedLifeStateKeys.size) {
      filterPairs((text) =>
        !blockedLifeStateNames.some((name) => name && new RegExp(`${NAME_START}${escapeRegExp(name)}${NAME_END}`, 'i').test(text)),
      )
    }
    // Audit + REPAIR ungrounded choices (fabricated/wrong-perspective kin, reified
    // metaphor beings) in place rather than dropping them, so the player keeps a full
    // set of grounded options ("attack the ghost" → "investigate the presence").
    // Unrepairable / duplicate-after-repair choices are still dropped. Off TTFT.
    // §6: the guards read what they can judge. On a non-English turn that is the
    // English pair — a pair that would have needed a repair is dropped with its
    // native chip, never shown half-grounded. English turns keep the repair pass.
    const audited = choicesEn !== undefined
      ? auditChoicePairs(choices, choicesEn, castVocab, rawNarrative, labels, worldText, groundingOpts)
      : auditChoices(choices, castVocab, rawNarrative, labels, worldText, groundingOpts)
    choiceDropped = audited.dropped
    if (audited.repairedCount > 0 || audited.dropped.length > 0) {
      log.warn('choice-grounding audited choices', {
        instanceId: idString(instanceId),
        sequence: nextSequence,
        repaired: audited.results
          .filter((r) => r.repaired)
          .map((r) => ({
            from: r.choice.label,
            to: r.repaired!.label,
            issue: r.issues[0]?.type,
          })),
        dropped: audited.dropped.map((d) => ({
          label: d.choice.label,
          issue: d.issues[0]?.type,
        })),
      })
    }
    choices = audited.choices
    if (choicesEn !== undefined) {
      // Only `auditChoicePairs` returns English pairs; `auditChoices` (the English
      // turn's repair pass) has no `choices_en`, and `choicesEn` stays undefined
      // there, so this only runs on a non-English turn.
      choicesEn = (audited as { choices_en?: ChoiceEnglish[] }).choices_en ?? []
    }
    return { choices, choices_en: choicesEn }
  }
  let choiceAuditMs = 0
  // The deaths call can only report someone on this list (the extractor drops
  // any other name), and the this-turn filter in `finishChoices` only drops a
  // button that names a reported death. So when no button names anyone on it,
  // the deaths answer cannot change the buttons and they go out without it:
  // on a non-English turn that call starts only after the English copy and
  // took ~1.1 s of the button wait. Same name list and same text the filter
  // reads; the stored deltas below still await `deathExtractionPromise`.
  const lifecycleNames = (packet.lifecycleRoster || [])
    .filter((card) => !(card as { is_protagonist?: boolean }).is_protagonist && card.canonical_name)
    .map((card) => card.canonical_name)
  let choicesWaitedForDeaths: boolean | undefined
  const earlyChoicesPromise = Promise.all([Promise.race([choicesOnly, choiceHalfPromise]), graphLabelsPromise])
    .then(async ([choice, labels]) => {
      choicesWaitedForDeaths = choicesNameAnyone(choice.choices || [], choice.choices_en, lifecycleNames)
      const deltas: CharacterLifecycleDeltaDoc[] = choicesWaitedForDeaths ? await deathExtractionPromise : []
      const startedAt = Date.now()
      const done = finishChoices(choice.choices || [], choice.choices_en, deltas, labels)
      choiceAuditMs = Date.now() - startedAt
      if (!choicesReadySent && done.choices.length > 0) {
        redis.publish(channel, JSON.stringify({ type: 'choices_ready', instanceId, jobId: String(job.id), choices: done.choices }))
        choicesReadySent = true
        choicesReadyAt = Date.now()
        precomputeChoices(done.choices)
      }
      return done
    })
  // Awaited after the join; if the join throws first this rejection would be
  // unhandled and take the worker down, so it is marked handled here too.
  earlyChoicesPromise.catch(() => {})
  // All post-stream checks run together. None is allowed to alter visible prose
  // or delay the narrator's first token.
  const [meta, entityAdjudication, characterLifecycleDeltas, endpointAdjudication] = await Promise.all([
    metaPromise,
    entityAdjudicationPromise,
    deathExtractionPromise,
    endpointAdjudicationPromise,
  ])
  const extractionJoinMs = Date.now() - tailExtractionStartedAt
  if (endpointAdjudication.citationVerdicts.length > 0) {
    log.info('presence.citation_advisory', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      verdicts: endpointAdjudication.citationVerdicts.slice(0, 12).map((v) => ({
        name: v.name,
        a: v.a,
        b: v.b,
        c: v.c,
        rejected: v.rejected,
      })),
    })
    // (a) still admits on scene break. An excerpt that does not name the
    // candidate would rewrite the cast if present[] were consumed — the
    // Vesperkeep steward ← "He stays perfectly still" class. Advisory until
    // a deeper sample says (b) is safe to enforce.
    const nameMismatch = endpointAdjudication.citationVerdicts
      .filter((v) => v.a && !v.b)
      .map((v) => v.name)
    if (nameMismatch.length > 0) {
      log.info('presence.citation_name_mismatch', {
        instanceId: idString(instanceId),
        sequence: nextSequence,
        labels: nameMismatch.slice(0, 12),
      })
    }
  }
  const finalNarrative = nativeNarrative
  const parsed: GenerationOutput = { narrative: finalNarrative, ...meta }
  // English choices, index-aligned with `parsed.choices`, carried through every
  // filter below so `data.witness.choices` can never drift from `data.choices`.
  let choicesEn: ChoiceEnglish[] | undefined = parsed.choices_en
  const independentlyCorroboratedPeople = adjudicatedPersonKeys(entityCandidates, entityAdjudication)
  parsed.present_characters = filterAdjudicatedPresence(
    parsed.present_characters || [],
    entityCandidates,
    entityAdjudication,
  )
  const deceasedThisTurn = new Set(characterLifecycleDeltas.map((delta) => delta.name_normalized))
  const blockedLifeStateKeys = new Set([...persistedDeceasedKeys, ...deceasedThisTurn])
  if (deceasedThisTurn.size) {
    parsed.present_characters = parsed.present_characters.filter((name) => !blockedLifeStateKeys.has(normalizeEntityName(name)))
  }
  if (entityAdjudication.available && entityAdjudication.decisions.some((decision) => decision.verdict !== 'person')) {
    log.info('entity.adjudication.held', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      decisions: entityAdjudication.decisions
        .filter((decision) => decision.verdict !== 'person')
        .map((decision) => ({ key: decision.key, verdict: decision.verdict, evidence: decision.evidenceType })),
    })
  }
  // Reuse the exact premise-aware classification for scene presence. Choices
  // already cannot turn a figurative "ghost" into an option in a grounded
  // world; without this companion guard, a faulty witness could still promote
  // that label into present_characters and subsequently mint a graph stub.
  const graphLabels = await graphLabelsPromise
  const choiceGroundingContext = computeGroundingContext(castVocab, rawNarrative, graphLabels, worldText, {
    protagonist: choiceProtagonist,
    isSentient: !!session.is_sentient,
    currentLocationName: currentLocation?.name || null,
  })
  // (a), (e) and (f) already ran the moment the buttons' own call was back.
  // Take the finished set here so the rest of the tail sees the same state, and
  // so the old publish site below still fires if the early path published none.
  const finished = await earlyChoicesPromise
  parsed.choices = finished.choices
  parsed.choices_en = finished.choices_en
  choicesEn = finished.choices_en

  // The structural + grounding audit is complete. `parsed.choices` now holds the
  // ONLY set the player may see — narrator-tail or metadata fallback alike. Ship
  // it before persistence/back-office projections, but never expose an earlier,
  // unvalidated preview that could have mismatched labels and composer values.
  if (!choicesReadySent && (parsed.choices?.length ?? 0) > 0) {
    redis.publish(
      channel,
      JSON.stringify({
        type: 'choices_ready',
        instanceId,
        jobId: String(job.id),
        choices: parsed.choices,
      }),
    )
    choicesReadySent = true
    choicesReadyAt = Date.now()
    precomputeChoices(parsed.choices)
  }

  const locationStartedAt = Date.now()
  const statLimits = Object.fromEntries(
    Object.entries(session.stat_definitions || {}).map(([key, raw]) => {
      const def = raw as any
      return [key, { min: Number.isFinite(def?.min) ? def.min : 0, max: Number.isFinite(def?.max) ? def.max : 100 }]
    }),
  )
  const newWorldState = applyStateMutations(session.world_state, parsed.state_mutations, statLimits)
  const newFlags = applyFlagMutations(session.active_flags, parsed.flag_mutations)
  const eventCreatedAt = new Date()
  const previousEventId = recentEvents.length ? (recentEvents[recentEvents.length - 1] as any)._id : null
  // The scene witness is the sole semantic authority for a normal prose move.
  // We intentionally do NOT derive a location from keyword/regex signals in the
  // player input: that was how dialogue such as "Cedric, take care of things…"
  // turned into a Places node. The worker only verifies the witness's compact
  // label and exact evidence before it can touch the durable graph.
  const playerExitedScene = !isContinuation && isExplicitSceneExit(parsedPlayerInput.raw)
  const locationCandidateOptions = {
    knownPeople: priorCardNamesForPresence,
    knownPlaces: [...knownPlaces.map((place) => place.name), currentLocation?.name || ''],
  }
  const validWitnessLocation = isSafeWitnessLocationCandidate(parsed.current_location, locationCandidateOptions)

  // The whole decision now lives in worker/lib/location-decision.ts as a pure
  // function of this turn's evidence, with the pre-citation stack beside it, so
  // `corpus:location-ab` can replay both over identical extractor output and
  // attribute a difference to the logic rather than to model noise. It used to
  // be ~120 lines inline here, which meant the only way to ask whether a change
  // helped was to play turns and squint.
  const locationDecision = decideLocation({
    isContinuation,
    playerInput: parsedPlayerInput.raw,
    narrative: rawNarrative,
    cursorName: currentLocation?.name || null,
    knownPeople: priorCardNamesForPresence,
    knownPlaceNames: [
      ...knownPlaces.map((place) => place.name),
      ...(travel.destination?.name ? [travel.destination.name] : []),
    ],
    witness: {
      current_location: parsed.current_location ?? null,
      player_destination: parsed.player_destination ?? null,
      player_travel_confirmed: parsed.player_travel_confirmed === true,
      viewpoint_moved: parsed.viewpoint_moved === true,
      location_evidence: parsed.location_evidence ?? null,
      location_evidence_source: parsed.location_evidence_source ?? null,
    },
    actionDestination: confirmedWorldAction?.kind === 'travel' ? confirmedWorldAction.destination : null,
    mapResolvedDestination:
      travel.kind === 'arrival' || travel.kind === 'owned_leave' ? travel.destination?.name || null : null,
    holdCursor: travel.kind === 'intent' && narratorToldToStay,
    cursorAliases: (() => {
      const cursorId = currentLocation?.entity_id ? idString(currentLocation.entity_id) : null
      const cursorPlace = knownPlaces.find(
        (place) =>
          (cursorId && place.entityId === cursorId) ||
          placesAreTheSameLocation(place.name, currentLocation?.name || ''),
      )
      return [...(cursorPlace?.aliases || []), ...(currentLocation?.name ? [currentLocation.name] : [])]
    })(),
    endpoint: {
      available: endpointAdjudication.available,
      sceneTransition: endpointAdjudication.sceneTransition,
      location: endpointAdjudication.location,
    },
    priorDrift: (session as { location_drift?: DriftState | null }).location_drift ?? null,
    sequence: nextSequence,
  })
  const placeName = locationDecision.placeName
  const viewpointMoved = locationDecision.viewpointMoved
  const sceneAnchor = locationDecision.sceneAnchor
  const { next: nextDrift, repair: driftRepair, count: driftCount } = locationDecision.drift
  if (sceneAnchor && !placesAreTheSameLocation(sceneAnchor, currentLocation?.name || null)) {
    log.info('location.drift', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      cursor: currentLocation?.name || null,
      anchor: sceneAnchor,
      count: driftCount,
      repaired: !!driftRepair,
    })
  }
  if (locationDecision.judgedRejectedAsNotAPlace) {
    log.info('location.judged_name_not_a_place', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      name: locationDecision.judgedRejectedAsNotAPlace,
    })
  }

  // The witness is a semantic observer, not a world-authority. Its containment
  // claim reaches the graph only after it corroborates the player-selected
  // destination and names an already-known parent (normally the current cursor).
  // This preserves nested places without allowing a hallucinated hierarchy.
  const approvedContainmentHint = viewpointMoved
    ? validatedContainmentHint({
        destination: placeName,
        witnessLocation: parsed.current_location,
        witnessContainment: parsed.containment_hint,
        currentLocationName: currentLocation?.name || null,
        knownLocationNames: knownPlaces.map((place) => place.name),
      })
    : null
  const witnessMovement = parsed.movement || 'none'
  const approvedMovement = approvedContainmentHint && ['deeper', 'out', 'lateral', 'world_shift'].includes(witnessMovement)
    ? witnessMovement
    : viewpointMoved
      ? 'lateral'
      : 'none'
  const moveSource: WorldFactSource = 'player_narration'
  const moveConfidence = confidenceFor(moveSource)
  // The first anchor comes from the witness's cited narration, never from a
  // word-pattern scan. A mentioned/anticipated place cannot pass this gate
  // because the witness must cite the exact sentence that physically establishes
  // the current setting.
  const sceneEstablishedLocation = locationDecision.sceneEstablished
  const locationSource: WorldFactSource = viewpointMoved ? moveSource : 'narrator'
  const locationConfidence = viewpointMoved ? moveConfidence : 0.98
  // ── PROMOTION GATE ──────────────────────────────────────────────────────
  //
  // A name the cursor lands on is a SCENE ANCHOR. It becomes a MAP NODE only
  // once the world has watched the viewpoint enter and leave it, or seen it
  // contain something, or the author named it. Until then nothing is minted, so
  // it never reaches `knownPlaces` — which is what let one furniture write
  // permanently disable the hygiene gate that would have refused it.
  //
  // A provisional anchor still drives the cursor and the narrator for this turn.
  // Being wrong about it costs one turn instead of the rest of the run.
  const promotionCandidate = placeName ? String(placeName).trim() : ''
  let placePromoted = !promotionCandidate
  let promotionReason = 'none'
  if (promotionCandidate) {
    const candidateKey = locationCandidateKey(promotionCandidate)
    const priorAccrual = candidateKey
      ? await mongoColl
          .placeCandidates()
          .findOne({ instance_id: instanceOid, name_normalized: candidateKey })
          .catch(() => null)
      : null
    const decision = decidePlacePromotion({
      candidate: promotionCandidate,
      sequence: nextSequence,
      relation: classifyPlaceRelation(promotionCandidate, rawNarrative, { people: priorCardNamesForPresence }),
      // The cursor moving here IS the arrival, decided by the citation stack.
      arrived: viewpointMoved,
      containment: !!approvedContainmentHint,
      // An authored place is the world's own canon: a typed travel destination
      // the player chose in the product, or a place the template already knows.
      authored:
        confirmedWorldAction?.kind === 'travel' ||
        travel.kind === 'arrival' ||
        travel.kind === 'owned_leave' ||
        knownPlaces.some((place) => placesAreTheSameLocation(place.name, promotionCandidate)),
      prior: priorAccrual as any,
    })
    placePromoted = decision.promote
    promotionReason = decision.reason
    if (candidateKey) {
      await mongoColl
        .placeCandidates()
        .updateOne(
          { instance_id: instanceOid, name_normalized: candidateKey },
          { $set: { ...decision.next, instance_id: instanceOid, name_normalized: candidateKey, promoted: decision.promote } },
          { upsert: true },
        )
        .catch(() => null)
    }
    // The place being LEFT accrues the exit. A departure is the other half of
    // "entered and left", and the processor is the only thing that knows it:
    // the passage describes arriving somewhere, not leaving the room whose name
    // it no longer mentions. Without this a place could be entered a dozen times
    // and never earn the map, because `exits` stayed at zero forever.
    const departedName = viewpointMoved ? currentLocation?.name || null : null
    if (departedName && !placesAreTheSameLocation(departedName, promotionCandidate)) {
      const departedKey = locationCandidateKey(departedName)
      if (departedKey) {
        await mongoColl
          .placeCandidates()
          .updateOne(
            { instance_id: instanceOid, name_normalized: departedKey },
            { $inc: { exits: 1 }, $setOnInsert: { instance_id: instanceOid, name_normalized: departedKey, name: departedName } },
            { upsert: true },
          )
          .catch(() => null)
      }
    }
    log.info('location.promotion', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      candidate: promotionCandidate,
      promote: decision.promote,
      reason: decision.reason,
      entries: decision.next.entries,
      exits: decision.next.exits,
      sightings: decision.next.sightings,
    })
  }

  const resolvedLocation =
    (viewpointMoved || sceneEstablishedLocation) && placeName && placePromoted
      ? await entityGraphService
          .placeLocation({
            instanceId,
            playerId,
            sequence: nextSequence,
            name: placeName,
            containmentHint: approvedContainmentHint,
            movement: approvedMovement,
            viewpointMoved,
            cursorEntityId: currentLocation?.entity_id ?? null,
          })
          .catch((err) => {
            console.warn('location anchor resolution failed:', (err as Error).message)
            return null
          })
      : null
  // A provisional anchor has no entity_id: it is a name the narrator and the
  // cursor can use, and nothing downstream may treat as a durable place.
  const provisionalAnchor =
    !placePromoted && placeName && (viewpointMoved || sceneEstablishedLocation)
      ? { entity_id: null, name: String(placeName), name_normalized: normalizeEntityName(String(placeName)) }
      : null
  const locationAnchor = resolvedLocation || provisionalAnchor || currentLocation || null
  // The location cursor had NO logging of any kind, which is why "the cursor is
  // stuck" survived several playtests as folklore: every gate input is a witness
  // field that is never persisted, so a stuck cursor was indistinguishable from a
  // correctly-refused phantom move after the fact. Log the whole decision.
  log.info('location.decision', {
    instanceId: idString(instanceId),
    sequence: nextSequence,
    from: currentLocation?.name || null,
    to: locationAnchor?.name || null,
    moved: viewpointMoved,
    placeName,
    w_travel: parsed.player_travel_confirmed,
    w_moved: parsed.viewpoint_moved,
    w_current: parsed.current_location,
    w_dest: parsed.player_destination,
    w_evsrc: parsed.location_evidence_source,
    w_ev: String(parsed.location_evidence || '').slice(0, 80),
    validLoc: validWitnessLocation,
    path: locationDecision.path,
    corroborated: locationDecision.transitionCorroborated,
    cite: locationDecision.citation,
    judged: locationDecision.judgedLocation,
    j_place: endpointAdjudication.location?.name || null,
    anchor: sceneAnchor,
    drift: driftCount,
    driftRepair,
    promoted: placePromoted,
    promotion: promotionReason,
    compatible: placesAreTheSameLocation(parsed.current_location, currentLocation?.name || null),
    travel: travel.kind,
    pending: travel.pendingNext?.name || null,
  })

  const pendingToStore: PendingDestination | null = viewpointMoved
    ? null
    : travel.kind === 'arrival' && travel.destination
      ? travel.destination
      : travel.pendingNext
  // Stamp venue labels onto the place the cursor actually landed — including
  // citation-stack arrivals that completed a pending "the inn"/"a bar". Never
  // write those labels onto the current cursor during intent.
  const stampTargetId =
    viewpointMoved && resolvedLocation?.entity_id
      ? resolvedLocation.entity_id
      : !viewpointMoved && currentLocation?.entity_id
        ? currentLocation.entity_id
        : null
  const stampTargetName = viewpointMoved
    ? resolvedLocation?.name || locationAnchor?.name || ''
    : currentLocation?.name || ''
  const labelsToStamp = stampTargetId
    ? viewpointMoved
      ? aliasesToBindOnArrival({
          destName: stampTargetName,
          playerInput: parsedPlayerInput.raw,
          playerLabel: travel.label,
          pending: priorPending,
        })
      : occupancyVenueAliases(parsedPlayerInput.raw, stampTargetName)
    : []
  if (stampTargetId && labelsToStamp.length > 0) {
    void mongoColl
      .entities()
      .updateOne(
        { _id: stampTargetId, instance_id: instanceOid, type: 'location' },
        { $addToSet: { aliases: { $each: labelsToStamp } } },
      )
      .catch(() => null)
  }

  // A travel marker now follows the same high-precision player destination gate.
  const isTravel =
    !isContinuation &&
    viewpointMoved &&
    !!currentLocation &&
    !!resolvedLocation &&
    idString(resolvedLocation.entity_id) !== idString(currentLocation.entity_id)
  const locationMs = Date.now() - locationStartedAt

  // Time arbitration runs in two moments a long way apart — the labels here and
  // `anchorForNextEvent` below — with the whole presence derivation between
  // them. Both are one step to the player, so the second half is ADDED to the
  // first instead of being reported as a stage that overlaps presence.
  const timeArbitrationStartedAt = Date.now()
  // Narrated time skips advance the calendar on any turn (travel, "weeks
  // passed"), not just the explicit wait/continue tick. The continuation tick's
  // label still wins when present. Deterministic backstop: the extractor reads only
  // the AI prose, so a skip the player wrote ("Weeks pass.") that the narrator
  // didn't restate is lost — recover it from the player's own input. The witness's
  // label is telemetry only: calendar mistakes are not recoverable enough to accept
  // a model-only guess.
  const witnessTimeLabel = !isContinuation ? parsed.time_elapsed || undefined : undefined
  const playerTimeLabel = !isContinuation ? detectNarratedTimeSkip(parsedPlayerInput.raw) || undefined : undefined
  // The witness may now move the calendar, but only by quoting the sentence
  // that says the time passed. Until this, `time_elapsed` reached the signal
  // ledger and nothing else — the calendar was 100% regex over the PLAYER'S
  // text, so a skip only the narrator wrote ("Two days later, the rain finally
  // stopped") left the date untouched for the rest of the run. The player's own
  // label still wins: their text is authored canon, the witness is a reader.
  const timeCitation = witnessTimeLabel
    ? evaluateTimeCitation({
        label: witnessTimeLabel,
        evidence: parsed.time_evidence || '',
        source: rawNarrative,
      })
    : null
  const citedWitnessTimeLabel =
    timeCitation && citationAdmitsTimeSkip(timeCitation) ? witnessTimeLabel : undefined
  const narratedTimeLabel = !isContinuation ? playerTimeLabel || citedWitnessTimeLabel : undefined
  if (witnessTimeLabel && !playerTimeLabel) {
    log.info('time.witness_citation', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      label: witnessTimeLabel,
      evidence: String(parsed.time_evidence || '').slice(0, 80),
      a: timeCitation?.a ?? null,
      b: timeCitation?.b ?? null,
      accepted: !!citedWitnessTimeLabel,
    })
  }
  const effectiveTimeAdvance = timeAdvanceLabel || actionTimeAdvanceLabel || narratedTimeLabel
  // Provenance of the time advance (world-authority), for the rebuildable time_delta:
  // continuation ticks and accepted player-narrated skips are player-authored.
  let timeSource: WorldFactSource | null = null
  let timeConfidence = 0
  if (effectiveTimeAdvance) {
    if (timeAdvanceLabel || actionTimeAdvanceLabel || playerTimeLabel) {
      timeSource = 'player_narration'
      timeConfidence = confidenceFor('player_narration')
    } else if (citedWitnessTimeLabel) {
      // A cited skip is the narrator's own statement about the world.
      timeSource = 'narrator'
      timeConfidence = confidenceFor('narrator')
    }
  }
  let timeMs = Date.now() - timeArbitrationStartedAt

  // Presence carry-forward (deterministic — not left to the model): a continuous
  // scene keeps everyone who was here, minus anyone the model says explicitly
  // left this turn. A scene break — the viewpoint physically moved, or in-world
  // time skipped — starts presence fresh from whoever this passage shows. This
  // stops a present-but-unnamed character (e.g. a quiet sibling at the table)
  // from flickering to "elsewhere" just because one reply didn't name them.
  // A scene break starts presence fresh. Beyond the model's move flag and a time
  // skip, treat ANY change of the resolved location ENTITY as a break — if the
  // cursor genuinely moved to a different place, whoever was in the old room does
  // NOT carry into the new one (the "parents followed me into my bedroom" class).
  // A first visit and a furniture-named cursor often have no entity id. Comparing
  // two nulls used to say "same place" even when the names were "the table" and
  // "the solar". Names are enough: if the decided place is not the cursor, the
  // old room's people do not come along.
  // Everything from here to the participant-stub ensure is the presence, party
  // and scene-state derivation — one deterministic block, timed as one step.
  const presenceSceneStartedAt = Date.now()
  const placeNameChanged =
    !!placeName &&
    !!currentLocation?.name &&
    !placesAreTheSameLocation(placeName, currentLocation.name) &&
    !isVagueLocationLabel(placeName)
  const placeEntityChanged =
    !!resolvedLocation?.entity_id &&
    !!currentLocation?.entity_id &&
    idString(resolvedLocation.entity_id) !== idString(currentLocation.entity_id)
  // An explicit physical exit proves the old room's cast is no longer with the
  // player even when the next room has not been named. Likewise, establishing
  // the very first concrete setting starts a fresh scene instead of carrying an
  // unanchored cast into it (the Mother/Charles-at-the-café bug).
  const sceneBroke =
    viewpointMoved ||
    playerSceneTransition ||
    playerExitedScene ||
    sceneEstablishedLocation ||
    !!narratedTimeLabel ||
    placeNameChanged ||
    placeEntityChanged ||
    (endpointAdjudication.available && endpointAdjudication.playerViewpointAtEnd && endpointAdjudication.sceneTransition)
  // Resolve every presence name to a CANONICAL identity before set ops, using the
  // SAME registry the codex resolves with (normalizeEntityName over each card's
  // canonical_name + aliases). Without this, "the captain" and "Bram" are two
  // different lowercased strings — so a carried alias is dropped or double-counted.
  // Unknown walk-ons (no matching card) fall back to their normalized string, so
  // they are de-duped/departed correctly but never dropped.
  // presenceKeyOf → canonical IDENTITY key (for set ops); presenceDisplayOf →
  // the card's canonical SPELLING (for the surfaced label), so a carried alias
  // shows as "Bram", not whichever string happened to appear first. Unknown
  // walk-ons fall back to their own normalized key / original string.
  // normalizeEntityName does NOT strip leading articles, so "the father" never
  // matched the "father" card and leaked as a phantom present-character; and a
  // model-confabulated alias like "Sister Thompson" (Sister + surname, not a
  // real alias) split off as its own ghost. So beyond canonical/normalized/alias
  // keys we also index the ARTICLE-STRIPPED form ("the father" → "father") and a
  // conflict-safe FIRST TOKEN ("Sister Thompson"/"Mara Thompson" → the Sister
  // card) — the latter only when that token maps unambiguously to a single card.
  const articleStrip = (s: string) => s.replace(/^(?:the|a|an)\s+/, '').trim()
  const { presenceKeyOf, presenceDisplayOf, presenceIsKnown } = (() => {
    const byName = new Map<string, string>()
    const displayByKey = new Map<string, string>()
    const knownKeys = new Set<string>()
    // First-token → card, with collision detection: a token shared by two cards
    // (e.g. a common surname) is ambiguous and must NOT resolve to either.
    const firstTokenMap = new Map<string, string>()
    const ambiguousTokens = new Set<string>()
    const addAlias = (raw: string, canonKey: string) => {
      const k = normalizeEntityName(String(raw || ''))
      if (!k) return
      byName.set(k, canonKey)
      const stripped = articleStrip(k)
      if (stripped && stripped !== k) byName.set(stripped, canonKey)
      const tok = stripped.split(' ')[0]
      if (tok) {
        const prior = firstTokenMap.get(tok)
        if (prior && prior !== canonKey) ambiguousTokens.add(tok)
        else firstTokenMap.set(tok, canonKey)
      }
    }
    for (const c of characterCodex as any[]) {
      const canon = c?.canonical_name
      if (!canon) continue
      const canonKey = normalizeEntityName(String(canon))
      if (!canonKey) continue
      knownKeys.add(canonKey)
      displayByKey.set(canonKey, String(canon))
      addAlias(String(canon), canonKey)
      if (c?.name_normalized) addAlias(String(c.name_normalized), canonKey)
      for (const a of (c?.aliases || []) as string[]) addAlias(String(a || ''), canonKey)
    }
    for (const tok of ambiguousTokens) firstTokenMap.delete(tok)
    const keyOf = (name: string): string => {
      const n = normalizeEntityName(String(name || ''))
      const stripped = articleStrip(n)
      return byName.get(n) || byName.get(stripped) || firstTokenMap.get(stripped.split(' ')[0]) || stripped || n
    }
    return {
      presenceKeyOf: keyOf,
      presenceDisplayOf: (name: string): string => displayByKey.get(keyOf(name)) || name,
      presenceIsKnown: (name: string): boolean => knownKeys.has(keyOf(name)),
    }
  })()
  // The player must never appear in their own scene's present-cast. In a GM world
  // the player IS the is_protagonist card, so exclude that identity; in a sentient
  // world the is_protagonist card is the AI the player talks to (an "other") and
  // is force-added below, so it stays.
  const playerPresenceKey =
    !session.is_sentient && protagonistCard?.canonical_name
      ? presenceKeyOf(String(protagonistCard.canonical_name))
      : null
  const priorPresenceKeys = new Set(priorPresent.map((name) => presenceKeyOf(name)).filter(Boolean))
  const endpointPresenceNames = endpointAdjudication.playerViewpointAtEnd
    ? endpointAdjudication.present.map((entry) => entry.name)
    : []
  const endpointPresenceKeys = new Set(endpointPresenceNames.map((name) => presenceKeyOf(name)).filter(Boolean))
  // A FAILED CITATION IS AN ANSWER, NOT A HINT.
  //
  // The endpoint judge already evaluates every candidate it reports against the
  // (a)(b)(c) stack, and those verdicts were documented as "advisory... never
  // gates" — they were written to a debug collection and otherwise discarded.
  // So on a live turn the judge recorded
  //
  //   { name: "Roland", evidence: "Roland, huh?", a: true, b: true, c: false }
  //
  // — a dockside thug repeating the name of a man half a mile away at the city
  // gate — and Roland was seated at the player's table for the next eight
  // turns, through an alley, a locked door and a private back room.
  //
  // A rejection now blocks ADMISSION. It deliberately does not evict anybody:
  // carry-forward stays free, because a quiet character who does nothing this
  // turn should not flicker out. It only means a name cannot ENTER a scene on
  // evidence its own judge just rejected.
  const endpointRefusedKeys = new Set(
    endpointAdjudication.available && endpointAdjudication.playerViewpointAtEnd
      ? endpointAdjudication.citationVerdicts
          .filter((verdict) => !(verdict.a && verdict.b && verdict.c))
          .map((verdict) => presenceKeyOf(verdict.name))
          .filter(Boolean)
      : [],
  )
  if (endpointAdjudication.available) {
    const witnessOnlyNames = (parsed.present_characters || []).filter((name) => !endpointPresenceKeys.has(presenceKeyOf(name)))
    const endpointOnlyNames = endpointPresenceNames.filter((name) =>
      !(parsed.present_characters || []).some((witness) => presenceKeyOf(witness) === presenceKeyOf(name)),
    )
    if (witnessOnlyNames.length || endpointOnlyNames.length || !endpointAdjudication.playerViewpointAtEnd || sceneBroke) {
      log.info('scene.endpoint.reconciled', {
        instanceId: idString(instanceId),
        sequence: nextSequence,
        sceneBroke,
        playerViewpointAtEnd: endpointAdjudication.playerViewpointAtEnd,
        primaryOnly: witnessOnlyNames.slice(0, 12),
        endpointOnly: endpointOnlyNames.slice(0, 12),
        endpointPresent: endpointPresenceNames.slice(0, 12),
      })
    }
  }
  // A label that resolved to NO card AND is generic — an article-led role tag
  // ("the son") or an all-lowercase common noun ("guard") — is the player under a
  // role title or scene-dressing, not a trackable person. Drop it. An unresolved
  // CAPITALIZED proper name (a genuine new walk-on) is kept.
  const isGenericLabel = (raw: string): boolean => {
    const t = String(raw || '').trim()
    if (!t) return true
    if (/^(?:the|a|an)\s+/i.test(t)) return true
    if (!/[A-ZÀ-Þ]/.test(t)) return true
    return false
  }
  // Family-role NPCs are often introduced before they have proper-name cards,
  // especially GM premises like "your father / mother / twin sister". The
  // metadata model may surface them as lowercase labels ("sister", "father").
  // Those are generic-looking, but they are real scene participants and must
  // seed codex extraction. Keep child/self-facing labels out so the player does
  // not become a separate "Son" / "Child" card. TITLED role NPCs (butler,
  // captain, king, queen, prince, princess, lord, lady) are premise-backed in
  // the same way — the narration names the role, the character has no proper
  // name yet — so they are kept too. This list mirrors the
  // FAMILY_ROLE_WORDS set in scripts/presence-codex-gap-audit.ts and the
  // _familyRoleWords set in play_cubit.dart so the backend presence filter,
  // the audit, and the client miss-detector agree on what a "premise-backed
  // role NPC" is.
  const trackableFamilyLabels = new Set([
    'father',
    'mother',
    'mom',
    'dad',
    'parent',
    'parents',
    'sister',
    'brother',
    'sibling',
    'twin sister',
    'twin brother',
    'twin',
    'wife',
    'husband',
    'spouse',
    'partner',
    'fiancee',
    'fiance',
    'girlfriend',
    'boyfriend',
    'cousin',
    'aunt',
    'uncle',
    'grandmother',
    'grandfather',
    'grandma',
    'grandpa',
    'butler',
    'captain',
    'king',
    'queen',
    'prince',
    'princess',
    'lord',
    'lady',
  ])
  const familyPresenceLabel = (raw: string): string | null => {
    const n = articleStrip(normalizeEntityName(String(raw || '')))
      .replace(/^(?:my|your|his|her|their|our)\s+/, '')
      .trim()
    if (!trackableFamilyLabels.has(n)) return null
    return n
      .split(' ')
      .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
      .join(' ')
  }
  // ── TRAVELLING-WITH party (open-world limit #2) ──────────────────────────────
  // Companions who explicitly joined the player PERSIST across a scene break, unlike
  // co-located locals which reset. Opt-in + entity-bounded: a join counts only for a
  // real character (a known card or someone present this turn), never the player/
  // protagonist; cleared by an EXPLICIT parting (distinct from a mere scene-exit). An
  // empty set ⇒ identical to prior behaviour, so a solo player is unaffected.
  // Only the player can change the persistent travel roster. Narrator prose can
  // describe a quote, memory, or story-within-a-story that resembles a departure.
  const partyDepartures =
    confirmedWorldAction?.kind === 'travel' ? [] : detectCompanionDepartures(parsedPlayerInput.raw)
  const partyDepartedKeys = new Set(partyDepartures.map((d) => presenceKeyOf(d.name)).filter(Boolean))
  // "I ride back alone" names nobody, so no departure signal fires — but it is an
  // explicit statement that the party is empty. Without this the companion stays
  // in `travelling_with`, and travel-party membership skips scene-state
  // corroboration, so she is silently carried into every later scene.
  const soloTravel = !isContinuation && detectSoloTravel(parsedPlayerInput.raw)
  const partyRosterKeys = new Set<string>()
  for (const c of characterCodex as any[]) {
    const ck = presenceKeyOf(c.canonical_name)
    if (ck) partyRosterKeys.add(ck)
    for (const a of c.aliases || []) {
      const ak = presenceKeyOf(a)
      if (ak) partyRosterKeys.add(ak)
    }
  }
  const partyPresentKeys = new Set((parsed.present_characters || []).map((n) => presenceKeyOf(n)).filter(Boolean))
  const partyProtagKey = (() => {
    const p = (characterCodex as any[]).find((c) => c.is_protagonist)
    return p ? presenceKeyOf(p.canonical_name) : null
  })()
  // Party membership now carries PROVENANCE (world-authority), so the §5 companion
  // brief can tier it: who put them in the party, and how confident we are.
  type PartyMember = {
    name: string
    source: WorldFactSource
    confidence: number
  }
  const partyByKey = new Map<string, PartyMember>()
  // Carry forward the prior party, minus anyone who explicitly parted this turn.
  // Preserve each member's stored provenance; a legacy row without one predates
  // tracking → trusted as narrator/canon (the same legacy-trust default the tier
  // helper uses), never silently demoted.
  const explicitTravelParty =
    confirmedWorldAction?.kind === 'travel'
      ? new Set(confirmedWorldAction.companions.map((name) => presenceKeyOf(name)).filter(Boolean))
      : null
  const priorPartyKeys = new Set(
    (session.travelling_with || []).map((member: { name: string }) => presenceKeyOf(member.name)).filter(Boolean),
  )
  for (const m of session.travelling_with || []) {
    const k = presenceKeyOf(m.name)
    if (soloTravel) continue
    if (!k || partyDepartedKeys.has(k) || (explicitTravelParty && !explicitTravelParty.has(k))) continue
    const source = isWorldFactSource((m as { source?: unknown }).source)
      ? ((m as { source?: WorldFactSource }).source as WorldFactSource)
      : 'narrator'
    const confidence =
      typeof (m as { confidence?: unknown }).confidence === 'number'
        ? (m as { confidence: number }).confidence
        : confidenceFor(source)
    partyByKey.set(k, { name: m.name, source, confidence })
  }
  // Add explicit joiners — gated to real, non-protagonist characters — TAGGED by the
  // authority of the player's own narration ("I bring Mara").
  // Ledger accounting (FP/FN measurement): fresh joins committed this turn carry
  // their confidence; carry-forward and source-upgrades are not fresh detections.
  const freshPartyJoinConfidences: number[] = []
  const uncorroboratedPartyJoins: string[] = []
  // A companion enrols for the WHOLE RUN, so a fresh join is the most expensive
  // false positive in the presence system: until this turn a phrase match on the
  // player's own text was enough, and the enrolled person then rode along
  // through every later scene. A free-form join must now be corroborated by the
  // same evidence everyone else answers to — the endpoint judge citing them at
  // this turn's endpoint, or the entity judge showing them acting in the prose.
  // The structured travel control is exempt: that is the player operating the
  // product, not a model reading their prose.
  const endpointPresentKeys = new Set(endpointPresenceNames.map((n) => presenceKeyOf(n)).filter(Boolean))
  const joinCorroborated = (k: string, name: string): boolean =>
    endpointPresentKeys.has(k) || independentlyCorroboratedPeople.has(normalizeEntityName(name))
  const addJoins = (names: string[], source: WorldFactSource, requireCorroboration: boolean) => {
    for (const n of names) {
      const k = presenceKeyOf(n)
      if (!k || partyDepartedKeys.has(k)) continue
      if (playerPresenceKey && k === playerPresenceKey) continue
      if (partyProtagKey && k === partyProtagKey) continue
      if (!partyRosterKeys.has(k) && !partyPresentKeys.has(k)) continue
      if (requireCorroboration && !partyByKey.has(k) && !joinCorroborated(k, n)) {
        uncorroboratedPartyJoins.push(n)
        continue
      }
      const prev = partyByKey.get(k)
      if (prev && SOURCE_RANK[prev.source] <= SOURCE_RANK[source]) continue
      const confidence = confidenceFor(source)
      if (!prev) freshPartyJoinConfidences.push(confidence)
      partyByKey.set(k, { name: presenceDisplayOf(n), source, confidence })
    }
  }
  const playerJoinNames =
    confirmedWorldAction?.kind === 'travel'
      ? confirmedWorldAction.companions
      : detectCompanionJoins(parsedPlayerInput.raw)
  const partyJoinsDetected = new Set(playerJoinNames.map(presenceKeyOf).filter(Boolean)).size
  addJoins(playerJoinNames, 'player_narration', confirmedWorldAction?.kind !== 'travel')
  if (uncorroboratedPartyJoins.length > 0) {
    log.info('party.uncorroborated_join_refused', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      names: uncorroboratedPartyJoins,
    })
  }
  if (partyProtagKey) partyByKey.delete(partyProtagKey)
  // ── PARTY DECAY ─────────────────────────────────────────────────────────
  //
  // A companion used to be enrolled until an explicit parting phrase fired. If
  // that phrase never came — and in free prose it usually does not — they rode
  // along for the rest of the run no matter what the narration said. Scoping the
  // privilege to the scene break (above) stopped them overriding the prose; it
  // did not give them a way to LEAVE.
  //
  // So absence decays membership. On a scene break, a companion the endpoint
  // judge does not place with the player and the prose does not show acting has
  // missed this scene. Two consecutive misses and they are no longer travelling
  // with you. Any single appearance resets it, so a quiet companion is safe.
  const priorPartyMisses = new Map(
    ((session.travelling_with || []) as Array<{ name?: string; misses?: number }>)
      .map((m) => [presenceKeyOf(String(m.name || '')), Number(m.misses) || 0] as const)
      .filter(([key]) => key),
  )
  const partyMisses = new Map<string, number>()
  if (sceneBroke && endpointAdjudication.available) {
    for (const [key, member] of partyByKey) {
      const seen = endpointPresentKeys.has(key) || independentlyCorroboratedPeople.has(normalizeEntityName(member.name))
      const { misses, drop } = decidePartyDecay({ seenThisScene: seen, priorMisses: priorPartyMisses.get(key) || 0 })
      partyMisses.set(key, misses)
      if (drop) {
        partyByKey.delete(key)
        log.info('party.decayed', {
          instanceId: idString(instanceId),
          sequence: nextSequence,
          name: member.name,
          misses,
        })
      }
    }
  } else {
    for (const key of partyByKey.keys()) partyMisses.set(key, priorPartyMisses.get(key) || 0)
  }
  const partyMembers = [...partyByKey.values()].slice(0, 6)
  const partyNames = partyMembers.map((m) => m.name)
  const partyProvByName = new Map(partyMembers.map((m) => [normalizeEntityName(m.name), m]))

  // Every surface the codex knows for a card, pointing at that card's canonical
  // name. Built from the instance's OWN cards, so it needs no global list of
  // honorifics and works for whatever titles a world invents.
  const codexIdentityBySurface = new Map<string, string>()
  for (const card of characterCodex as any[]) {
    const canonical = String(card?.canonical_name || '').trim()
    if (!canonical) continue
    for (const surface of [canonical, ...((card?.aliases as string[]) || [])]) {
      const k = normalizeEntityName(String(surface || ''))
      if (k) codexIdentityBySurface.set(k, canonical)
    }
  }

  const blockedUngroundedPresence: string[] = []
  const heldUncorroboratedPresence: string[] = []
  const heldElsewherePresence: string[] = []
  const elsewherePresenceKeys = new Set<string>()
  {
    const hereId = locationAnchor?.entity_id
      ? idString(locationAnchor.entity_id)
      : currentLocation?.entity_id
        ? idString(currentLocation.entity_id)
        : null
    const hereName = locationAnchor?.name || currentLocation?.name || null
    const entityIds = (characterCodex as any[])
      .map((c: { entity_id?: unknown }) => (c.entity_id ? idString(c.entity_id) : ''))
      .filter(Boolean)
    if (entityIds.length && (hereId || hereName)) {
      const away = await entityGraphService
        .charactersLastSeenAwayFrom({
          instanceId: idString(instanceId),
          entityIds,
          currentLocationId: hereId,
          currentLocationName: hereName,
        })
        .catch(() => [] as Array<{ name: string; place: string }>)
      for (const row of away) {
        const key = presenceKeyOf(row.name)
        if (key) elsewherePresenceKeys.add(key)
      }
    }
  }
  /**
   * Does the NARRATION show this person taking part in this passage?
   *
   * The shared passage verifier checks attribution before stripping reported
   * speech. A tagged speaker can participate; merely saying somebody else's
   * name cannot put that person in the room.
   */
  const showsSceneParticipation = (label: string): boolean => {
    const narration = narrationOnly(rawNarrative)
    const card = (characterCodex as any[]).find(
      (c) =>
        normalizeEntityName(c?.canonical_name || '') === normalizeEntityName(label) ||
        (c?.aliases || []).some((a: string) => normalizeEntityName(a) === normalizeEntityName(label)),
    )
    const surfaces = card
      ? ([card.canonical_name, ...(card.aliases || [])].filter(Boolean) as string[])
      : [label]
    return surfaces.some(
      (surface) =>
        showsParticipationInPassage(surface, rawNarrative) ||
        hasSceneParticipationGrammar(surface, narration, { evidence: 'action' }),
    )
  }
  parsed.present_characters = (() => {
    // Phase 1: on a continuation, new admits come from the endpoint judge we
    // already pay for. Prior cast still carries (quiet people stay). Scene-break
    // is still the endpoint cast. Witness present_characters is the outage
    // fallback only — mixing it in on the happy path was the Isolde/Lyra class.
    const candidates = mergePresenceCandidates({
      sceneBroke,
      endpointAvailable: endpointAdjudication.available,
      endpointPresent: endpointPresenceNames,
      priorPresent,
      witnessPresent: parsed.present_characters || [],
      partyNames,
    })
    // ONE CARD, ONE SEAT.
    //
    // The scene-state layer already collapses a card's surfaces; this list --
    // the one written to the event, rendered in the app, and read by the travel
    // and relationship pickers -- did not. So a live save seated "King" and
    // "King Aldric" side by side for twelve turns, and the narrator was told
    // there were two men at the table.
    //
    // The card's own aliases are the authority, so no global list of honorifics
    // is needed and a world's invented titles work the same way.
    const identityOf = (name: string): string | null =>
      codexIdentityBySurface.get(normalizeEntityName(name)) || null
    const departed = new Set(
      (parsed.characters_departed || []).map((n) => presenceKeyOf(identityOf(n) || n)).filter(Boolean),
    )
    const out: string[] = []
    const seen = new Set<string>()
    for (const name of candidates) {
      const identity = identityOf(name)
      const key = presenceKeyOf(identity || name)
      if (!key || seen.has(key) || departed.has(key)) continue
      if (playerPresenceKey && key === playerPresenceKey) continue
      // A player-authored transition (free-form or the travel control) is
      // authoritative about who did *not* automatically come along. The witness
      // can still introduce a new local in the destination, and explicit
      // travelling companions remain below, but stale names from the room left
      // behind cannot survive merely because the model mentioned them in a cutaway.
      if (playerForcesFreshCast && priorPresenceKeys.has(key) && !partyByKey.has(key)) continue
      // A known city, room, landmark, etc. is never a member of the scene cast.
      // Bias toward the location meaning on a collision; an actual character with
      // that unusual name needs an explicit card and can be resolved deliberately.
      if (knownPlacePresenceKeys.has(normalizeEntityName(name))) continue
      // A structured solo/smaller-party journey is authoritative: companions the
      // player deliberately left behind cannot leak into the destination merely
      // because the witness repeated a name from the previous scene.
      if (explicitTravelParty && priorPartyKeys.has(key) && !explicitTravelParty.has(key)) continue
      const familyLabel = !presenceIsKnown(name) ? familyPresenceLabel(name) : null
      if (!presenceIsKnown(name) && isGenericLabel(name) && !familyLabel) continue
      // ONE GATE, FOR EVERYONE.
      //
      // The evidence requirement below used to apply only to names with no
      // codex card. A carded character therefore entered the scene on nothing
      // but a metadata field — which is exactly the failure the scene-state
      // layer was hardened against a layer down, while THIS list, the one
      // written to the event and rendered in the app, kept letting them in.
      //
      // Carrying somebody forward is still free: a quiet character does not
      // flicker out. Only ARRIVING needs a reason, and it is the same reason
      // for the palace guard and for the king.
      const carried = priorPresenceKeys.has(key) || partyByKey.has(key)
      if (!carried && elsewherePresenceKeys.has(key)) {
        heldElsewherePresence.push(name)
        continue
      }
      if (!carried && endpointRefusedKeys.has(key)) {
        heldUncorroboratedPresence.push(name)
        continue
      }
      if (!carried && !familyLabel && !endpointPresenceKeys.has(key) && !showsSceneParticipation(name)) {
        heldUncorroboratedPresence.push(name)
        continue
      }
      // An unknown participant is useful immediately as a witnessed scene fact,
      // but only when prose independently shows person-specific grammar. This
      // keeps automatic discovery (speech/action/body-language) while holding a
      // capitalization-only metadata guess out of travel, codex, and graph state.
      if (!presenceIsKnown(name) && !familyLabel && !independentlyCorroboratedPeople.has(normalizeEntityName(name))) {
        heldUncorroboratedPresence.push(name)
        continue
      }
      // A grounded-world metaphor ("the ghost in the doorway") is prose about
      // an existing person, not an unknown scene participant. Do not let a
      // witness result turn it into a durable character/entity. Carded beings
      // and supernatural-capable premises are allowed by the shared classifier.
      if (
        !presenceIsKnown(name) &&
        classifyChoiceGrounding(name, choiceGroundingContext).some((issue) => issue.type === 'ungrounded_being')
      ) {
        blockedUngroundedPresence.push(name)
        continue
      }
      seen.add(key)
      // A carded person is shown under their card's canonical name, never
      // whichever surface this passage happened to reach for.
      out.push(identity || familyLabel || presenceDisplayOf(name))
      if (out.length >= 12) break
    }
    return out
  })()
  if (blockedUngroundedPresence.length > 0) {
    log.warn('presence.ungrounded_being_blocked', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      labels: blockedUngroundedPresence,
    })
  }
  if (heldUncorroboratedPresence.length > 0) {
    log.info('presence.uncorroborated_held', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      labels: heldUncorroboratedPresence,
    })
  }
  if (heldElsewherePresence.length > 0) {
    log.info('presence.held_elsewhere', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      labels: heldElsewherePresence,
    })
  }
  if (session.is_sentient) {
    const aiName =
      (characterCodex as any[]).find((c) => c.is_protagonist)?.canonical_name || session.protagonist?.name || null
    if (aiName && !parsed.present_characters.some((n) => presenceKeyOf(n) === presenceKeyOf(aiName))) {
      parsed.present_characters = [aiName, ...parsed.present_characters].slice(0, 12)
    }
  }
  if (blockedLifeStateKeys.size) {
    parsed.present_characters = parsed.present_characters.filter((name) => !blockedLifeStateKeys.has(normalizeEntityName(name)))
  }

  // ── SCENE STATE ─────────────────────────────────────────────────────────
  // Fold this turn into the authoritative model of the present moment. The cast
  // is a closed set: carrying someone forward is free, but ADMITTING someone new
  // requires justification. Previously that bar applied only to names with no
  // codex card, so an existing character could be teleported into any room by a
  // single hallucinated metadata field and then carried there indefinitely.
  //
  // The bar for a carded newcomer is deliberately the weakest sound one: the
  // prose has to mention them at all. A character the narration never names did
  // not walk into the room this turn.
  const proseCorroborated = (() => {
    const text = ` ${rawNarrative.toLowerCase().replace(/[^a-z0-9\s'-]+/g, ' ').replace(/\s+/g, ' ')} `
    const corroborated = new Set<string>(independentlyCorroboratedPeople)
    for (const name of independentlyCorroboratedPeople) corroborated.add(sceneIdentityKey(name))
    // Endpoint (a)∧(b)∧(c) is the corroboration for anyone the judge admitted.
    // Scene-break seq 38 paid for `Tomas hasn't moved` and the verb-list then
    // recorded `uncorroborated_arrival`. Continuations now use the same seed so
    // a verified arrival is not asked to also beat ACTION_VERBS adjacency.
    if (endpointAdjudication.available && endpointAdjudication.playerViewpointAtEnd) {
      const seeded: string[] = []
      for (const verdict of endpointAdjudication.citationVerdicts) {
        if (!verdict.a || !verdict.b || !verdict.c) continue
        const presenceKey = normalizeEntityName(verdict.name)
        const identityKey = sceneIdentityKey(verdict.name)
        if (presenceKey) corroborated.add(presenceKey)
        if (identityKey) corroborated.add(identityKey)
        seeded.push(verdict.name)
      }
      if (seeded.length > 0) {
        log.info('presence.endpoint_corroborated', {
          instanceId: idString(instanceId),
          sequence: nextSequence,
          labels: seeded.slice(0, 12),
        })
      }
    }
    // Being NAMED is not being PRESENT. An earlier version accepted any
    // occurrence of the name, and a passing reference to something a character
    // had said a day's ride away ("the rations Bram had noted") put him at the
    // top of a ruined watchtower, where carry-forward kept him for the rest of
    // the scene. Require the prose to show the person actually participating —
    // speaking, acting, being addressed — using the same evidence patterns the
    // trackable-mention gate uses, so the two can never disagree.
    const mentioned = (surface: string): boolean => {
      const phrase = String(surface || '').trim()
      if (normalizeEntityName(phrase).length < 3) return false
      // Structural shape first (any sentence where this person is the subject),
      // then the ACTION half of the pattern list. The IDENTITY half is not
      // consulted here: an appositive, a title-name or a possessive kinship
      // phrase proves who somebody is, never that they are in the room, and
      // running it over a whole passage is how "Mara, my sister, had been gone
      // for years" corroborated Mara's arrival. openingCast keeps the full
      // grammar — the authored seed has no judge to delegate identity to.
      if (showsParticipationInPassage(phrase, rawNarrative)) return true
      if (hasSceneParticipationGrammar(phrase, narrationOnly(rawNarrative), { evidence: 'action' })) return true
      // Prose names a titled cast member bare ("Ardren" for Lord Ardren), so
      // test the distinctive tokens too — still against scene-participation
      // grammar, never against a bare occurrence.
      for (const token of phrase.split(/\s+/)) {
        const normalized = normalizeEntityName(token)
        if (normalized.length < 3 || PRESENCE_TITLE_WORDS.has(normalized)) continue
        if (showsParticipationInPassage(token, rawNarrative)) return true
        if (hasSceneParticipationGrammar(token, narrationOnly(rawNarrative), { evidence: 'action' })) return true
      }
      return false
    }
    for (const name of parsed.present_characters || []) {
      const presenceKey = normalizeEntityName(name)
      if (!presenceKey || corroborated.has(presenceKey)) continue
      // The judge already read this passage and rejected this person's own
      // citation. A weaker scan running afterwards must not overturn it — that
      // ordering is how a verified "no" became a "yes" for eight turns.
      if (endpointRefusedKeys.has(presenceKeyOf(name)) && !priorPresenceKeys.has(presenceKeyOf(name))) continue
      const card = (characterCodex as any[]).find(
        (c) =>
          normalizeEntityName(c?.canonical_name || '') === presenceKey ||
          (c?.aliases || []).some((a: string) => normalizeEntityName(a) === presenceKey),
      )
      const surfaces = card
        ? ([card.canonical_name, ...(card.aliases || [])].filter(Boolean) as string[])
        : [name]
      // Scene membership is keyed title-insensitively ("Crown Prince Doran" and
      // "Doran" are one man), so the corroboration set must answer to the SAME
      // key or every titled character is refused entry to their own scene.
      if (surfaces.some(mentioned)) {
        corroborated.add(presenceKey)
        corroborated.add(sceneIdentityKey(name))
      }
    }
    return corroborated
  })()

  // The player is never a member of their own scene cast. The existing presence
  // filter keys off the protagonist CARD, which does not exist on the opening
  // turns — so name the persona/protagonist directly rather than relying on a
  // card that may not have been minted yet.
  const sceneExcludedKeys = (() => {
    const keys = new Set<string>()
    for (const raw of [
      choiceProtagonist?.name,
      ...(choiceProtagonist?.aliases || []),
      session.persona_snapshot?.name,
      session.protagonist?.name,
      ...(session.is_sentient ? [] : [(characterCodex as any[]).find((c) => c?.is_protagonist)?.canonical_name]),
    ]) {
      const full = normalizeEntityName(String(raw || ''))
      if (!full) continue
      keys.add(full)
      // The prose calls the protagonist "Aurelian" while the persona is
      // "Aurelian Marek", so a whole-name comparison never matches and the
      // player ends up listed as a member of their own scene.
      for (const token of full.split(' ')) {
        if (token.length >= 3 && !PRESENCE_TITLE_WORDS.has(token)) keys.add(token)
      }
    }
    return keys
  })()

  const verifiedPhysicalCloses = (() => {
    const haystack = ` ${`${rawNarrative} ${parsedPlayerInput.raw}`
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, ' ')
      .replace(/\s+/g, ' ')} `
    const kept: string[] = []
    for (const close of parsed.physical_state_closed || []) {
      const needle = String(close?.evidence || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      // Too short to be a real citation, or simply not in the text.
      if (needle.split(' ').filter((w) => w.length > 2).length < 2) continue
      if (!haystack.includes(` ${needle} `) && !haystack.includes(needle)) {
        log.info('scene_state.close_rejected', {
          instanceId: idString(instanceId),
          sequence: nextSequence,
          statement: close?.statement,
          evidence: close?.evidence,
        })
        continue
      }
      kept.push(String(close.statement))
    }
    return kept
  })()

  // True while the only prose behind us is the AUTHORED OPENING, so the room has
  // never been furnished by a generated turn.
  const openingScene =
    !packet.sceneState ||
    (packet.sceneState.cast.length === 0 &&
      recentEvents.filter((e: any) => String(e?.data?.ai_response || '').trim()).length <= 1)

  // The AUTHORED OPENING furnishes the room, and it is the one piece of prose in
  // the world that is source canon rather than model output. The opening turn had
  // been trusting the extractor's report for its cast — so a character the author
  // explicitly placed in the scene ("Your sister Neva leans against the hearth")
  // was simply absent if that one cheap pass failed to list her. The closed-set
  // rule then made the omission permanent, and the scene-state block went on to
  // tell the narrator "Nobody else is present" — which is how a live run had the
  // narrator write the player's sister out of the hall she was standing in.
  //
  // Seed the opening cast from the codex cards the opening prose actually shows
  // participating. Same evidence bar as every other admission, so a character the
  // opening only NAMES in passing still has to earn their way in.
  const openingCast: Array<{ name: string }> = (() => {
    if (!openingScene) return []
    const authored = authoredOpeningForChoice((recentEvents || []))
      || String(witnessOf((recentEvents || []).find((event: any) => event?.data?.model_used === 'seed')).ai_response || '')
    if (!authored.trim()) return []
    const out: Array<{ name: string }> = []
    for (const card of (characterCodex as any[]) || []) {
      const canonical = String(card?.canonical_name || '').trim()
      if (!canonical || card?.is_protagonist) continue
      if (sceneExcludedKeys.has(normalizeEntityName(canonical))) continue
      // The author writes a card's full name on one line and its bare form on the
      // next, so test every surface the card answers to plus its distinctive
      // tokens — "Neva" is how the opening names "Neva Vale".
      const surfaces = new Set<string>([canonical, ...((card?.aliases || []) as string[])])
      for (const surface of [...surfaces]) {
        for (const token of String(surface).split(/\s+/)) {
          if (normalizeEntityName(token).length >= 3 && !PRESENCE_TITLE_WORDS.has(normalizeEntityName(token))) {
            surfaces.add(token)
          }
        }
      }
      if ([...surfaces].some((surface) => hasSceneParticipationGrammar(surface, authored))) {
        out.push({ name: canonical })
      }
    }
    return out
  })()

  const sceneDerivation = deriveNextSceneState({
    prior: packet.sceneState,
    sequence: nextSequence,
    sceneBroke,
    place: locationAnchor
      ? { entity_id: (locationAnchor as any).entity_id ?? null, name: (locationAnchor as any).name || '' }
      : null,
    reportedPresent: [
      ...(parsed.present_characters || [])
        .filter((name) => !sceneExcludedKeys.has(normalizeEntityName(name)))
        .map((name) => ({ name })),
      ...openingCast,
    ],
    departed: parsed.characters_departed || [],
    corroborated: proseCorroborated,
    travelParty: partyNames,
    physicalOpened: (parsed.physical_state_opened || []).map((fact) => ({
      kind: fact.kind,
      statement: fact.statement,
      actors: fact.actors || [],
      since_sequence: nextSequence,
    })),
    // A close is honored only when its excerpt is really in the text. Asked
    // "which of these ended?", a small model echoes the whole list back — on a
    // live run it closed a collar grip on the very turn the player wrote "I hold
    // him tighter". Requiring a citation is the same machine-checked discipline
    // this codebase already applies to location and bond evidence.
    physicalClosed: verifiedPhysicalCloses,
    protagonistNames: [...sceneExcludedKeys],
    // The authored opening furnishes the room; nothing else has yet.
    openingScene,
    // One person, one seat. The codex already knows "Harbourmaster Ollen" and
    // "Ollen" are the same man — the cast just had no way to ask.
    resolveIdentity: (name: string) => codexIdentityBySurface.get(normalizeEntityName(name)) || null,
  })
  const sceneState = sceneDerivation.state
  log.info('scene_state.derived', {
    instanceId: idString(instanceId),
    sequence: nextSequence,
    broke: sceneBroke,
    cast: sceneState.cast.map((c) => c.name),
    physIn: (packet.sceneState?.physical || []).map((f) => f.statement),
    physOpened: (parsed.physical_state_opened || []).map((f) => f.statement),
    physClosed: verifiedPhysicalCloses,
    physOut: sceneState.physical.map((f) => f.statement),
  })
  // The scene roster is now the authority, so presence follows it rather than
  // the other way round — one list, one writer, no second opinion for the UI.
  parsed.present_characters = sceneState.cast.map((member) => member.name)
  if (sceneDerivation.contradictions.length > 0) {
    log.warn('scene_state.contradictions', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      contradictions: sceneDerivation.contradictions,
    })
    for (const contradiction of sceneDerivation.contradictions.slice(0, 4)) {
      void recordAnomaly({
        instanceId: instanceOid,
        playerId: playerOid,
        eventId: null,
        sequence: nextSequence,
        type: 'scene_contradiction',
        severity: 'warn',
        details: `${contradiction.kind}: ${contradiction.details}`,
      })
    }
  }

  const presenceSceneMs = Date.now() - presenceSceneStartedAt

  // WITNESS → ENTITY-STUB tier: every present person the scene just showed who
  // isn't already a codex card gets a lightweight stub entity before the turn is
  // released. Codex extraction remains async below, but stubs must exist before
  // the next turn can start so kinship/choice/memory graph reads do not race.
  const stubsStartedAt = Date.now()
  const knownCardNames = new Set<string>()
  for (const c of (characterCodex as any[]) || []) {
    if (!c?.canonical_name) continue
    knownCardNames.add(normalizeEntityName(c.canonical_name))
    for (const a of (c.aliases || []) as string[]) {
      const n = normalizeEntityName(a)
      if (n) knownCardNames.add(n)
    }
  }
  if (session.is_sentient) {
    if (session.persona_snapshot?.name) {
      knownCardNames.add(normalizeEntityName(session.persona_snapshot.name))
    }
    const selfIntro = detectSelfIntroName(parsedPlayerInput.raw)
    if (selfIntro) knownCardNames.add(normalizeEntityName(selfIntro))
  }
  const presenceGapExcludes: string[] = []
  if (session.is_sentient && session.persona_snapshot?.name) {
    presenceGapExcludes.push(session.persona_snapshot.name)
  }
  const selfIntroForGap = session.is_sentient ? detectSelfIntroName(parsedPlayerInput.raw) : null
  if (selfIntroForGap) presenceGapExcludes.push(selfIntroForGap)
  // Prose refers to a titled cast member by their bare name ("Ardren" for Lord
  // Ardren, "Holt" for Bram Holt). The gap classifier compares on exact
  // normalized names, so it reported those as untracked strangers on EVERY
  // turn — logging a false anomaly each time and, worse, minting a `bram` stub
  // entity beside the real `bram holt` card. That is the same identity split
  // that froze a whole playthrough, arriving by a different door. Exclude every
  // distinctive token of anyone already in the scene or on a card.
  for (const name of [...sceneState.cast.map((m) => m.name), ...knownCardNames]) {
    const normalized = normalizeEntityName(String(name || ''))
    if (!normalized) continue
    presenceGapExcludes.push(normalized)
    for (const token of normalized.split(' ')) {
      if (token.length >= 3 && !PRESENCE_TITLE_WORDS.has(token)) presenceGapExcludes.push(token)
    }
  }
  // Backend-OWNED trackable mentions: classify the turn's presence/codex gaps into
  // confidence tiers. Only CONFIRMED (a person-grammar signal: speech/action verb,
  // address, appositive, title, or possessive-kinship) joins present_characters and
  // mints stubs — see isActionableMention. Probable/mentioned_only are NOT actionable:
  // candidates are keyed on capitalization alone, so a repeated capitalized adverb
  // ("Downstairs") would otherwise be stubbed as a person. The signal gate kills that
  // class without a stop-word denylist. Off TTFT — prose already streamed.
  const classifiedMentions = classifyPresenceCodexGaps(rawNarrative, {
    present: parsed.present_characters,
    codex: [...knownCardNames],
    exclude: [...presenceGapExcludes, ...knownPlacePresenceKeys],
  })
  const adjudicatedCandidateKeys = new Set(entityCandidates.map((candidate) => normalizeEntityName(candidate.key)))
  const actionableMentions = classifiedMentions
    .filter(isActionableMention)
    // The late gap backstop is allowed to discover a candidate only once. If
    // the semantic judge already examined it, never let this second path undo a
    // not_person/uncertain verdict and mint the very stub the gate rejected.
    .filter((mention) =>
      !entityAdjudication.available ||
      !adjudicatedCandidateKeys.has(normalizeEntityName(mention.key)) ||
      independentlyCorroboratedPeople.has(normalizeEntityName(mention.key)),
    )
  // Never offer the player a "track this person" underline for someone already
  // standing in the room. The gap classifier compares on a plain normalization,
  // so it reports the bare surname of a titled cast member as an untracked
  // stranger; the cast's own identity key is what settles who is already here.
  const sceneCastKeys = new Set(sceneState.cast.map((member) => sceneIdentityKey(member.name)))
  const trackableMentions = actionableMentions
    .filter((m) => {
      const k = sceneIdentityKey(m.display)
      return !!k && !sceneCastKeys.has(k) && !sceneExcludedKeys.has(k)
    })
    .map((m) => ({
      key: m.key,
      display: m.display,
      tier: m.tier,
      evidence: m.evidence,
    }))
  const presentGaps = actionableMentions
    // Do not let the late walk-on promotion path undo endpoint verification on
    // a boundary. It is allowed only when the same evidence witness placed the
    // person with the player at the end of the prose.
    .filter((mention) => !sceneBroke || !endpointAdjudication.available || endpointPresenceKeys.has(presenceKeyOf(mention.display)))
  if (presentGaps.length) {
    // Admit late walk-ons THROUGH scene state, never alongside it. This used to
    // push straight onto present_characters after the cast was already closed,
    // and it keyed on a plain normalization — so "Ardren" and "Holt" were
    // appended next to "Lord Ardren" and "Bram Holt" and the same two men stood
    // in the room four times. A second writer to presence is the exact problem
    // scene state exists to remove; these are corroborated arrivals by
    // construction (isActionableMention requires person-grammar in the prose),
    // so they join the cast under the cast's own identity key.
    const presentSeen = new Set(sceneState.cast.map((member) => sceneIdentityKey(member.name)))
    for (const gap of presentGaps) {
      if (sceneState.cast.length >= 12) break
      const gapKey = sceneIdentityKey(gap.display)
      if (!gap.key || !gapKey || presentSeen.has(gapKey)) continue
      if (sceneExcludedKeys.has(gapKey)) continue
      presentSeen.add(gapKey)
      sceneState.cast.push({
        entity_id: null,
        name: gap.display,
        since_sequence: nextSequence,
        source: 'arrival',
      })
    }
    parsed.present_characters = sceneState.cast.map((member) => member.name)
    log.info('presence.gaps.stubbed.live', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      gaps: presentGaps.map((g) => `${g.key}:${g.tier}`).slice(0, 8),
      mentioned_only: classifiedMentions
        .filter((m) => m.tier === 'mentioned_only')
        .map((m) => m.key)
        .slice(0, 8),
    })
  }
  // Witness-tier provenance: confidence per stub from the presence tier (confirmed
  // > probable), plus this turn's event + place, so a stub can later wake by name,
  // kin edge, or returning to where it was seen (see entity stub lifecycle, §5).
  const eventId = new ObjectId()
  const stubConfidenceByName = new Map<string, number>()
  for (const m of classifiedMentions) {
    if (m.tier === 'confirmed') stubConfidenceByName.set(m.key, 0.9)
    else if (m.tier === 'probable') stubConfidenceByName.set(m.key, 0.6)
  }
  const stubResult = await entityGraphService
    .ensureSceneParticipantStubs({
      instanceId,
      playerId,
      sequence: nextSequence,
      presentNames: parsed.present_characters,
      knownCardNames,
      sourceEventId: eventId,
      locationEntityId: locationAnchor?.entity_id ?? null,
      confidenceByName: stubConfidenceByName,
    })
    .catch((err) => {
      console.warn('scene participant stubs skipped:', (err as Error).message)
      return { ensured: [] as string[], promoted: [] as string[] }
    })
  if (stubResult.ensured.length) {
    log.info('scene.participant.stubs', {
      instanceId: idString(instanceId),
      sequence: nextSequence,
      ensured: stubResult.ensured,
    })
  }
  entityGraphService
    .archiveStaleStubs({ instanceId, sequence: nextSequence })
    .then((res) => {
      if (res.archived > 0 || res.anchored > 0 || res.dormant > 0) {
        log.info('scene.participant.stubs.reconciled', {
          instanceId: idString(instanceId),
          sequence: nextSequence,
          archived: res.archived,
          anchored: res.anchored,
          dormant: res.dormant,
        })
      }
    })
    .catch((err) => {
      console.warn('stale stub archival skipped:', (err as Error).message)
    })
  const stubsMs = Date.now() - stubsStartedAt

  const timeAnchorStartedAt = Date.now()
  const timeAnchor = await timeService.anchorForNextEvent({
    instanceId,
    templateId: String(session.template_id),
    previous: currentTimeAnchor || session.current_time_anchor || null,
    previousEventId,
    sequence: nextSequence,
    realTime: eventCreatedAt,
    timeAdvancedLabel: effectiveTimeAdvance,
    eventTimeLabel: effectiveTimeAdvance || undefined,
    timelineId: session.active_timeline_id || currentTimeAnchor?.timeline_id || null,
  })
  timeMs += Date.now() - timeAnchorStartedAt

  // A valid same-turn result has already answered this question; its negative
  // also zeroed currentTurnScore, preventing the lexicon from rearming momentum.
  // Off the TTFT path (the prose already streamed): for a fallback borderline turn, ask
  // the cheap intent judge whether the PLAYER expressed sexual intent in clean
  // language the lexicon missed. This does NOT change the turn that just streamed;
  // it persists `nsfw_intent` so scoreScene's momentum routes the NEXT turn to the
  // explicit model. Gated + fail-safe: classifyBorderlineIntent returns 'sfw' when
  // disabled or on any error. Scene momentum and the Ardent preference can select
  // a model for THIS turn, but neither is proof that this particular turn should
  // perpetuate NSFW routing.
  const contentIntentStartedAt = borderlineForIntent ? Date.now() : undefined
  const judgedNsfwIntent = borderlineForIntent ? (await classifyBorderlineIntent(classifyText)) === 'nsfw' : false
  const contentIntentMs =
    contentIntentStartedAt === undefined ? undefined : Date.now() - contentIntentStartedAt
  // The router was still answering when this turn routed. The request kept
  // running, so its answer is read here instead of being thrown away: a late
  // "yes" still persists this turn's intent, which is what routes the NEXT turn.
  const lateRouterIntent = sameTurnRouterTrace.started && sameTurnRouterTrace.fallback === 'late'
    ? await intentRouter.lateResult(LATE_ROUTER_INTENT_WAIT_MS)
    : undefined
  // Logged apart from `same_turn_router`: the trace above is what this turn
  // routed on and never changes, this is what the router finally said.
  const lateRouterLogFields = lateRouterIntent
    ? { same_turn_router_late: { sexual: lateRouterIntent.sexual, ms: lateRouterIntent.ms } }
    : {}
  const sameTurnNsfwIntent = routerSettled && sameTurnRouterTrace.sexual === true
  const { nsfwIntent, source: nsfwIntentSource } = resolveNsfwIntent({
    onTimeSexual: sameTurnNsfwIntent, lateSexual: lateRouterIntent?.sexual,
    judgedIntent: judgedNsfwIntent, currentTurnScore,
  })

  // Ledger this turn's location changes (anchor + containment + state + enduring
  // facts), authority-tagged, so the place graph is a rebuildable projection like
  // codex_deltas/relation_assertions. Containment/state/facts are witness-derived →
  // narrator authority; the ANCHOR (the move) carries the real move provenance, so a
  // player-narrated relocation the witness under-flagged is still ledgered (and
  // outranks a narrator one on rebuild).
  const locationDeltas: import('../../src/models/world-event.model').LocationDeltaDoc[] = []
  if (locationAnchor?.name && (viewpointMoved || sceneEstablishedLocation)) {
    locationDeltas.push({
      type: 'location_anchor',
      name: locationAnchor.name,
      source: locationSource,
      confidence: locationConfidence,
      sequence: nextSequence,
    })
  }
  if (approvedContainmentHint) {
    locationDeltas.push({
      type: 'containment',
      name: approvedContainmentHint,
      source: 'narrator',
      confidence: 0.9,
      sequence: nextSequence,
    })
  }
  for (const s of parsed.location_state_changes || []) {
    locationDeltas.push({
      type: 'location_state',
      name: s,
      source: 'narrator',
      confidence: 0.9,
      sequence: nextSequence,
    })
  }
  for (const f of parsed.location_permanent_facts || []) {
    locationDeltas.push({
      type: 'location_fact',
      name: f,
      source: 'narrator',
      confidence: 0.9,
      sequence: nextSequence,
    })
  }

  // The stream has conclusively ended. Persist the sidecar on THIS player turn
  // if it was eligible; waiting here can only defer back-office completion, not
  // first token, visible prose, choices, or a completed response. The extractor
  // itself fails closed to [], so this cannot fail the canonical event.
  const interactionSignalWaitStartedAt = Date.now()
  const interactionSignals = interactionSignalPromise
    ? await interactionSignalPromise
    : []
  // Only the time the TAIL waited: the call started during context assembly, so
  // an already-settled signal costs ~0 here.
  const interactionSignalWaitMs = interactionSignalPromise
    ? Date.now() - interactionSignalWaitStartedAt
    : undefined

  const eventInsertStartedAt = Date.now()
  const projectionContext = {
    player_input: parsedPlayerInput.raw,
    ...(session.is_sentient && detectSelfIntroName(parsedPlayerInput.raw)
      ? { player_self_name: detectSelfIntroName(parsedPlayerInput.raw)! } : {}),
    anomalies: { stubNames: stubResult.ensured, droppedChoices: choiceDropped,
      ...(locationAnchor?.name ? { locationAnchorName: locationAnchor.name } : {}),
      ...(parsed.current_location ? { witnessLocationName: parsed.current_location } : {}),
      excludeNames: presenceGapExcludes },
    signals: {
      movement: { detected: confirmedWorldAction?.kind === 'travel' || parsed.player_travel_confirmed === true ||
        parsed.viewpoint_moved === true || locationDecision.transitionCorroborated || !!locationDecision.sceneAnchor,
        committed: !!locationAnchor?.name && viewpointMoved, source: moveSource, confidence: moveConfidence },
      time: { detected: !!(witnessTimeLabel || playerTimeLabel || timeAdvanceLabel), committed: !!effectiveTimeAdvance,
        ...(timeSource ? { source: timeSource } : {}), ...(timeSource ? { confidence: timeConfidence } : {}) },
      party: { detected: partyJoinsDetected, committedConfidences: freshPartyJoinConfidences },
      presence: (() => {
        const verdicts = endpointAdjudication.citationVerdicts
        const castKeys = new Set((parsed.present_characters || []).map(presenceKeyOf).filter(Boolean))
        return { detected: verdicts.length,
          committed: verdicts.filter((v) => citationAdmitsToPresent(v) && castKeys.has(presenceKeyOf(v.name))).length,
          ...(verdicts.length ? { by_tier: { canon: verdicts.filter((v) => v.a && v.b && v.c).length,
            hint: verdicts.filter((v) => v.a && !(v.b && v.c)).length, hidden: verdicts.filter((v) => !v.a).length } } : {}) }
      })(),
      playerCorrected: parsedPlayerInput.corrections.length > 0,
    },
  }

  const event = {
    _id: eventId,
    instance_id: instanceOid,
    player_id: playerOid,
    sequence: nextSequence,
    type:
      timeAdvanceLabel && !confirmedWorldAction
        ? 'calendar_tick'
        : isTravel
          ? 'travel'
          : parsed.scene_tag === 'intimate'
            ? 'intimate'
            : 'narration',
    data: {
      player_input: storedPlayerInput,
      player_spoken_input: storedPlayerSpokenInput,
      player_narration_facts: storedPlayerNarrationFacts,
      // §5: the hidden English copy of a non-English turn, or `witness_status`
      // on failure; both keys are omitted on an English turn, whose document is
      // byte-identical to before.
      ...witnessEventFields({
        language: witnessLanguage,
        accepted: acceptedWitness,
        choices: choicesEn,
      }),
      ...(interactionSignals.length ? { interaction_signals: interactionSignals } : {}),
      ...(characterLifecycleDeltas.length ? { character_lifecycle_deltas: characterLifecycleDeltas } : {}),
      ...(confirmedWorldAction ? { world_action: confirmedWorldAction } : {}),
      spoken_lines: detectSpokenLines(parsed.narrative, storedPlayerSpokenInput),
      media_revision: mediaRevision(parsed.narrative, storedPlayerInput),
      ai_response: parsed.narrative,
      beat_ledger: parsed.beat_ledger,
      choices: parsed.choices,
      milestone: parsed.milestone,
      present_characters: parsed.present_characters,
      // The authoritative present moment. Stored on the event so it rewinds for
      // free — deleting turns restores the previous snapshot with no repair.
      scene_state: sceneState,
      trackable_mentions: trackableMentions,
      ...(locationDeltas.length ? { location_deltas: locationDeltas } : {}),
      ...(effectiveTimeAdvance ? { time_advanced: effectiveTimeAdvance } : {}),
      ...(effectiveTimeAdvance && timeSource
        ? {
            time_delta: {
              label: effectiveTimeAdvance,
              source: timeSource,
              confidence: timeConfidence,
              sequence: nextSequence,
            },
          }
        : {}),
      ...(isTravel && currentLocation && resolvedLocation
        ? { travel: { from: currentLocation.name, to: resolvedLocation.name } }
        : {}),
      ...(fateThread ? { fate_thread: fateThread } : {}),
      replay_variants: [
        {
          id: `base_${Date.now()}`,
          narrative: parsed.narrative,
          model_used: modelId,
          created_at: new Date(),
          source: 'base',
          choices: parsed.choices,
          // §5/§7: the variant carries its own English prose, player text and
          // choices, so selecting or re-running it keeps the same witness.
          ...replayWitnessFields({
            language: witnessLanguage,
            accepted: acceptedWitness,
            choices: choicesEn,
          }),
          present_characters: parsed.present_characters,
          beat_ledger: parsed.beat_ledger,
          retrieval_profile: {
            lore_top_k: session.max_lore_results || 10,
            memory_top_k: session.max_context_memories || 25,
            recent_event_window: 6,
          },
        },
      ],
      selected_replay_index: 0,
      state_mutations: parsed.state_mutations,
      flag_mutations: parsed.flag_mutations,
      model_used: modelId,
      ...(modelId !== requestedModelId ? { requested_model: requestedModelId } : {}),
      ...(fallbackAttempts.length ? { fallback_attempts: fallbackAttempts } : {}),
      tokens_in: countTokens(JSON.stringify(narrationPrompt.messages)),
      tokens_out: countTokens(parsed.narrative),
      prose_hygiene_issues: proseHygieneIssues,
      codex_projection_status: 'pending' as const,
      codex_projection_context: projectionContext,
    },
    is_user_edited: false,
    edit_history: [],
    scene_tag: parsed.scene_tag,
    ...(nsfwIntent ? { nsfw_intent: true, nsfw_intent_source: nsfwIntentSource } : {}),
    ...(sameTurnNsfwIntent ? { nsfw_intent_router_source: 'same_turn_router' as const } : {}),
    time_anchor: timeAnchor,
    location_anchor: locationAnchor,
    created_at: eventCreatedAt,
  }

  await mongoColl.events().insertOne(event)
  const eventInsertMs = Date.now() - eventInsertStartedAt
  const eventIdStr = idString(event._id)
  const postInsertStartedAt = Date.now()
  const sceneTag = parsed.scene_tag
  const currentScene = session.current_scene
  const sameScene = currentScene.tag === sceneTag
  const rawTurnCount = sameScene ? currentScene.turn_count + 1 : 1
  // Summarize a scene in NON-OVERLAPPING blocks: once a same-type scene reaches
  // the block size, fold those turns into one recap and RESET the counter — so
  // we don't re-summarize the trailing window on every subsequent turn (which
  // previously burned an LLM call per turn and piled up overlapping rows).
  const shouldSummarize = sameScene && rawTurnCount >= SCENE_SUMMARY_BLOCK
  const newTurnCount = shouldSummarize ? 0 : rawTurnCount

  // Both are measured inside the block below and both may be missing if it
  // throws, so they are declared here: a failed tail still writes its log row.
  let loggedAt: number | undefined
  let postInsertMs: number | undefined
  let sessionWriteMs: number | undefined

  try {
  await publishSpokenLines(event).catch(() => {})
  // Materialize only after the event is durable; the ledger remains source of
  // truth and rewind/replay reconstructs this projection from surviving rows.
  await characterCodexService.applyLifecycleDeltas({
    instanceId,
    deltas: characterLifecycleDeltas,
  }).catch((err) => {
    log.warn('character.lifecycle_projection_failed', { instanceId, error: (err as Error).message })
  })
  try {
  await stagePostProcess({
    instanceId,
    playerId,
    eventId: eventIdStr,
    kind: 'memory_curation',
    payload: {
      instanceId, playerId, eventId: eventIdStr,
      // §8: the memory pass reads the hidden English copy (player text and
      // prose), and the previous turn's English via `witnessOf` — a reader of
      // the event, never of this turn's variables.
      playerInput: parsedPlayerInput.raw,
      playerSpokenInput: parsedPlayerInput.spoken,
      playerNarrationFacts: parsedPlayerInput.narrationFacts,
      aiResponse: rawNarrative,
      precedingAiResponse: witnessOf(recentEvents[recentEvents.length - 1]).ai_response || null,
      sceneTag: parsed.scene_tag,
      isSentient: !!session.is_sentient,
      playerPersonaName: session.persona_snapshot?.name || null,
      protagonistName: (characterCodex as any[]).find((c) => c.is_protagonist)?.canonical_name || session.protagonist?.name || null,
    },
  })
  await stagePostProcess({
    instanceId,
    playerId,
    eventId: eventIdStr,
    kind: 'character_projection',
    payload: { instanceId, playerId, eventId: eventIdStr },
  })
  } catch (err) {
    // The canonical event is already durable. Never turn an outbox outage into
    // a player-visible tail failure; the periodic repair worker will reconcile it.
    console.error('post-process outbox staging failed:', (err as Error).message)
  }

  // Refresh the materialized location_stats projection for the place this turn was
  // anchored to — AFTER the event is inserted, so its event_count / last_seen_sequence
  // include this turn (resolving the anchor earlier happens before the insert).
  // Fire-and-forget: projection maintenance never blocks or fails the player's turn.
  if (locationAnchor?.entity_id) {
    void locationService.refreshLocationStat(idString(instanceId), idString(locationAnchor.entity_id))
    // Canon Brief (positions): stamp every present character's last-known location
    // to here, so a later "go find X" / "where is X" resolves. Off the response path.
    void entityGraphService.recordCharacterLocations({
      instanceId: idString(instanceId),
      names: parsed.present_characters || [],
      locationEntityId: idString(locationAnchor.entity_id),
      sequence: nextSequence,
    })
  }

  const backedState = positiveLocationStateFromInput(
    parsedPlayerInput.raw,
    locationAnchor?.name || currentLocation?.name || null,
  )
  if (backedState.length > 0) {
    const existing = new Set((parsed.location_state_changes || []).map((s) => s.toLowerCase()))
    parsed.location_state_changes = [
      ...(parsed.location_state_changes || []),
      ...backedState.filter((s) => !existing.has(s.toLowerCase())),
    ].slice(0, 6)
  }

  // Record what changed about the current place this turn onto its location
  // entity (mutable state + enduring canon, both event-sourced for rewind/edit
  // pruning). Fire-and-forget — it feeds FUTURE turns, not this response.
  if (
    // A provisional anchor is not a map node, so it has no place to hang canon
    // facts on. They are simply not recorded until the place is promoted.
    locationAnchor?.entity_id &&
    ((parsed.location_state_changes?.length || 0) > 0 || (parsed.location_permanent_facts?.length || 0) > 0)
  ) {
    entityGraphService
      .applyLocationFacts({
        instanceId,
        locationEntityId: locationAnchor.entity_id,
        sequence: nextSequence,
        eventId: event._id,
        state: parsed.location_state_changes,
        facts: parsed.location_permanent_facts,
      })
      .catch((err) => console.warn('applyLocationFacts failed:', (err as Error).message))
  }

  // Non-blocking observability log: which model handled this turn + NSFW path.
  // Fire-and-forget — never let logging affect the player's turn. The row itself
  // is written in the `finally` below, once `session_write` is known; `loggedAt`
  // stays here so `post_stream_ms` keeps the boundary prod is measured against.
  loggedAt = Date.now()
  postInsertMs = loggedAt - postInsertStartedAt

  mongoColl
    .extractorRaw()
    .insertOne({
      _id: new ObjectId(),
      instance_id: instanceOid,
      player_id: playerOid,
      event_id: event._id,
      sequence: nextSequence,
      stages: extractorRaw.stages,
      ...(endpointAdjudication.citationVerdicts.length
        ? { citation_verdicts: endpointAdjudication.citationVerdicts }
        : {}),
      created_at: new Date(),
    })
    .catch((err) => console.warn('extractor_raw insert failed:', (err as Error).message))


  const sessionWriteStartedAt = Date.now()
  // Resolve the travelling-with party to entity-bounded rows (drop any name that
  // doesn't map to a real character entity), to persist on the instance. A departed
  // companion with a stated destination that matches a KNOWN place updates their
  // position (no off-screen minting — fog-of-war), so "where is X" stays truthful.
  let travellingWith: Array<{
    entity_id: import('mongodb').ObjectId
    name: string
    source: WorldFactSource
    confidence: number
    misses: number
  }> = []
  if (partyNames.length) {
    const partyNorms = partyNames.map((n) => normalizeEntityName(n))
    const partyEntities = (await mongoColl
      .entities()
      .find(
        {
          instance_id: instanceOid,
          type: { $in: ['character', 'protagonist'] },
          name_normalized: { $in: partyNorms },
        },
        { projection: { _id: 1, canonical_name: 1, name_normalized: 1 } },
      )
      .toArray()
      .catch(() => [])) as Array<{
      _id: import('mongodb').ObjectId
      canonical_name?: string
      name_normalized?: string
    }>
    const byNorm = new Map(partyEntities.map((e) => [e.name_normalized || '', e]))
    for (const n of partyNames) {
      const e = byNorm.get(normalizeEntityName(n))
      if (e?._id) {
        const prov = partyProvByName.get(normalizeEntityName(n))
        const source = prov?.source ?? 'narrator'
        travellingWith.push({
          entity_id: e._id,
          name: e.canonical_name || n,
          source,
          confidence: prov?.confidence ?? confidenceFor(source),
          misses: partyMisses.get(presenceKeyOf(n)) || 0,
        })
      }
    }
  }
  for (const d of partyDepartures) {
    if (!d.destination) continue
    const place = (await mongoColl
      .entities()
      .findOne(
        {
          instance_id: instanceOid,
          type: 'location',
          name_normalized: normalizeEntityName(d.destination),
        },
        { projection: { _id: 1 } },
      )
      .catch(() => null)) as { _id: import('mongodb').ObjectId } | null
    if (place?._id) {
      void mongoColl.entities().updateMany(
        {
          instance_id: instanceOid,
          type: { $in: ['character', 'protagonist'] },
          name_normalized: normalizeEntityName(d.name),
        },
        {
          $set: {
            last_location_entity_id: place._id,
            last_location_sequence: nextSequence,
            updated_at: new Date(),
          },
        } as never,
      )
    }
  }

  await replyLanguageApply

  const instanceUpdate: Record<string, unknown> = {
    $set: {
      world_state: newWorldState,
      active_flags: newFlags,
      current_scene: {
        tag: sceneTag,
        turn_count: newTurnCount,
        summary_pending: shouldSummarize,
      },
      current_time_anchor: timeAnchor,
      active_timeline_id: timeAnchor.timeline_id,
      default_calendar_id: timeAnchor.story_calendar?.calendar_id,
      current_location: locationAnchor,
      pending_destination: pendingToStore
        ? {
            entity_id: pendingToStore.entityId ? parseObjectId(pendingToStore.entityId) : null,
            name: pendingToStore.name,
            name_normalized: normalizeEntityName(pendingToStore.name),
            aliases: pendingToStore.aliases || [],
          }
        : null,
      travelling_with: travellingWith,
      'meta.last_active_at': new Date(),
      updated_at: new Date(),
      ...(fateThread ? { 'meta.last_fate_seed_sequence': nextSequence } : {}),
    },
    $inc: {
      'meta.total_events': 1,
      'meta.total_tokens_consumed': event.data.tokens_in + event.data.tokens_out,
    },
  }
  if (parsed.milestone) {
    instanceUpdate.$push = {
      'meta.milestones': {
        $each: [{ label: parsed.milestone, sequence: nextSequence, at: new Date() }],
        $slice: -50,
      },
    }
  }
  await mongoColl.worldInstances().updateOne({ _id: instanceOid }, instanceUpdate as never)

  const updatedSession = {
    ...session,
    world_state: newWorldState,
    active_flags: newFlags,
    current_scene: {
      tag: sceneTag,
      turn_count: newTurnCount,
      summary_pending: shouldSummarize,
    },
    current_time_anchor: timeAnchor,
    active_timeline_id: timeAnchor.timeline_id,
    default_calendar_id: timeAnchor.story_calendar?.calendar_id
      ? idString(timeAnchor.story_calendar.calendar_id)
      : session.default_calendar_id,
    current_location: locationAnchor
      ? {
          ...locationAnchor,
          entity_id: idString(locationAnchor.entity_id),
        }
      : null,
    // Cleared by a repair or by any turn the anchor agrees with the cursor, so a
    // one-off bad read can never accumulate toward a repair on its own.
    location_drift: driftRepair ? null : nextDrift,
    pending_destination: pendingToStore
      ? {
          entity_id: pendingToStore.entityId || null,
          name: pendingToStore.name,
          name_normalized: normalizeEntityName(pendingToStore.name),
          aliases: pendingToStore.aliases || [],
        }
      : null,
    // JSON-safe (entity_id as string) — the party read only uses the name, but keep
    // the id so a future consumer can resolve without a lookup.
    travelling_with: travellingWith.map((m) => ({
      entity_id: idString(m.entity_id),
      name: m.name,
      misses: m.misses,
      source: m.source,
      confidence: m.confidence,
    })),
  }
  await redis.set(`session:${instanceId}`, JSON.stringify(updatedSession), 'EX', 3600)

  await finishGenerationTurn(
    redis, lockKey, String(job.id), true, `user:${playerId}:events`,
    JSON.stringify({
      type: 'generation_complete',
      instanceId,
      jobId: String(job.id),
      event: {
        id: eventIdStr,
        sequence: event.sequence,
        player_input: event.data.player_input,
        narrative: parsed.narrative,
        spoken_lines: wireSpokenLines(event.data.spoken_lines),
        scene_tag: parsed.scene_tag,
        emotional_tone: parsed.emotional_tone,
        model_used: event.data.model_used,
        choices: parsed.choices,
        milestone: parsed.milestone,
        present_characters: parsed.present_characters,
        scene_state: sceneState,
        trackable_mentions: trackableMentions,
        time_advanced: timeAdvanceLabel || null,
        time_anchor: timeAnchor,
        location_anchor: locationAnchor
          ? {
              ...locationAnchor,
              entity_id: idString(locationAnchor.entity_id),
            }
          : null,
        fate_thread: fateThread || null,
        event_type: event.type,
        state_diff: {
          world_state: newWorldState,
          active_flags: newFlags,
        },
      },
    }),
  )
  // The completion publish ends the player's wait, so the stage ends here.
  sessionWriteMs = Date.now() - sessionWriteStartedAt

  if (parsed.milestone) {
    await redis.publish(
      `user:${playerId}:events`,
      JSON.stringify({
        type: 'milestone_unlocked',
        instanceId,
        jobId: String(job.id),
        milestone: { label: parsed.milestone, sequence: nextSequence },
      }),
    )
  }
  } finally {
    // The event is durable and metadata is ready. Even a failed instance/cache
    // write or completion publish must not strand it until delayed recovery.
    startCharacterProjection()
    void dispatchPostProcessOutbox().catch(() => {})

    // Written after the block above rather than before it so the row can carry
    // `session_write`, the step that ends the player's wait. Still fire-and-forget,
    // still best-effort, and still written when that block threw. Guarded: a
    // synchronous throw here would replace the turn's own outcome.
    try {
    const tailStages = buildTailStages({
      ...tailCallMs,
      witness_copy: witnessMs,
      choice_metadata_first_token: choiceFirstTokenMs,
      extraction_join: extractionJoinMs,
      interaction_signal_wait: interactionSignalWaitMs,
      content_intent: contentIntentMs,
      choice_audit: choiceAuditMs,
      location: locationMs,
      time: timeMs,
      presence_scene: presenceSceneMs,
      stubs: stubsMs,
      event_insert: eventInsertMs,
      post_insert: postInsertMs,
      session_write: sessionWriteMs,
    })
    const slowestCall = slowestTailCall(tailCallMs)
    const traceRecords = snapshotLLMTrace()
    const narratorStartedAt = traceRecords.find(record => record.call.purpose === 'narration')?.call.started_at ?? new Date(genStart)
    const logWrite = mongoColl
      .generationLogs()
      .insertOne({
        _id: new ObjectId(),
        instance_id: instanceOid,
        player_id: playerOid,
        sequence: nextSequence,
        is_nsfw_capable: !!session.is_nsfw_capable,
        user_nsfw_enabled: !!userNsfwEnabled,
        scene_classification: sceneClassification,
        nsfw_path: isNsfwTurn,
        ...intentRouterLogFields,
        ...lateRouterLogFields,
        model_used: modelId,
        ...(modelId !== requestedModelId ? { requested_model: requestedModelId } : {}),
        ...(fallbackAttempts.length ? { fallback_attempts: fallbackAttempts } : {}),
        ...(narrationRoute.provider ? { provider: narrationRoute.provider } : {}),
        hedged: narrationRoute.hedged,
        ...(narrationRoute.hedgeWinner ? { hedge_winner: narrationRoute.hedgeWinner } : {}),
        ...choiceHedgeLogFields(choiceRoute),
        metadata_model: AI_MODELS.metadata,
        ...(choiceModel ? { choice_model: choiceModel } : {}),
        tokens_in: event.data.tokens_in,
        tokens_out: event.data.tokens_out,
        llm_calls: snapshotLLMUsage(),
        ...traceLogFields(traceRecords),
        dispatched_at: new Date(requestStartedAt),
        narrator_started_at: narratorStartedAt,
        ...(firstTokenAt > 0 ? { first_word_at: new Date(firstTokenAt) } : {}),
        reply_ended_at: new Date(lastTokenAt || streamEndedAt),
        ...(choicesReadyAt > 0
          ? { choices_ready_at: new Date(choicesReadyAt), choices_ready_ms: choicesReadyAt - streamEndedAt }
          : {}),
        ...(choicesWaitedForDeaths !== undefined ? { choices_waited_for_deaths: choicesWaitedForDeaths } : {}),
        ...(deathsHedged ? { deaths_hedged: true } : {}),
        prose_hygiene_issues: proseHygieneIssues,
        latency_ms: latencyMs,
        ttft_ms: ttftMs,
        queue_wait_ms: queueWaitMs,
        context_latency_ms: contextLatencyMs,
        embed_ms: packet.embedMs,
        rag_ms: packet.ragMs,
        prep_stages: prepStages,
        ...(packet.prefetchOutcome === undefined ? {} : { prefetch_outcome: packet.prefetchOutcome }),
        pre_narrator_stages: preNarratorStages,
        stream_ms: streamMs,
        ...(loggedAt !== undefined ? { post_stream_ms: loggedAt - streamEndedAt } : {}),
        tail_stages: tailStages,
        ...(slowestCall ? { tail_slowest_call: slowestCall } : {}),
        end_to_end_ttft_ms: endToEndTtftMs,
        created_at: new Date(loggedAt ?? Date.now()),
      })
      .then(async () => {
        if (job.data.guestSession) await flushLLMTraces(traceRecords, nextSequence, narratorStartedAt)
        else flushLLMTracesLater(traceRecords, nextSequence, narratorStartedAt)
      })
      .catch((err) => {
        console.warn('generation_log insert failed:', (err as Error).message)
        if (!job.data.guestSession) flushLLMTracesLater(traceRecords, nextSequence, narratorStartedAt)
      })
    if (job.data.guestSession) await logWrite
    } catch (err) {
      console.warn('generation_log build failed:', (err as Error).message)
      if (job.data.guestSession) await flushLLMTraces(snapshotLLMTrace(), nextSequence).catch(() => log.warn('llm_trace.flush_failed'))
      else flushLLMTracesLater(snapshotLLMTrace(), nextSequence)
    }
  }

  function startCharacterProjection() {
    void projectCharacterEvent({ instanceId, playerId, eventId: eventIdStr }).catch((err: unknown) => {
      log.warn('projection.codex_failed', { instanceId, sequence: nextSequence, reason: String(err) })
    })
  }

  if (shouldSummarize) {
    const startSequence = nextSequence - (SCENE_SUMMARY_BLOCK - 1)
    const endSequence = nextSequence
    log.info('scene_summary.queued', {
      instanceId,
      sceneTag,
      startSequence,
      endSequence,
    })
    await stagePostProcess({
      instanceId,
      playerId,
      eventId: eventIdStr,
      kind: 'scene_summary',
      payload: { instanceId, sceneTag, startSequence, endSequence },
    })
  }

  if (nextSequence > 0 && nextSequence % 500 === 0) {
    await stagePostProcess({
      instanceId,
      playerId,
      eventId: eventIdStr,
      kind: 'projection_checkpoint',
      payload: { instanceId },
    })
  }

  void dispatchPostProcessOutbox().catch(() => {})

  return { eventId: eventIdStr, sequence: nextSequence }
  } finally {
    intentRouter.cancel()
    replyLanguageCheck.cancel()
  }
}
