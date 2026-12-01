import { rewindGroupBonds } from './group-chat/bonds'
import { resolveGroupThread } from './group-chat/threads'
import { groupThreadFilter } from './group-chat/memory'
import { publicGroupData } from './group-chat/public'
import { purgeMedia } from './media/deletion'
import { purgeNotificationsForEvents } from './notifications.service'
import { spokenLineUpdate, publishSpokenLines, publicMediaEvent, withTurnMedia, wireSpokenLines } from './media/events'
import { createHash, randomUUID } from 'crypto'
import { env } from '../config/env'
import { mongoColl } from '../config/mongo'
import { vectorStore } from './vector-store'
import { getRedisClient } from '../config/redis'
import { getMemoryCurationQueue, getSceneSummaryQueue, QUEUE_RETENTION } from '../queues'
import { queryRag } from '../providers/rag.provider'
import { buildPrompt } from '../utils/prompt-builder'
import { effectiveReplyLanguage, spliceReplayDirective, type ReplyLanguageEntry } from '../utils/reply-language'
import { lengthMaxTokens } from '../utils/narrative-styles'
import { NSFW_MODE, DEFAULT_CHAT_MODE } from '../utils/chat-modes'
import type { ObjectId } from 'mongodb'
import { idString, parseObjectId } from '../utils/mongo-id'
import { log } from '../utils/logger'
import { liveInstanceExists } from '../utils/live-instance'
import type { CharacterCodexDelta } from './character-codex.service'
import type { ReplayVariantProjection, WorldEventDoc } from '../models/world-event.model'
import { effectivePlayerGender, storyPlayerGender, type EffectivePlayerGender } from '../models/player-gender'
import { parsePlayerInput } from '../utils/player-input-parser'
import { NAME_END } from '../utils/name-match'
import { playerTextOf, previousTurnFor, storedWitness, witnessGlossary, witnessOf, type ChoiceEnglish } from '../utils/witness'
import { recordAnomaly } from '../utils/record-anomaly'
import { replayWitnessFields, runTurnWitness, witnessEventFields, type TurnWitnessOutcome } from '../../worker/lib/turn-witness'
import { extractKinshipAssertions, mergeRelationAssertions } from '../../worker/lib/kinship-pattern-extractor'
import { characterCodexService } from './character-codex.service'
import { snapshotCodexMedia, restoreCodexMedia, type CodexMediaSnapshot } from './codex-media-carryover'
import { materializeTemplateCast } from './template-cast.service'
import { entityGraphService } from './entity-graph.service'
import { timeService } from './time.service'
import { applyStateMutations, applyFlagMutations } from '../utils/state-mutator'
import { repairProseHygiene, validateProseHygiene } from '../utils/prose-hygiene'
import { callLLMWithFallback, callLLMStreamWithFallback, embed, AI_MODELS, narrationTemperature } from '../ai'
import { classifyScene } from '../../worker/lib/nsfw-classifier'
import { extractSceneMetadata, statDescriptors } from '../../worker/lib/metadata-extractor'
import { extractCharacterCodexDeltas } from '../../worker/lib/character-codex-extractor'
import { classifyPresenceCodexGaps } from '../../worker/lib/presence-gap-detector'
import {
  adjudicateEntityCandidates,
  entityAdjudicationCandidates,
  filterAdjudicatedPresence,
} from '../../worker/lib/entity-adjudicator'
import { adjudicateSceneEndpoint, type SceneEndpointAdjudication } from '../../worker/lib/scene-endpoint-adjudicator'
import { EVENT_WINDOWS } from '../utils/event-window'
import { HttpError } from '../utils/http-error'
import { kinshipGraphService } from './kinship-graph.service'
import { projectionCheckpointService } from './projection-checkpoint.service'
import {
  isExplicitSceneExit,
  hasGroundedWitnessLocationEvidence,
  isSafeWitnessLocationCandidate,
  validatedContainmentHint,
} from '../../worker/lib/movement-signal'
import { decideTravelIntent, lastPlacesFromPresence, mergePersonPlaces, mergeSceneHistoryIntoPlaces, viewpointOwnerName } from '../../worker/lib/travel-intent'
import { adultAllowed, ADULT_CONSENT_PROJECTION } from '../utils/adult-consent'

const events = () => mongoColl.events()
const memories = () => mongoColl.memories()
const worldInstances = () => mongoColl.worldInstances()
const worldTemplates = () => mongoColl.worldTemplates()
const sceneSummaries = () => mongoColl.sceneSummaries()
const chapterSummaries = () => mongoColl.chapterSummaries()
const arcSummaries = () => mongoColl.arcSummaries()
const characters = () => mongoColl.characters()
const users = () => mongoColl.users()

/** Restore the cast that existed when this save began. A template may later be
 * edited, so rewind/replay must not silently acquire its new characters or
 * starting bonds. Legacy saves fall back to the template until migrated. */
async function restoreInitialTemplateCast(params: {
  instanceId: string
  playerId: string
  instance: any
  template: any
}) {
  const { instanceId, playerId, instance, template } = params
  await materializeTemplateCast({
    template: {
      seed_cast: instance.seed_cast_snapshot ?? template.seed_cast,
      protagonist: template.protagonist,
    },
    instanceId,
    playerId,
    sequence: 0,
  })
}

async function mainVisibleMemoryScope(instanceId: ReturnType<typeof parseObjectId>) {
  const protagonist = await mongoColl
    .entities()
    .findOne({ instance_id: instanceId, type: 'protagonist' }, { projection: { _id: 1 } })

  return {
    $or: [
      { origin: { $ne: 'side_chat' as const } },
      ...(protagonist?._id ? [{ known_by_entity_ids: protagonist._id }] : []),
    ],
  }
}

function continuityText(value: string, max = 220): string {
  return String(value || '')
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/**
 * Formatting normalization for replay alternatives.  A replay is a deliberate
 * request for a new telling; accepting the same response with different
 * asterisks/whitespace is never useful.  Keep this exact rather than fuzzy so
 * a legitimately similar beat is not rejected merely for sharing vocabulary.
 */
function normalizedNarrative(value: string): string {
  return String(value || '')
    .replace(/[“”]/g, '"')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function duplicatesExistingReplay(narrative: string, variants: Array<{ narrative?: string }>): boolean {
  const normalized = normalizedNarrative(narrative)
  if (!normalized) return false
  return variants.some((variant) => normalizedNarrative(variant.narrative || '') === normalized)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function openingCharacterName(recentEvents: any[], names: string[]): string | null {
  const last = [...(recentEvents || [])].reverse().find((event) => String(event.data?.ai_response || '').trim())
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

/** §7: the model-facing language, or null for an English/off turn. */
function witnessLanguageOf(entry: ReplyLanguageEntry | undefined): { code: string; name: string } | null {
  return entry ? { code: entry.code, name: entry.name } : null
}

/**
 * §7: the language a flow runs in. Replay reads the save's; select reads the
 * variant's; edit prefers the event's own witness language, so an English copy
 * made before a save switched languages is repaired rather than silently
 * re-read as native, and falls back to the save's.
 */
function replyLanguageForEvent(event: any, instance: any): ReplyLanguageEntry | undefined {
  const witnessLang = event?.data?.witness?.lang
  if (typeof witnessLang === 'string' && witnessLang) return effectiveReplyLanguage(witnessLang)
  return effectiveReplyLanguage(instance?.reply_language)
}

/** The one glossary builder (§4/§7): every card of the save, not the first 16
 *  the extractors read. */
async function witnessGlossaryFor(params: {
  instanceId: any
  instance: any
  template: any
  present?: string[]
  currentLocationName?: string | null
}): Promise<{ people: string[]; places: string[] }> {
  const iid = idString(params.instanceId)
  const [cards, knownPlaces, graphPeople] = await Promise.all([
    characters()
      .find({ instance_id: params.instanceId })
      .toArray()
      .catch(() => [] as any[]),
    entityGraphService
      .listKnownLocations(iid, 200)
      .catch(() => [] as Array<{ name: string; aliases: string[] }>),
    entityGraphService
      .listCharacterLastPlaces(iid)
      .catch(() => [] as Array<{ name?: string }>),
  ])
  return witnessGlossary({
    cards: cards as any[],
    present: params.present,
    personaName: params.instance?.persona_snapshot?.name,
    protagonistName:
      (cards as any[]).find((card) => card?.is_protagonist)?.canonical_name ||
      params.template?.protagonist?.name,
    graphPeople: graphPeople.map((person) => String(person?.name || '')),
    places: knownPlaces,
    currentLocationName: params.currentLocationName ?? params.instance?.current_location?.name,
  })
}

/**
 * Make the hidden copy for one replay/edit/select prose (§7). An English/off
 * flow makes no call. A refusal logs `witness.failed` and records the
 * `witness_failed` anomaly exactly like the live turn — ids and the reason,
 * never any text — and returns no accepted copy, so the caller reads native.
 */
async function runFlowWitness(params: {
  language: { code: string; name: string } | null
  playerNative: string
  proseNative: string
  knownPlayerEnglish?: string
  people: string[]
  places: string[]
  pov: 'first' | 'third'
  playerName?: string | null
  protagonistName?: string | null
  isSentient?: boolean
  worldContext: string
  event: any
  instanceId: any
  playerId: any
  flow: 'replay' | 'edit' | 'select'
}): Promise<{ accepted: { player: string; prose: string } | null; outcome: TurnWitnessOutcome | null }> {
  if (!params.language) return { accepted: null, outcome: null }
  const [previousEvent] = await events()
    .find({ instance_id: params.instanceId, sequence: { $lt: Number(params.event?.sequence || 0) } })
    .sort({ sequence: -1 })
    .limit(1)
    .toArray()
    .catch(() => [] as any[])
  const outcome = await runTurnWitness({
    language: params.language,
    playerNative: params.playerNative,
    proseNative: params.proseNative,
    ...(params.knownPlayerEnglish !== undefined ? { knownPlayerEnglish: params.knownPlayerEnglish } : {}),
    ...(previousEvent ? { previous: previousTurnFor(previousEvent) } : {}),
    people: params.people,
    places: params.places,
    pov: params.pov,
    playerName: params.playerName ?? null,
    protagonistName: params.protagonistName ?? null,
    isSentient: params.isSentient,
    ...(params.worldContext ? { worldContext: params.worldContext } : {}),
  })
  const sequence = Number(params.event?.sequence || 0)
  if (outcome.status === 'accepted') {
    log.info('witness.copy', {
      flow: params.flow,
      eventId: idString(params.event?._id),
      sequence,
      lang: params.language.code,
      status: 'accepted',
      ms: outcome.ms,
      attempts: outcome.attempts,
    })
    return { accepted: { player: outcome.player, prose: outcome.prose }, outcome }
  }
  if (outcome.status === 'rejected') {
    log.warn('witness.failed', {
      flow: params.flow,
      instanceId: idString(params.instanceId),
      eventId: idString(params.event?._id),
      sequence,
      reason: outcome.reason,
      attempts: outcome.attempts,
    })
    void recordAnomaly({
      instanceId: params.instanceId,
      playerId: params.playerId,
      eventId: params.event?._id ?? null,
      sequence,
      type: 'witness_failed',
      severity: 'warn',
      details: `${outcome.reason}:attempts=${outcome.attempts}`,
    })
  }
  return { accepted: null, outcome }
}

function baseReplayVariantFor(event: any) {
  // §7: the base variant IS the event's turn, so it carries the event's witness
  // (or its failed status) — selecting it must not lose the English copy.
  const stored = storedWitness(event)
  const witness = stored
    ? {
        lang: stored.lang,
        ai_response: stored.ai_response,
        player_input: stored.player_input,
        ...(stored.choices && stored.choices.length ? { choices: stored.choices } : {}),
      }
    : undefined
  return {
    id: `base_${idString(event._id)}`,
    narrative: event.data?.ai_response || '',
    model_used: event.data?.model_used || AI_MODELS.narrationSfw,
    created_at: event.created_at || new Date(),
    source: 'base',
    choices: Array.isArray(event.data?.choices) ? event.data.choices : [],
    present_characters: Array.isArray(event.data?.present_characters) ? event.data.present_characters : [],
    beat_ledger: event.data?.beat_ledger,
    ...(witness
      ? { witness }
      : event.data?.witness_status === 'failed'
        ? { witness_status: 'failed' as const }
        : {}),
    retrieval_profile: {
      lore_top_k: 10,
      memory_top_k: 25,
      recent_event_window: 6,
    },
  }
}

function normalizeReplayVariants(event: any): any[] {
  const existing = Array.isArray(event.data?.replay_variants)
    ? event.data.replay_variants.filter((v: any) => typeof v?.narrative === 'string')
    : []
  if (existing.length > 0) return existing
  if (typeof event.data?.ai_response === 'string' && event.data.ai_response.trim()) {
    return [baseReplayVariantFor(event)]
  }
  return []
}

async function characterNamesForInstance(instanceId: any): Promise<string[]> {
  const codex = await characters()
    .find({ instance_id: instanceId }, { projection: { canonical_name: 1 } })
    .limit(40)
    .toArray()
  return codex.map((c: any) => c.canonical_name).filter(Boolean)
}

function carryReplayPresence(
  meta: Awaited<ReturnType<typeof extractSceneMetadata>>,
  priorPresent: string[],
  locationChanged: boolean,
  playerBrokeScene: boolean,
  endpoint: SceneEndpointAdjudication,
): string[] {
  const sceneBroke =
    playerBrokeScene ||
    meta.viewpoint_moved === true ||
    !!meta.time_elapsed ||
    locationChanged ||
    (endpoint.available && endpoint.playerViewpointAtEnd && endpoint.sceneTransition)
  // Mirror the live fold: when an independent endpoint witness is available,
  // its evidence-backed cast is the only non-party cast that can cross a scene
  // boundary. Replays must not resurrect a prior room's NPCs through stale
  // metadata, otherwise a later rewind could reintroduce the same bad state.
  const candidates = sceneBroke
    ? (endpoint.available ? endpoint.present.map((entry) => entry.name) : meta.present_characters || [])
    : [...priorPresent, ...(meta.present_characters || [])]
  const departed = new Set(
    (meta.characters_departed || [])
      .map((name) =>
        String(name || '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  )
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of candidates) {
    const name = String(raw || '')
      .replace(/\s+/g, ' ')
      .trim()
    const key = name.toLowerCase()
    if (!name || seen.has(key) || departed.has(key)) continue
    seen.add(key)
    out.push(name)
    if (out.length >= 12) break
  }
  return out
}

function trackableMentionsForProse(params: { prose: string; present: string[]; codex: any[]; exclude?: string[] }) {
  const codexNames: string[] = []
  for (const c of params.codex || []) {
    if (c?.canonical_name) codexNames.push(c.canonical_name)
    for (const a of c?.aliases || []) {
      if (a) codexNames.push(a)
    }
  }
  return classifyPresenceCodexGaps(params.prose, {
    present: params.present,
    codex: codexNames,
    exclude: params.exclude || [],
  })
    .filter((m) => m.tier === 'confirmed' || m.tier === 'probable')
    .map((m) => ({
      key: m.key,
      display: m.display,
      tier: m.tier,
      evidence: m.evidence,
    }))
}

const SCENE_SUMMARY_BLOCK = 12

async function projectLatestReplayTurn(params: {
  event: any
  playerId: string
  instance: any
  template: any
  /** The prose every extractor reads: the accepted English copy, else native. */
  narrative: string
  /** The player text every extractor reads: the accepted English copy, else
   *  native. Passed explicitly (§7) so one view is never mixed with an older
   *  witness still on the event. */
  playerInput: string
  codex: any[]
  /** Non-English turn: the unanswered choice half reads the native values. */
  languageName?: string
  nativeNarrative?: string
  nativePlayerInput?: string
  /** One effective gender for this turn, from the persona or the account. */
  playerGender?: EffectivePlayerGender
  /** The accepted English player line, when the copy has settled. */
  playerInputEnglish?: string
}) {
  const { event, playerId, instance, template, narrative, codex } = params
  const instanceId = idString(event.instance_id)
  const eventSequence = Number(event.sequence || 0)

  const priorEvents = await events()
    .find({
      instance_id: event.instance_id,
      sequence: { $lt: eventSequence },
      type: { $ne: 'side_chat' },
    })
    .sort({ sequence: -1 })
    .limit(EVENT_WINDOWS.promptRecentEvents)
    .toArray()
  priorEvents.reverse()

  const priorEvent = priorEvents[priorEvents.length - 1] as any | undefined
  const priorLocation = priorEvent?.location_anchor || null
  const priorPresent = Array.isArray(priorEvent?.data?.present_characters)
    ? priorEvent.data.present_characters.filter((n: unknown) => typeof n === 'string')
    : []

  const protagonistCard = (codex as any[]).find((c) => c.is_protagonist)
  // The buttons are the player's own words. In a GM world (not sentient) the
  // protagonist card is who the player described themselves as, so it gets no
  // gender line; a persona still wins.
  const turnPlayerGender = storyPlayerGender(
    params.playerGender,
    protagonistCard,
    !!instance.persona_snapshot,
    !!template.is_sentient,
  )
  const choiceProtagonist = template.is_sentient
    ? instance.persona_snapshot?.name
      ? { name: instance.persona_snapshot.name, aliases: [] }
      : null
    : protagonistCard
      ? {
          name: protagonistCard.canonical_name,
          aliases: protagonistCard.aliases || [],
        }
      : instance.persona_snapshot?.name
        ? { name: instance.persona_snapshot.name, aliases: [] }
        : null
  const roster = (codex as any[])
    .filter((c) => c.canonical_name && (template.is_sentient || !c.is_protagonist))
    .map((c) => ({
      name: c.canonical_name as string,
      aliases: (c.aliases || []) as string[],
    }))
  const knownPlaces = mergeSceneHistoryIntoPlaces(
    (await entityGraphService.listKnownLocations(instanceId, 30).catch(() => [] as { name: string; aliases: string[]; entityId?: string }[])).map((place) => ({
      name: place.name,
      aliases: place.aliases,
      entityId: place.entityId || null,
      lastSeenSequence: (place as { lastSeenSequence?: number }).lastSeenSequence,
      parentId: (place as { parentId?: string | null }).parentId ?? null,
      placeKind: (place as { placeKind?: string | null }).placeKind ?? null,
    })),
    priorEvents.map((ev: any) => ({
      name: ev.location_anchor?.name || null,
      entityId: ev.location_anchor?.entity_id ? idString(ev.location_anchor.entity_id) : null,
      sequence: Number(ev.sequence || 0),
      // What the player did, as canon decided it: the English copy on a
      // non-English turn, else their own text.
      playerInput: playerTextOf(ev, ev.userMessage),
    })),
  )
  const graphPeople = await entityGraphService.listCharacterLastPlaces(instanceId).catch(() => [])
  const scenePresence = priorEvents.map((ev: any) => ({
    locationName: ev.location_anchor?.name || null,
    locationEntityId: ev.location_anchor?.entity_id ? idString(ev.location_anchor.entity_id) : null,
    present: (Array.isArray(ev.data?.present_characters) ? ev.data.present_characters : []).map((entry: any) =>
      typeof entry === 'string' ? entry : String(entry?.name || ''),
    ).filter(Boolean),
  }))
  const rosterPeople = [
    ...graphPeople,
    ...((codex as any[]) || []).map((card) => ({
      name: String(card.canonical_name || ''),
      aliases: (card.aliases || []) as string[],
    })),
    ...scenePresence.flatMap((scene) => scene.present.map((name: string) => ({ name, aliases: [] as string[] }))),
  ].filter((person) => person.name)
  const personPlaces = mergePersonPlaces(graphPeople, lastPlacesFromPresence(rosterPeople, scenePresence))
  // The caller passes the one view this flow reads (§7); a refused copy passes
  // native, even if the event still holds an older English player text.
  const replayInput = params.playerInput
  const replayAction = event.data?.world_action
  const replayPending = instance?.pending_destination?.name
    ? {
        name: String(instance.pending_destination.name),
        entityId: instance.pending_destination.entity_id
          ? idString(instance.pending_destination.entity_id)
          : null,
        aliases: Array.isArray(instance.pending_destination.aliases)
          ? instance.pending_destination.aliases.map(String)
          : [],
      }
    : null
  const replayTravel = decideTravelIntent({
    playerInput: replayInput,
    isContinuation: !replayInput.trim(),
    cursorName: priorLocation?.name || null,
    cursorEntityId: priorLocation?.entity_id ? idString(priorLocation.entity_id) : null,
    knownPlaces: knownPlaces.map((place) => ({
      name: place.name,
      aliases: place.aliases,
      entityId: place.entityId || null,
      lastSeenSequence: place.lastSeenSequence,
      mentionCount: place.mentionCount,
      parentId: place.parentId ?? null,
      placeKind: place.placeKind ?? null,
    })),
    personPlaces,
    pending: replayPending,
    playerName: viewpointOwnerName({
      isSentient: !!template.is_sentient,
      protagonistCardName: protagonistCard?.canonical_name,
      personaName: instance.persona_snapshot?.name,
      templateProtagonistName: template.protagonist?.name,
    }),
  })

  const knownNames = (codex as any[]).flatMap((card) => [
    card?.canonical_name,
    ...((card?.aliases as string[]) || []),
  ]).filter((name): name is string => typeof name === 'string' && !!name.trim())
  const entityCandidates = entityAdjudicationCandidates({
    prose: narrative,
    knownNames,
    exclude: [
      ...knownPlaces.flatMap((place) => [place.name, ...(place.aliases || [])]),
      choiceProtagonist?.name || '',
      ...(choiceProtagonist?.aliases || []),
    ],
  })

  const endpointPromise = adjudicateSceneEndpoint({
    prose: narrative,
    playerInput: replayInput,
    candidates: [
      ...priorPresent,
      ...knownNames,
      ...entityCandidates.map((candidate) => candidate.display),
    ],
  })
  const [meta, entityAdjudication, endpointAdjudication] = await Promise.all([
    extractSceneMetadata(
      narrative,
      statDescriptors(template.base_stats_template || instance.world_state),
      Object.keys(instance.active_flags || {}),
      {
        isSentient: !!template.is_sentient,
        currentLocationName: priorLocation?.name || null,
        priorPresent,
        protagonist: choiceProtagonist,
        roster,
        knownPlaces,
        playerInput: replayInput,
        worldContext: [template.seed_prompt, template.global_lore].filter(Boolean).join('\n'),
        ...(turnPlayerGender ? { playerGender: turnPlayerGender } : {}),
        // §5/§7: the extractor's witness half reads English; the choice half
        // reads the native prose and native player turn and returns `choices_en`
        // aligned by index with the native chips.
        ...(params.languageName
          ? {
              choiceLanguage: {
                name: params.languageName,
                narrative: params.nativeNarrative ?? narrative,
                playerInput: params.nativePlayerInput ?? replayInput,
              },
              ...(params.playerInputEnglish ? { playerInputEnglish: params.playerInputEnglish } : {}),
            }
          : {}),
      },
    ),
    adjudicateEntityCandidates({
      prose: narrative,
      candidates: entityCandidates,
      knownCast: knownNames,
      knownPlaces: knownPlaces.map((place) => place.name),
      worldContext: [template.seed_prompt, template.global_lore].filter(Boolean).join('\n'),
    }),
    endpointPromise,
  ])
  meta.present_characters = filterAdjudicatedPresence(
    meta.present_characters || [],
    entityCandidates,
    entityAdjudication,
  )

  // Replay follows the exact same authority boundary as a live turn. A fresh
  // witness may re-observe the prose, but it cannot turn keyword matches in an
  // old player action into a new map node.
  const locationCandidateOptions = {
    knownPeople: knownNames,
    knownPlaces: [...knownPlaces.map((place) => place.name), priorLocation?.name || ''],
  }
  const evidenceSourceText = meta.location_evidence_source === 'player'
    ? replayInput
    : meta.location_evidence_source === 'narrative'
      ? narrative
      : ''
  const validWitnessEvidence =
    (meta.location_evidence_source === 'player' || meta.location_evidence_source === 'narrative') &&
    hasGroundedWitnessLocationEvidence(meta.location_evidence, evidenceSourceText)
  const replayActionDestination = replayAction?.kind === 'travel' &&
    isSafeWitnessLocationCandidate(replayAction.destination, locationCandidateOptions)
      ? String(replayAction.destination).trim()
      : (replayTravel.kind === 'arrival' || replayTravel.kind === 'owned_leave') &&
          replayTravel.destination?.name &&
          isSafeWitnessLocationCandidate(replayTravel.destination.name, {
            ...locationCandidateOptions,
            knownPlaces: [...locationCandidateOptions.knownPlaces, replayTravel.destination.name],
          })
        ? replayTravel.destination.name
        : null
  const replayWitnessDestination =
    !replayAction &&
    meta.player_travel_confirmed === true &&
    meta.viewpoint_moved === true &&
    meta.location_evidence_source === 'player' &&
    validWitnessEvidence &&
    isSafeWitnessLocationCandidate(meta.player_destination, locationCandidateOptions)
      ? meta.player_destination
      : null
  const replayPlaceName = replayActionDestination || replayWitnessDestination ||
    (!priorLocation && meta.location_evidence_source === 'narrative' && validWitnessEvidence &&
      isSafeWitnessLocationCandidate(meta.current_location, locationCandidateOptions)
        ? meta.current_location
        : null)
  const replayViewpointMoved = !!replayActionDestination || !!replayWitnessDestination
  const replaySceneEstablished =
    !priorLocation && !replayViewpointMoved && !!replayPlaceName &&
    meta.location_evidence_source === 'narrative' && validWitnessEvidence
  const replayExitedScene = isExplicitSceneExit(replayInput)
  const replayContainmentHint = replayViewpointMoved
    ? validatedContainmentHint({
        destination: replayPlaceName,
        witnessLocation: meta.current_location,
        witnessContainment: meta.containment_hint,
        currentLocationName: priorLocation?.name || null,
        knownLocationNames: knownPlaces.map((place) => place.name),
      })
    : null
  const replayWitnessMovement = meta.movement || 'none'
  const replayMovement = replayContainmentHint && ['deeper', 'out', 'lateral', 'world_shift'].includes(replayWitnessMovement)
    ? replayWitnessMovement
    : replayViewpointMoved
      ? 'lateral'
      : 'none'
  const resolvedLocation = (replayViewpointMoved || replaySceneEstablished) && replayPlaceName
    ? await entityGraphService
        .placeLocation({
          instanceId,
          playerId,
          sequence: eventSequence,
          name: replayPlaceName,
          containmentHint: replayContainmentHint,
          movement: replayMovement,
          viewpointMoved: replayViewpointMoved,
          cursorEntityId: priorLocation?.entity_id ?? null,
        })
        .catch((err) => {
          console.warn('Replay projection: location anchor resolution failed:', (err as Error).message)
          return null
        })
    : null
  const locationAnchor = resolvedLocation || priorLocation || null
  const locationChanged =
    !!resolvedLocation && !!priorLocation && idString(resolvedLocation.entity_id) !== idString(priorLocation.entity_id)
  meta.present_characters = carryReplayPresence(
    meta,
    priorPresent,
    locationChanged,
    replayExitedScene || replayViewpointMoved || replaySceneEstablished,
    endpointAdjudication,
  )

  return { meta, locationAnchor, ...(await deriveLatestTurnState({ event, template, meta })) }
}

/** The instance state the latest turn leaves behind: prior turns' changes plus its
 *  own. Pure bookkeeping, no reading of prose. */
async function deriveLatestTurnState(params: {
  event: any
  template: any
  meta: { state_mutations?: any; flag_mutations?: any; scene_tag: string }
}) {
  const { event, template, meta } = params
  const instanceId = idString(event.instance_id)
  const eventSequence = Number(event.sequence || 0)
  const statLimits: Record<string, { min: number; max: number }> = {}
  let worldState: Record<string, number> = {}
  for (const [key, def] of Object.entries(template.base_stats_template || {}) as Array<[string, any]>) {
    worldState[key] = def.default
    statLimits[key] = { min: def.min, max: def.max }
  }
  let activeFlags: Record<string, unknown> = {}
  for (const [key, def] of Object.entries(template.flag_definitions || {}) as Array<[string, any]>) {
    activeFlags[key] = def.default
  }

  // FINDING 1: resume from the most recent projection checkpoint strictly BEFORE
  // this turn and replay only the SUFFIX of prior turns' deltas, rather than
  // scanning every prior event. Same final state — purely O(n)->O(suffix).
  // Falls back to a full prior-event scan when no usable checkpoint exists.
  const snapshot = await projectionCheckpointService
    .instanceStateBefore(instanceId, eventSequence - 1, {
      mustBeBefore: eventSequence,
    })
    .catch(() => null)
  const priorScanGt = snapshot ? snapshot.sequence : -1
  if (snapshot) {
    // Seed from the checkpoint, but keep any template-default keys the snapshot
    // lacks (a stat added after the checkpoint was written).
    worldState = { ...worldState, ...(snapshot.world_state || {}) }
    activeFlags = { ...activeFlags, ...(snapshot.active_flags || {}) }
  }

  const projectionEvents = await events()
    .find(
      {
        instance_id: event.instance_id,
        sequence: { $lt: eventSequence, $gt: priorScanGt },
        type: { $ne: 'side_chat' },
      },
      {
        projection: {
          sequence: 1,
          scene_tag: 1,
          'data.state_mutations': 1,
          'data.flag_mutations': 1,
        },
      },
    )
    .sort({ sequence: 1 })
    .toArray()
  for (const ev of projectionEvents) {
    worldState = applyStateMutations(worldState, ev.data?.state_mutations || {}, statLimits)
    activeFlags = applyFlagMutations(activeFlags, ev.data?.flag_mutations || {})
  }
  worldState = applyStateMutations(worldState, meta.state_mutations || {}, statLimits)
  activeFlags = applyFlagMutations(activeFlags, meta.flag_mutations || {})

  // Scene turn-count: walk the tail (this turn + the suffix) back to the first
  // scene-tag change. If the run of matching tags reaches the start of the
  // suffix without breaking and we haven't hit the summary threshold, the run
  // may extend behind the checkpoint — fall back to a full prior-event scan so
  // the count stays exact.
  const sceneEvents = [...projectionEvents.map((ev) => ({ scene_tag: ev.scene_tag })), { scene_tag: meta.scene_tag }]
  let rawTurnCount = 0
  let runReachedSuffixStart = false
  for (let i = sceneEvents.length - 1; i >= 0; i--) {
    if (sceneEvents[i].scene_tag === meta.scene_tag) {
      rawTurnCount++
      if (i === 0) runReachedSuffixStart = true
    } else {
      runReachedSuffixStart = false
      break
    }
  }
  if (snapshot && runReachedSuffixStart && rawTurnCount < SCENE_SUMMARY_BLOCK && priorScanGt >= 0) {
    const behindCheckpoint = await events()
      .find(
        {
          instance_id: event.instance_id,
          sequence: { $lte: priorScanGt },
          type: { $ne: 'side_chat' },
        },
        { projection: { scene_tag: 1 } },
      )
      .sort({ sequence: -1 })
      .toArray()
    for (const ev of behindCheckpoint) {
      if (ev.scene_tag === meta.scene_tag) rawTurnCount++
      else break
    }
  }
  const shouldSummarize = rawTurnCount >= SCENE_SUMMARY_BLOCK
  const currentScene = {
    tag: meta.scene_tag,
    turn_count: shouldSummarize ? 0 : rawTurnCount,
    summary_pending: shouldSummarize,
  }

  return { worldState, activeFlags, currentScene }
}

/**
 * Names the story a version was read in: its own words, the player's, and the turns
 * before it. A version's stored effects may be reused only while this is unchanged;
 * an edit to any of them makes the next pick read the prose again.
 */
async function replayProjectionKeyFor(event: any): Promise<(narrative: string) => string> {
  const prior = await events()
    .find({ instance_id: event.instance_id, sequence: { $lt: Number(event.sequence || 0) }, type: { $ne: 'side_chat' } })
    .sort({ sequence: -1 })
    .limit(EVENT_WINDOWS.promptRecentEvents)
    .toArray()
  const story = JSON.stringify([
    event.data?.player_input || '',
    event.data?.world_action ?? null,
    prior.map((turn: any) => [
      idString(turn._id), turn.data?.player_input || '', turn.data?.ai_response || '',
      turn.data?.present_characters || [], turn.location_anchor?.entity_id ? idString(turn.location_anchor.entity_id) : '',
    ]),
  ])
  return (narrative) => createHash('sha256').update(story).update('\0').update(narrative).digest('hex')
}

/** The stored effects of a picked version, when they still hold. Null reads afresh. */
async function reusableReplayProjection(event: any, chosen: any): Promise<ReplayVariantProjection | null> {
  const stored = chosen?.projection as ReplayVariantProjection | undefined
  if (!stored?.key || chosen.witness_status === 'failed' || !Array.isArray(chosen.present_characters) ||
    !Array.isArray(chosen.choices) || chosen.choices.length === 0) return null
  if ((await replayProjectionKeyFor(event))(chosen.narrative || '') !== stored.key) return null
  const placeId = stored.location_anchor?.entity_id
  // A place merged or cleaned away since must not come back as a dangling cursor.
  if (placeId && !await mongoColl.entities().findOne({ _id: placeId, instance_id: event.instance_id }, { projection: { _id: 1 } })) return null
  return stored
}

/** The replaced turn for `edit_history`. Its versions all stay live on the turn, so
 *  copying every one of them into every entry only grows the document, by the
 *  square of the replays, toward the size no document may pass. */
function withoutVariants(data: any) {
  const { replay_variants: _live, ...rest } = data || {}
  return rest
}

async function extractReplayCodexDeltas(params: {
  event: any
  playerId: string
  instance: any
  template: any
  narrative: string
  /** The one view this flow reads: English copy, else native (§7). */
  playerInput: string
  presentCharacters: string[]
}) {
  const { event, instance, template, narrative, presentCharacters } = params
  const existing = await characters()
    .find({ instance_id: event.instance_id })
    .sort({ mention_count: -1, updated_at: -1 })
    .toArray()
  const deltas = await extractCharacterCodexDeltas({
    // The extractor reads English. The caller hands it the accepted copy's
    // player text, or native on a refused/English turn — never a mix.
    playerInput: params.playerInput,
    aiResponse: narrative,
    existing: existing.map((c: any) => ({
      canonical_name: c.canonical_name,
      aliases: c.aliases || [],
      role: c.role,
      appearance: c.appearance,
      persona: c.persona,
      disposition_to_player: c.disposition_to_player,
      relationship: c.relationship,
      relationship_moments: c.relationship_moments || [],
      relationship_state: c.relationship_state,
      relationship_facts: c.relationship_facts || [],
      mutable_state: c.mutable_state || [],
      immutable_facts: c.immutable_facts || [],
    })),
    seedPrompt: template.seed_prompt,
    isSentient: !!template.is_sentient,
    protagonistName: (existing as any[]).find((c) => c.is_protagonist)?.canonical_name,
    playerPersonaName: instance.persona_snapshot?.name,
    presentCast: presentCharacters,
    onLost: ({ reason }) => {
      log.warn('codex.turn_lost', { instanceId: idString(event.instance_id), sequence: event.sequence, reason })
    },
  }).catch((err) => {
    console.warn('Replay projection: codex extraction failed:', (err as Error).message)
    return []
  })
  if (!template.is_sentient) {
    for (const d of deltas) {
      if (d.is_protagonist) delete d.relationship_deltas
    }
  }
  return deltas
}

function codexSocketPayload(codex: any[]) {
  return codex.map((c) => ({
    id: idString(c._id),
    canonical_name: c.canonical_name,
    aliases: c.aliases,
    role: c.role,
    appearance: c.appearance,
    persona: c.persona,
    immutable_facts: c.immutable_facts,
    mutable_state: c.mutable_state,
    interaction_hints: c.interaction_hints || [],
    disposition_to_player: c.disposition_to_player,
    hidden_thought: c.hidden_thought,
    relationship: c.relationship || null,
    relationship_state: c.relationship_state || null,
    mention_count: c.mention_count,
    is_protagonist: c.is_protagonist === true,
    // Dead-or-alive travels with the card, WITH the sentence it was decided
    // from. A death nobody can see is a death nobody catches — the last wrong
    // one hid for thirty turns behind a room that just read empty.
    life_state: c.life_state || 'alive',
    life_state_evidence: c.life_state_evidence || null,
    life_state_source: c.life_state_source || null,
  }))
}

async function publishCodexUpdated(playerId: string, instance: any, codex: any[]) {
  try {
    await getRedisClient().publish(
      `user:${playerId}:events`,
      JSON.stringify({
        type: 'character_codex_updated',
        instanceId: idString(instance._id),
        focused_character_id: instance.focus_character_id ? idString(instance.focus_character_id) : null,
        characters: codexSocketPayload(codex),
      }),
    )
  } catch (err) {
    console.warn('Replay projection: codex publish failed:', (err as Error).message)
  }
}

export async function rebuildCodexAndRelationsAfterReplay(params: {
  event: any
  playerId: string
  instance: any
  template: any
  narrative: string
  /** The one view this flow reads: English copy, else native (§7). */
  playerInput: string
  deltas: any[]
  forceExactRebuild: boolean
}) {
  const { event, playerId, instance, template, narrative, deltas, forceExactRebuild } = params
  const instanceId = idString(event.instance_id)
  const mediaSnapshot = await snapshotCodexMedia(event.instance_id)
  if (forceExactRebuild) {
    try {
      const checkpointed = await rebuildCodexKinshipFromCheckpoint({
        instanceId,
        playerId,
        instance,
        template,
        beforeOrAtSequence: Math.max(0, event.sequence - 1),
        checkpointMustBeBefore: event.sequence,
        mediaSnapshot,
      })
      if (checkpointed.used) return checkpointed.codex || characterCodexService.listForInstance(instanceId, 200)
    } catch (err) {
      console.warn('Replay projection: checkpoint rebuild failed, falling back to full ledger:', (err as Error).message)
    }
  }
  const priorProtagonist = await characters().findOne({
    instance_id: event.instance_id,
    is_protagonist: true,
  })
  const ledgerEvents = await events()
    .find(
      { instance_id: event.instance_id, type: { $ne: 'side_chat' } },
      { projection: { sequence: 1, 'data.codex_deltas': 1, 'data.character_lifecycle_deltas': 1 } },
    )
    .sort({ sequence: 1 })
    .toArray()
  const batches = ledgerEvents
    .filter((ev) => Array.isArray(ev.data?.codex_deltas) && ev.data.codex_deltas.length > 0)
    .map((ev) => ({ sequence: ev.sequence, deltas: ev.data!.codex_deltas!, lifecycleDeltas: ev.data?.character_lifecycle_deltas || [] }))

  if (forceExactRebuild || batches.length > 0) {
    await characters().deleteMany({ instance_id: event.instance_id })
    const protoName = priorProtagonist?.canonical_name ?? template.protagonist?.name
    if (protoName) {
      await characterCodexService.seedProtagonist({
        instanceId,
        playerId,
        name: protoName,
        persona: priorProtagonist?.persona ?? template.protagonist?.persona,
        appearance: priorProtagonist?.appearance ?? template.protagonist?.appearance,
        aliases: priorProtagonist?.aliases || [],
        isPlayer: !template.is_sentient,
      })
    }
    await characterCodexService.applyManualIdentityRevisions({ instanceId, playerId })
    await restoreInitialTemplateCast({ instanceId, playerId, instance, template })
    if (batches.length > 0) {
      await characterCodexService.rebuildCodexFromLedger({
        instanceId,
        playerId,
        batches,
      })
    }
    await restoreCodexMedia(mediaSnapshot)
  } else if (deltas.length > 0) {
    await characterCodexService.applyDeltas({
      instanceId,
      playerId,
      sequence: event.sequence,
      deltas,
    })
  }

  const codex = await characterCodexService.listForInstance(instanceId, 200)
  const entityMap = await entityGraphService.syncCodexEntities({
    instanceId,
    playerId,
    sequence: event.sequence,
    cards: codex,
  })
  await entityGraphService.syncRelationshipEdges({
    instanceId,
    playerId,
    sequence: event.sequence,
    eventId: event._id,
    cards: codex,
    entitiesByCardName: entityMap,
    playerName: instance.persona_snapshot?.name,
  })

  if (forceExactRebuild) {
    // Exact rebuild: the codex was dropped + replayed, so rebuild the kinship graph
    // from the whole surviving ledger (authority + sever/retcon order reconstructed
    // exactly) rather than re-applying only this one event's assertions.
    await kinshipGraphService
      .rebuildFromLedger({
        instanceId,
        playerId,
        isSentient: !!template.is_sentient,
        playerName: instance.persona_snapshot?.name,
      })
      .catch((err) => {
        console.warn('Replay projection: kinship graph rebuild failed:', (err as Error).message)
      })
  } else {
    // Incremental: merge this turn's LLM assertions with a deterministic pass over
    // its input + prose, then apply on top of the existing edges. The player's
    // text is read from the ONE view the flow passed in (§7), so the English
    // copy and its facts agree and an older witness is never mixed in.
    const parsedInput = parsePlayerInput(params.playerInput)
    const relationAssertions = mergeRelationAssertions(
      deltas.flatMap((d) => d.relation_assertions || []),
      extractKinshipAssertions({
        corrections: parsedInput.corrections,
        narrationFacts: parsedInput.narrationFacts,
        claims: parsedInput.claims,
        prose: narrative,
      }),
    )
    if (relationAssertions.length > 0) {
      const protagCard = codex.find((c) => c.is_protagonist)
      let selfAnchorId: string | null = null
      if (!template.is_sentient && protagCard) {
        const ent = entityMap.get(protagCard.name_normalized)
        selfAnchorId = ent?._id ? idString(ent._id) : null
      } else {
        const player = await entityGraphService.ensurePlayerEntity({
          instanceId,
          playerId,
          name: instance.persona_snapshot?.name,
          sequence: event.sequence,
        })
        selfAnchorId = idString(player._id)
      }
      await kinshipGraphService
        .applyRelationAssertions({
          instanceId,
          sequence: event.sequence,
          eventId: event._id,
          assertions: relationAssertions,
          cards: codex,
          entitiesByCardName: entityMap,
          selfAnchorId,
          sceneText: narrative,
          ensureStub: (name: string) =>
            entityGraphService.ensureStubEntity({
              instanceId,
              playerId,
              sequence: event.sequence,
              name,
            }),
        })
        .catch((err) => {
          console.warn('Replay projection: kinship graph write failed:', (err as Error).message)
        })
    }
  }

  await publishCodexUpdated(playerId, instance, codex)
  return codex
}

/** What a replay leaves on the player's screen, ready before its cards are. */
export interface ReplayResult {
  success: boolean
  // The event as the media layer sends it, read loosely by every caller.
  event: any
  replay_count: number
  selected_index: number
  memories_deleted: number
  instance_state: Record<string, unknown>
}

/** A replay's card pass may not hold the player's next line longer than its wait. */
const REPLAY_CARDS_TIMEOUT_MS = 20_000
const REPLAY_SUPERSEDED_POLL_MS = 100

/**
 * The half of a replay the player no longer waits for. The caller still holds the
 * turn lock, so nothing reads the cards while they are dropped and refolded.
 *
 * Never throws: the version is saved and shown. A pass that is lost or too slow
 * takes the replaced prose's effects out and leaves the turn `pending`, which the
 * repair sweep and the next turn's fence both pick up.
 */
async function finishReplayCards(params: {
  event: WorldEventDoc
  claimedAt: Date
  extractDeltas: () => Promise<CharacterCodexDelta[]>
  rebuildCards: (deltas: CharacterCodexDelta[]) => Promise<unknown>
  variantIndex: number
  superseded?: () => Promise<boolean>
}): Promise<void> {
  const { event, claimedAt, extractDeltas, rebuildCards, variantIndex, superseded } = params
  const owned = { _id: event._id, 'data.codex_projection_claimed_at': claimedAt }
  let timer: ReturnType<typeof setTimeout> | undefined
  let watch: ReturnType<typeof setInterval> | undefined
  let replaced = false
  try {
    const deltas = await Promise.race([
      extractDeltas(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), REPLAY_CARDS_TIMEOUT_MS) }),
      ...(superseded ? [new Promise<null>((resolve) => {
        watch = setInterval(() => {
          void superseded().then((yes) => { if (yes) { replaced = true; resolve(null) } }).catch(() => {})
        }, REPLAY_SUPERSEDED_POLL_MS)
      })] : []),
    ])
    if (!(await liveInstanceExists(event.instance_id))) return
    if (deltas) {
      const ledgered = await events().updateOne(owned, { $set: {
        'data.codex_deltas': deltas,
        [`data.replay_variants.${variantIndex}.projection.codex_deltas`]: deltas,
      } })
      if (ledgered.matchedCount !== 1) {
        log.warn('replay.cards_claim_lost', { eventId: idString(event._id), sequence: event.sequence })
        return
      }
    }
    await rebuildCards(deltas || [])
    await events().updateOne(owned, {
      $set: { 'data.codex_projection_status': deltas ? 'completed' as const : 'pending' as const },
      $unset: { 'data.codex_projection_claimed_at': '', 'data.codex_refold': '' },
    })
    if (!deltas) log.warn(replaced ? 'replay.cards_superseded' : 'replay.cards_timed_out', { eventId: idString(event._id), sequence: event.sequence })
  } catch (err) {
    log.warn('replay.cards_failed', { eventId: idString(event._id), sequence: event.sequence, error: (err as Error).message })
    await events().updateOne(owned, {
      $set: { 'data.codex_projection_status': 'pending' as const },
      $unset: { 'data.codex_projection_claimed_at': '' },
    }).catch(() => {})
  } finally {
    if (timer) clearTimeout(timer)
    if (watch) clearInterval(watch)
  }
}

/** Takes a replaced turn's card effects out when the replay that should have done
 *  it was lost. Exact, from the ledger, so running it twice changes nothing. */
export async function refoldCardsWithoutTurn(event: WorldEventDoc, playerId: string): Promise<void> {
  const instance = await worldInstances().findOne({ _id: event.instance_id, player_id: parseObjectId(playerId) })
  const template = instance && await worldTemplates().findOne({ _id: instance.template_id })
  if (!instance || !template) return
  await rebuildCodexAndRelationsAfterReplay({
    event, playerId, instance, template, narrative: '', playerInput: '', deltas: [], forceExactRebuild: true,
  })
  await events().updateOne({ _id: event._id }, { $unset: { 'data.codex_refold': '' } })
}

async function rebuildCodexKinshipFromCheckpoint(params: {
  instanceId: string
  playerId: string
  instance: any
  template: any
  beforeOrAtSequence: number
  checkpointMustBeBefore?: number
  mediaSnapshot?: CodexMediaSnapshot
}): Promise<{
  used: boolean
  checkpointSequence?: number
  suffixEvents?: number
  codex?: any[]
}> {
  const { instanceId, playerId, instance, template, beforeOrAtSequence, checkpointMustBeBefore } = params
  const latest = await projectionCheckpointService.latestBefore(instanceId, beforeOrAtSequence)
  if (!latest) return { used: false }
  if (typeof checkpointMustBeBefore === 'number' && latest.sequence >= checkpointMustBeBefore) {
    return { used: false }
  }

  const mediaSnapshot = params.mediaSnapshot ?? await snapshotCodexMedia(parseObjectId(instanceId))
  await projectionCheckpointService.restoreCodexAndKinship(latest._id, mediaSnapshot)
  await restoreInitialTemplateCast({ instanceId, playerId, instance, template })

  const iid = parseObjectId(instanceId)
  const suffix = await events()
    .find(
      {
        instance_id: iid,
        type: { $ne: 'side_chat' },
        sequence: { $gt: latest.sequence },
      },
      { projection: { sequence: 1, 'data.codex_deltas': 1, 'data.character_lifecycle_deltas': 1 } },
    )
    .sort({ sequence: 1 })
    .toArray()
  const batches = suffix
    .filter((ev) => Array.isArray(ev.data?.codex_deltas) && ev.data.codex_deltas.length > 0)
    .map((ev) => ({ sequence: ev.sequence, deltas: ev.data!.codex_deltas!, lifecycleDeltas: ev.data?.character_lifecycle_deltas || [] }))
  if (batches.length > 0) {
    await characterCodexService.rebuildCodexFromLedger({
      instanceId,
      playerId,
      batches,
    })
  }
  await characterCodexService.applyManualIdentityRevisions({ instanceId, playerId })

  // Characters born in the suffix must exist before orphan cleanup runs.
  await restoreCodexMedia(mediaSnapshot)

  const codex = await characterCodexService.listForInstance(instanceId, 200)
  const entityMap = await entityGraphService.syncCodexEntities({
    instanceId,
    playerId,
    sequence: beforeOrAtSequence,
    cards: codex,
  })
  await entityGraphService.syncRelationshipEdges({
    instanceId,
    playerId,
    sequence: beforeOrAtSequence,
    eventId: null,
    cards: codex,
    entitiesByCardName: entityMap,
    playerName: instance.persona_snapshot?.name,
  })
  await kinshipGraphService.applyLedgerSince({
    instanceId,
    playerId,
    isSentient: !!template.is_sentient,
    playerName: instance.persona_snapshot?.name,
    fromSequence: latest.sequence,
  })
  await publishCodexUpdated(playerId, instance, codex)
  return {
    used: true,
    checkpointSequence: latest.sequence,
    suffixEvents: suffix.length,
    codex,
  }
}

/**
 * Projection provenance: when a turn's content changes, any scene summary whose
 * range covers that turn now describes events that no longer happened. Mark it
 * stale (prompts skip stale summaries) and requeue a rebuild for the same range.
 */
async function staleSummariesCoveringEvent(event: any): Promise<number> {
  const covering = await sceneSummaries()
    .find({
      instance_id: event.instance_id,
      'event_range.start_sequence': { $lte: event.sequence },
      'event_range.end_sequence': { $gte: event.sequence },
      status: { $ne: 'stale' },
    })
    .toArray()
  if (covering.length === 0) return 0

  await sceneSummaries().updateMany({ _id: { $in: covering.map((s) => s._id) } }, { $set: { status: 'stale' } })

  const queue = getSceneSummaryQueue()
  for (const s of covering) {
    await queue.add(
      'summarize',
      {
        instanceId: idString(event.instance_id),
        sceneTag: s.scene_tag,
        startSequence: s.event_range.start_sequence,
        endSequence: s.event_range.end_sequence,
      },
      {
        priority: 15,
        delay: 2000,
        removeOnComplete: QUEUE_RETENTION.sceneSummary.removeOnComplete,
        removeOnFail: QUEUE_RETENTION.sceneSummary.removeOnFail,
      },
    )
  }

  // A chapter built over any of these scenes now describes a superseded span:
  // stale it and requeue a rebuild over the same scene set (delayed so the
  // child scene summaries above are rebuilt first).
  const coveringChapters = await chapterSummaries()
    .find({
      instance_id: event.instance_id,
      'event_range.start_sequence': { $lte: event.sequence },
      'event_range.end_sequence': { $gte: event.sequence },
      status: { $ne: 'stale' },
    })
    .toArray()
  if (coveringChapters.length > 0) {
    await chapterSummaries().updateMany(
      { _id: { $in: coveringChapters.map((c) => c._id) } },
      { $set: { status: 'stale' } },
    )
    for (const c of coveringChapters) {
      await queue.add(
        'summarize',
        {
          kind: 'chapter',
          instanceId: idString(event.instance_id),
          chapterIndex: c.chapter_index,
          startSequence: c.event_range.start_sequence,
          endSequence: c.event_range.end_sequence,
          sceneSummaryIds: c.scene_summary_ids.map((id) => idString(id)),
        },
        {
          priority: 16,
          delay: 5000,
          removeOnComplete: QUEUE_RETENTION.sceneSummary.removeOnComplete,
          removeOnFail: QUEUE_RETENTION.sceneSummary.removeOnFail,
        },
      )
    }
  }

  // Arcs sit above chapters: an arc over any affected chapter is now superseded.
  // Stale it and requeue (longer delay so the chapters above rebuild first).
  const coveringArcs = await arcSummaries()
    .find({
      instance_id: event.instance_id,
      'event_range.start_sequence': { $lte: event.sequence },
      'event_range.end_sequence': { $gte: event.sequence },
      status: { $ne: 'stale' },
    })
    .toArray()
  if (coveringArcs.length > 0) {
    await arcSummaries().updateMany({ _id: { $in: coveringArcs.map((a) => a._id) } }, { $set: { status: 'stale' } })
    for (const a of coveringArcs) {
      await queue.add(
        'summarize',
        {
          kind: 'arc',
          instanceId: idString(event.instance_id),
          arcIndex: a.arc_index,
          startSequence: a.event_range.start_sequence,
          endSequence: a.event_range.end_sequence,
        },
        {
          priority: 17,
          delay: 9000,
          removeOnComplete: QUEUE_RETENTION.sceneSummary.removeOnComplete,
          removeOnFail: QUEUE_RETENTION.sceneSummary.removeOnFail,
        },
      )
    }
  }

  return covering.length
}

/**
 * Memory version graph (Phase 2) prune: when atoms are removed (rewind / edit
 * re-curation / delete), any SURVIVING atom whose forward version links point at
 * a removed atom would dangle. `$pull` the removed ids from all three link
 * fields. Mirrors the entity-edge provenance pruning — links are a projection,
 * so a removed source must leave no stale reference. Idempotent.
 */
async function pruneMemoryVersionLinks(instanceId: ObjectId, removedMemoryIds: ObjectId[]): Promise<void> {
  if (removedMemoryIds.length === 0) return
  try {
    await memories().updateMany(
      {
        instance_id: instanceId,
        $or: [
          { updates_memory_ids: { $in: removedMemoryIds } },
          { extends_memory_ids: { $in: removedMemoryIds } },
          { derives_from_memory_ids: { $in: removedMemoryIds } },
        ],
      },
      {
        $pull: {
          updates_memory_ids: { $in: removedMemoryIds },
          extends_memory_ids: { $in: removedMemoryIds },
          derives_from_memory_ids: { $in: removedMemoryIds },
        } as never,
      },
    )
  } catch (err) {
    console.warn('Memory version-link prune skipped:', (err as Error).message)
  }
}

async function pruneDanglingMemoryVersionLinks(instanceId: ObjectId): Promise<void> {
  const linked = await memories()
    .find(
      {
        instance_id: instanceId,
        $or: [
          { updates_memory_ids: { $exists: true, $ne: [] } },
          { extends_memory_ids: { $exists: true, $ne: [] } },
          { derives_from_memory_ids: { $exists: true, $ne: [] } },
        ],
      },
      {
        projection: {
          updates_memory_ids: 1,
          extends_memory_ids: 1,
          derives_from_memory_ids: 1,
        },
      },
    )
    .toArray()
  const referenced = [
    ...new Set(
      linked
        .flatMap((m) => [
          ...(m.updates_memory_ids || []),
          ...(m.extends_memory_ids || []),
          ...(m.derives_from_memory_ids || []),
        ])
        .map(idString),
    ),
  ]
  if (referenced.length === 0) return
  const alive = new Set(
    (
      await memories()
        .find({ _id: { $in: referenced.map((id) => parseObjectId(id)) } }, { projection: { _id: 1 } })
        .toArray()
    ).map((m) => idString(m._id)),
  )
  const dead = referenced.filter((id) => !alive.has(id)).map((id) => parseObjectId(id))
  if (dead.length === 0) return
  await pruneMemoryVersionLinks(instanceId, dead)
}

async function pruneAsymmetricMemoryUpdates(instanceId: ObjectId): Promise<void> {
  const linked = await memories()
    .find(
      {
        instance_id: instanceId,
        updates_memory_ids: { $exists: true, $ne: [] },
      },
      { projection: { updates_memory_ids: 1, source_event_ids: 1 } },
    )
    .toArray()
  if (!linked.length) return
  const oldIds = [...new Set(linked.flatMap((m) => m.updates_memory_ids || []).map(idString))].map((id) =>
    parseObjectId(id),
  )
  const oldDocs = oldIds.length
    ? await memories()
        .find(
          { _id: { $in: oldIds } },
          {
            projection: {
              _id: 1,
              superseded_by_event_ids: 1,
              status: 1,
              is_archived: 1,
            },
          },
        )
        .toArray()
    : []
  const oldById = new Map(oldDocs.map((m) => [idString(m._id), m]))
  for (const m of linked) {
    const sourceEvents = new Set((m.source_event_ids || []).map(idString))
    const invalid = (m.updates_memory_ids || []).filter((oldId) => {
      const old = oldById.get(idString(oldId))
      if (!old || old.status !== 'superseded' || old.is_archived !== true) return true
      return !(old.superseded_by_event_ids || []).some((ev) => sourceEvents.has(idString(ev)))
    })
    if (invalid.length > 0) {
      await memories().updateOne({ _id: m._id }, {
        $pull: { updates_memory_ids: { $in: invalid } },
        $set: { updated_at: new Date() },
      } as never)
    }
  }
}

async function pruneDanglingMemoryEntityRefs(instanceId: ObjectId): Promise<void> {
  const mems = await memories()
    .find(
      {
        instance_id: instanceId,
        is_archived: false,
        $or: [{ subject_entity_ids: { $exists: true, $ne: [] } }, { object_entity_ids: { $exists: true, $ne: [] } }],
      },
      { projection: { subject_entity_ids: 1, object_entity_ids: 1 } },
    )
    .toArray()
  const refs = [
    ...new Set(mems.flatMap((m) => [...(m.subject_entity_ids || []), ...(m.object_entity_ids || [])]).map(idString)),
  ]
  if (!refs.length) return
  const alive = new Set(
    (
      await mongoColl
        .entities()
        .find(
          {
            instance_id: instanceId,
            _id: { $in: refs.map((id) => parseObjectId(id)) },
          },
          { projection: { _id: 1 } },
        )
        .toArray()
    ).map((e) => idString(e._id)),
  )
  const dead = refs.filter((id) => !alive.has(id)).map((id) => parseObjectId(id))
  if (!dead.length) return
  await memories().updateMany({ instance_id: instanceId }, {
    $pull: {
      subject_entity_ids: { $in: dead },
      object_entity_ids: { $in: dead },
    },
  } as never)
}

async function recurateMemoriesForEvent(
  event: any,
  playerId: string,
  playerInputRaw: string,
  playerSpokenInput: string,
  playerNarrationFacts: string[],
  aiResponse: string,
): Promise<number> {
  let deletedMemories = 0
  const staleMemories = await memories().find({ instance_id: event.instance_id, source_event_ids: event._id }).toArray()

  if (staleMemories.length > 0) {
    const scope = { kind: 'mem' as const, instanceId: idString(event.instance_id) }
    for (const m of staleMemories) {
      if (!m.pinecone_id) continue
      try {
        await vectorStore.deleteIds(scope, [m.pinecone_id])
      } catch (err) {
        console.warn('Event recuration: failed to delete vector', m.pinecone_id, (err as Error).message)
      }
    }

    await memories().deleteMany({
      _id: { $in: staleMemories.map((m) => m._id) },
    })
    deletedMemories = staleMemories.length
    await pruneMemoryVersionLinks(
      event.instance_id,
      staleMemories.map((m) => m._id),
    )
    await pruneDanglingMemoryVersionLinks(event.instance_id)
    await pruneAsymmetricMemoryUpdates(event.instance_id)
    await worldInstances().updateOne({ _id: event.instance_id }, { $inc: { 'meta.total_memories': -deletedMemories } })
  }

  // Graph edges asserted from the old content of this turn no longer hold;
  // re-curation re-creates whatever the new content still supports. Entities
  // whose ONLY reference was the deleted memories are pruned too — an edited-
  // out first mention must not linger as an active entity.
  try {
    await entityGraphService.removeEventProvenance(idString(event.instance_id), [event._id])
    // Location state/facts asserted by this turn's old content go with it; the
    // re-curated turn re-applies whatever the new prose still supports.
    await entityGraphService.pruneLocationFactsByEvents(idString(event.instance_id), [event._id])
    const candidateEntityIds = [
      ...new Map(
        staleMemories
          .flatMap((m) => [...(m.subject_entity_ids || []), ...(m.object_entity_ids || [])])
          .map((id) => [idString(id), id] as const),
      ).values(),
    ]
    await entityGraphService.pruneOrphanEntities(idString(event.instance_id), candidateEntityIds)
  } catch (err) {
    console.warn('Event recuration: entity graph prune failed:', (err as Error).message)
  }

  const memoryCurationQueue = getMemoryCurationQueue()
  await memoryCurationQueue.add(
    'curate',
    {
      instanceId: idString(event.instance_id),
      playerId,
      eventId: idString(event._id),
      playerInput: playerInputRaw,
      playerSpokenInput,
      playerNarrationFacts,
      aiResponse: aiResponse || '',
      sceneTag: event.scene_tag || 'dialogue',
    },
    {
      jobId: `memory-curation-${idString(event._id)}`,
      priority: 5,
      delay: 500,
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: QUEUE_RETENTION.memoryCuration.removeOnComplete,
      removeOnFail: QUEUE_RETENTION.memoryCuration.removeOnFail,
    },
  )

  return deletedMemories
}

export const memoryService = {
  async getEvents(instanceId: string, playerId: string, opts: any) {
    const limit = opts.limit || EVENT_WINDOWS.chroniclePageSize
    const skip = ((opts.page || 1) - 1) * limit
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)
    // Timeline is the MAIN-story chronicle; private side chats have their own
    // thread view and never appear here (a side_chat type filter is ignored).
    const filter: Record<string, unknown> = {
      instance_id: iid,
      player_id: pid,
      type: { $ne: 'side_chat' },
    }
    const group = await worldInstances().findOne({ _id: iid, player_id: pid, group_state: { $exists: true } })
    if (opts.directWith !== undefined && !group) throw new HttpError(400, 'That person is not in this chat.')
    if (group) Object.assign(filter, groupThreadFilter(await resolveGroupThread(group, opts.directWith)))
    if (opts.type && opts.type !== 'side_chat') filter.type = opts.type

    // The play feed uses this cursor rather than offset pagination. New turns
    // can arrive while the reader is paging upward; `sequence < before` keeps
    // the older window stable, with neither duplicate nor skipped entries.
    const beforeSequence = Number(opts.beforeSequence)
    const cursorFilter = Number.isFinite(beforeSequence) && beforeSequence > 0
      ? { ...filter, sequence: { $lt: beforeSequence } }
      : filter
    const query = events().find(cursorFilter).sort({ sequence: -1 }).limit(limit)
    if (cursorFilter === filter) query.skip(skip)
    const evs = await query.toArray()

    const total = await events().countDocuments(filter)
    const oldestSequence = evs.length ? evs[evs.length - 1].sequence : null
    const hasOlder = oldestSequence != null
      ? await events().countDocuments({ ...filter, sequence: { $lt: oldestSequence } }) > 0
      : false
    const ordered = evs.reverse().map(publicMediaEvent)
    const payload = { events: await withTurnMedia(ordered), total, page: opts.page || 1, hasOlder }
    return group ? publicGroupData(payload) : payload
  },

  async getMemories(instanceId: string, playerId: string, opts: any) {
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)
    const filter: Record<string, unknown> = {
      instance_id: iid,
      player_id: pid,
    }
    if (!opts.includeArchived) filter.is_archived = false
    // Echoes is a MAIN-story surface: private side-chat atoms only surface when
    // the protagonist is among their knowers (fail-closed, mirrors queryRag).
    Object.assign(filter, await mainVisibleMemoryScope(iid))

    // Advanced filters (all optional; absent = today's behavior).
    if (opts.type) filter.type = opts.type
    if (typeof opts.minImportance === 'number') {
      filter.importance = { $gte: opts.minImportance }
    }
    if (opts.unresolved) filter.unresolved_thread = true

    const group = await worldInstances().findOne({ _id: iid, group_state: { $exists: true } })
    const q = typeof opts.q === 'string' ? opts.q.trim() : ''
    if (q) {
      // Full-text over text/subjects/objects, ranked by relevance.
      filter.$text = { $search: q }
      const found = await memories()
        .find(filter, { projection: { score: { $meta: 'textScore' } } })
        .sort({ score: { $meta: 'textScore' } })
        .limit(100)
        .toArray()
      return group ? publicGroupData(found) : found
    }

    const found = await memories().find(filter).sort({ importance: -1, updated_at: -1 }).toArray()
    return group ? publicGroupData(found) : found
  },

  /**
   * Promise/Quest Tracker (Phase 10): the open and recently-resolved story
   * threads — the same `unresolved_thread` atoms that feed the open-threads
   * prompt section. Open threads rank by importance; resolved ones by when
   * they closed. Read-only.
   */
  async listThreads(instanceId: string, playerId: string) {
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)
    // Main-story tracker: a private side-chat thread surfaces only if the
    // protagonist is among its knowers (same gate as the Recap preview).
    const mainVisibleMemory = await mainVisibleMemoryScope(iid)

    const [open, resolved] = await Promise.all([
      memories()
        .find({
          instance_id: iid,
          player_id: pid,
          unresolved_thread: true,
          is_archived: false,
          ...mainVisibleMemory,
        })
        .sort({ importance: -1, updated_at: -1 })
        .limit(50)
        .toArray(),
      memories()
        .find({
          instance_id: iid,
          player_id: pid,
          resolved_at: { $ne: null },
          ...mainVisibleMemory,
        })
        .sort({ resolved_at: -1 })
        .limit(30)
        .toArray(),
    ])

    const shape = (m: (typeof open)[number]) => ({
      id: idString(m._id),
      text: m.text,
      type: m.type,
      importance: m.importance,
      emotional_valence: m.emotional_valence || null,
      resolved_at: m.resolved_at || null,
      time_anchor: m.time_anchor || null,
    })

    return { open: open.map(shape), resolved: resolved.map(shape) }
  },

  /**
   * Memory-aware recap (Phase 10): a "Story so far" card for re-entering a
   * world after time away. Deterministic — it reuses the latest scene summary
   * (already LLM prose) as the spine and layers the live open threads,
   * relationship standings, and current place/time on top. No new LLM call, so
   * it's free to open and always reflects the current projections.
   */
  async buildRecap(instanceId: string, playerId: string, directWith?: unknown) {
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)
    const instance = await worldInstances().findOne({
      _id: iid,
      player_id: pid,
    })
    if (!instance) throw new Error('Instance not found')
    const thread = await resolveGroupThread(instance, directWith)
    const threadFilter = instance.group_state ? groupThreadFilter(thread) : {}
    const audience = instance.group_state ? { private_to: thread ?? { $exists: false } } : {}
    const mainVisibleMemory = await mainVisibleMemoryScope(iid)

    const [latestSummary, latestEvent, openThreads, bondCards] = await Promise.all([
      sceneSummaries().findOne(
        { instance_id: iid, ...audience, status: { $ne: 'stale' } },
        { sort: { 'event_range.end_sequence': -1 } },
      ),
      // Main story only — a private side chat must never become the recap spine.
      events().findOne(
        { instance_id: iid, ...threadFilter, type: { $ne: 'side_chat' } },
        {
          sort: { sequence: -1 },
          projection: { 'data.ai_response': 1, sequence: 1 },
        },
      ),
      memories()
        .find({
          instance_id: iid,
          unresolved_thread: true,
          is_archived: false,
          ...mainVisibleMemory,
          ...audience,
        })
        .sort({ importance: -1, updated_at: -1 })
        .limit(5)
        .toArray(),
      // Cast members with a tracked bond, most-recently-touched first.
      characters()
        .find({
          instance_id: iid,
          is_protagonist: { $ne: true },
          relationship: { $exists: true },
        })
        .sort({ updated_at: -1 })
        .limit(4)
        .toArray(),
    ])

    // Prose spine: the most recent scene summary, else a trimmed snippet of the
    // last thing that happened so a young playthrough still gets a recap.
    let spine: string | null = latestSummary?.summary_text || null
    const lastResponse = latestEvent?.data?.ai_response
    if (!spine && lastResponse) {
      const raw = lastResponse.trim()
      spine = raw.length > 400 ? `${raw.slice(0, 400).trimEnd()}…` : raw
    }

    const currentPlace = instance.current_location?.name || null
    const currentWhen =
      instance.current_time_anchor?.event_time_label || instance.current_time_anchor?.story_calendar?.label || null

    return {
      spine,
      recap_text: spine,
      where: currentPlace,
      current_place: currentPlace,
      when: currentWhen,
      open_threads: openThreads.map((m) => ({
        id: idString(m._id),
        text: m.text,
        importance: m.importance,
      })),
      bonds: bondCards.map((c) => ({
        id: idString(c._id),
        name: c.canonical_name,
        disposition: c.disposition_to_player || null,
        meters: c.relationship
          ? {
              trust: c.relationship.trust,
              affection: c.relationship.affection,
              fear: c.relationship.fear,
              rivalry: c.relationship.rivalry,
            }
          : null,
      })),
    }
  },

  async editMemory(memoryId: string, playerId: string, updates: any) {
    const mid = parseObjectId(memoryId)
    const pid = parseObjectId(playerId)

    const memory = await memories().findOne({
      _id: mid,
      player_id: pid,
    })
    if (!memory) throw new Error('Memory not found')

    const updateFields: Record<string, unknown> = { updated_at: new Date() }
    if (updates.text) updateFields.text = updates.text
    if (updates.type) updateFields.type = updates.type
    if (updates.importance !== undefined) updateFields.importance = updates.importance

    await memories().updateOne({ _id: mid }, { $set: updateFields })

    if (updates.text) {
      const newEmbedding = await embed(updates.text)
      const scope = { kind: 'mem' as const, instanceId: idString(memory.instance_id) }

      const vectorMetadata: Record<string, string | number | boolean | string[]> = {
        text: updates.text,
        type: updates.type || memory.type,
        importance: updates.importance ?? memory.importance,
        is_nsfw: memory.is_nsfw,
        mongo_id: idString(mid),
        unresolved_thread: memory.unresolved_thread === true,
        created_at: memory.created_at.toISOString(),
      }
      if (memory.subjects && memory.subjects.length > 0) {
        vectorMetadata.subjects = memory.subjects
      }
      if (memory.pinecone_id) {
        await vectorStore.upsert(scope, [{
          id: memory.pinecone_id,
          values: newEmbedding,
          metadata: vectorMetadata,
        }])
      } else {
        const newVecId = randomUUID()
        await vectorStore.upsert(scope, [{
          id: newVecId,
          values: newEmbedding,
          metadata: vectorMetadata,
        }])
        await memories().updateOne(
          { _id: mid },
          {
            $set: {
              pinecone_id: newVecId,
              is_archived: false,
              status: 'active',
            },
          },
        )
      }
    }

    return { success: true }
  },

  async deleteMemory(memoryId: string, playerId: string) {
    const mid = parseObjectId(memoryId)
    const pid = parseObjectId(playerId)

    const memory = await memories().findOne({
      _id: mid,
      player_id: pid,
    })
    if (!memory) throw new Error('Memory not found')

    if (memory.pinecone_id) {
      await vectorStore.deleteIds({ kind: 'mem', instanceId: idString(memory.instance_id) }, [memory.pinecone_id])
    }

    await memories().deleteOne({ _id: mid })
    await worldInstances().updateOne({ _id: memory.instance_id }, { $inc: { 'meta.total_memories': -1 } })

    return { success: true }
  },

  /**
   * Rewind a playthrough to a chosen turn: removes the event at [sequence] and
   * every event after it, then rolls everything back to that point —
   *  - deletes memories sourced from the removed turns (+ their Pinecone vectors,
   *    so they can't resurface via RAG),
   *  - deletes scene summaries covering the removed range,
   *  - recomputes world_state / active_flags by replaying the surviving turns
   *    from the template defaults (stats are stored as deltas, not snapshots),
   *  - recomputes the current scene + meta counts,
   *  - busts the cached session so the next turn rebuilds from fresh state.
   */
  async rewindToSequence(instanceId: string, playerId: string, sequence: number) {
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)

    const instance = await worldInstances().findOne({
      _id: iid,
      player_id: pid,
    })
    if (!instance) throw new Error('Instance not found')

    // A group chat's first event is its seeded opening, and it cannot be
    // regenerated. Rewinding it would leave an empty room with no way back, so
    // refuse before anything is deleted. Checked here, not in the controller,
    // so a direct caller cannot get past it either.
    if (instance.group_state && sequence <= 1) {
      throw new HttpError(400, "The start of this chat can't be rewound.")
    }

    const template = await worldTemplates().findOne({
      _id: instance.template_id,
    })
    if (!template) throw new Error('Template not found')

    // Events being removed: the chosen turn and everything after it.
    const doomed = await events()
      .find({ instance_id: iid, sequence: { $gte: sequence } }, { projection: { _id: 1 } })
      .toArray()
    const doomedIds = doomed.map((e) => e._id)

    // 1. Memories sourced from removed turns → delete docs + Pinecone vectors.
    let deletedMemories = 0
    if (doomedIds.length > 0) {
      const mems = await memories()
        .find({ instance_id: iid, source_event_ids: { $in: doomedIds } }, { projection: { _id: 1, pinecone_id: 1 } })
        .toArray()
      if (mems.length > 0) {
        const scope = { kind: 'mem' as const, instanceId }
        for (const m of mems) {
          if (!m.pinecone_id) continue
          try {
            await vectorStore.deleteIds(scope, [m.pinecone_id])
          } catch (err) {
            console.warn('Rewind: failed to delete vector', m.pinecone_id, (err as Error).message)
          }
        }
        await memories().deleteMany({ _id: { $in: mems.map((m) => m._id) } })
        deletedMemories = mems.length
        await pruneMemoryVersionLinks(
          iid,
          mems.map((m) => m._id),
        )
      }
    }
    // The removed turns can no longer be a supersession trigger — drop their
    // backward version-graph marks from any surviving (re-activated) atom.
    if (doomedIds.length > 0) {
      try {
        await memories().updateMany(
          { instance_id: iid, superseded_by_event_ids: { $in: doomedIds } },
          { $pull: { superseded_by_event_ids: { $in: doomedIds } } as never },
        )
      } catch (err) {
        console.warn('Rewind: superseded-by prune skipped:', (err as Error).message)
      }
    }

    // 2. Scene + chapter summaries covering the removed range, plus their
    //    Pinecone vectors (summary retrieval namespace).
    const doomedSummaries = await sceneSummaries()
      .find({ instance_id: iid, 'event_range.end_sequence': { $gte: sequence } }, { projection: { pinecone_id: 1 } })
      .toArray()
    const doomedChapters = await chapterSummaries()
      .find({ instance_id: iid, 'event_range.end_sequence': { $gte: sequence } }, { projection: { pinecone_id: 1 } })
      .toArray()
    const doomedArcs = await arcSummaries()
      .find({ instance_id: iid, 'event_range.end_sequence': { $gte: sequence } }, { projection: { pinecone_id: 1 } })
      .toArray()
    const summaryVecIds = [...doomedSummaries, ...doomedChapters, ...doomedArcs]
      .map((s) => s.pinecone_id)
      .filter((id): id is string => !!id)
    if (summaryVecIds.length > 0) {
      try {
        await vectorStore.deleteIds({ kind: 'sum', instanceId: idString(iid) }, summaryVecIds)
      } catch (err) {
        console.warn('rewind: summary vector cleanup failed:', (err as Error).message)
      }
    }
    await sceneSummaries().deleteMany({
      instance_id: iid,
      'event_range.end_sequence': { $gte: sequence },
    })
    await chapterSummaries().deleteMany({
      instance_id: iid,
      'event_range.end_sequence': { $gte: sequence },
    })
    await arcSummaries().deleteMany({
      instance_id: iid,
      'event_range.end_sequence': { $gte: sequence },
    })

    // 3. The events themselves.
    await events().deleteMany({
      instance_id: iid,
      sequence: { $gte: sequence },
    })
    await purgeMedia({ instance_id: iid, event_id: { $in: doomedIds } })
    // The bell rows tied to those turns go with their media: nothing may open
    // a reply the player just un-wrote.
    await purgeNotificationsForEvents(iid, doomedIds)

    // 3b. Rebuild the character codex as an EXACT projection of the surviving
    // ledger. The per-turn codex deltas are stored on each event (like
    // state_mutations), so the codex is replayed deterministically from the
    // survivors — no LLM, and not one fact or relationship-meter value from a
    // removed turn can linger. The protagonist's authored/onboarded identity is
    // re-seeded first so replayed deltas attach to it; its evolved facts/state
    // then rebuild from the surviving deltas too.
    const priorProtagonist = await characters().findOne({
      instance_id: iid,
      is_protagonist: true,
    })
    const reseedProtagonist = async () => {
      const protoName = priorProtagonist?.canonical_name || template.protagonist?.name
      if (!protoName) return
      await characterCodexService.seedProtagonist({
        instanceId,
        playerId,
        name: protoName,
        persona: priorProtagonist?.persona ?? template.protagonist?.persona,
        appearance: priorProtagonist?.appearance ?? template.protagonist?.appearance,
        aliases: priorProtagonist?.aliases || [],
        isPlayer: !template.is_sentient,
      })
    }
    // Load the surviving events ONCE, projecting only the fields the two
    // replays need (state/flag/codex deltas + scene tag) — never the full prose
    // or replay variants. Reused for both the codex rebuild here and the
    // world-state replay in step 4, so a deep rewind doesn't pull the entire
    // (potentially huge) transcript into memory, let alone twice.
    const survivors = await events()
      .find(
        { instance_id: iid },
        {
          projection: {
            sequence: 1,
            scene_tag: 1,
            time_anchor: 1,
            location_anchor: 1,
            'data.group_state_after': 1,
            'data.state_mutations': 1,
            'data.flag_mutations': 1,
            'data.codex_deltas': 1,
            'data.character_lifecycle_deltas': 1,
          },
        },
      )
      .sort({ sequence: 1 })
      .toArray()
    const hasLedgeredDeltas = survivors.some((e) => Array.isArray(e.data?.codex_deltas))
    const mediaSnapshot = await snapshotCodexMedia(iid)

    let usedCheckpointRebuild = false
    if (hasLedgeredDeltas) {
      try {
        const checkpointed = await rebuildCodexKinshipFromCheckpoint({
          instanceId,
          playerId,
          instance,
          template,
          beforeOrAtSequence: Math.max(0, sequence - 1),
          mediaSnapshot,
        })
        usedCheckpointRebuild = checkpointed.used
      } catch (err) {
        console.warn('Rewind: checkpoint rebuild failed, falling back to full ledger:', (err as Error).message)
      }
    }

    if (hasLedgeredDeltas && !usedCheckpointRebuild) {
      // Exact rebuild: drop the whole codex, restore protagonist identity, then
      // replay the surviving turns' stored deltas. The replay folds entirely in
      // memory and persists with a single bulk write, so a rewind at turn
      // 13,567 costs the same as one at turn 13 — no per-turn DB round-trips.
      await characters().deleteMany({ instance_id: iid })
      await reseedProtagonist()
      await restoreInitialTemplateCast({ instanceId, playerId, instance, template })
      const batches = survivors
        .filter((ev) => Array.isArray(ev.data?.codex_deltas) && ev.data.codex_deltas.length > 0)
        .map((ev) => ({
          sequence: ev.sequence,
          deltas: ev.data!.codex_deltas!,
          lifecycleDeltas: ev.data?.character_lifecycle_deltas || [],
        }))
      await characterCodexService.rebuildCodexFromLedger({
        instanceId,
        playerId,
        batches,
      })
    } else {
      // Legacy worlds whose events predate ledgered deltas: there is nothing to
      // replay, so fall back to provenance pruning — keep the pre-rewind cast,
      // delete only characters first introduced in removed turns, clamp
      // survivors' last_seen. New play accrues deltas, so a later rewind of the
      // same world becomes exact.
      await characters().deleteMany({
        instance_id: iid,
        first_seen_sequence: { $gte: sequence },
      })
      await characters().updateMany(
        { instance_id: iid, last_seen_sequence: { $gte: sequence } },
        { $set: { last_seen_sequence: Math.max(0, sequence - 1) } },
      )
      const survivingProtagonist = await characters().findOne({
        instance_id: iid,
        is_protagonist: true,
      })
      if (!survivingProtagonist) await reseedProtagonist()
    }

    if (template.kind === 'group' && instance.seed_cast_snapshot?.length) await rewindGroupBonds(instance, sequence)
    await characterCodexService.applyManualIdentityRevisions({ instanceId, playerId })
    if (!usedCheckpointRebuild) await restoreCodexMedia(mediaSnapshot)

    // 3c. Entity-graph repair: entities born in removed turns are deleted,
    // edge provenance from removed events is pruned (empty edges dropped),
    // character entities re-link to the freshly re-minted codex cards, and
    // meter edges re-project from the rebuilt relationship ledger. Best-effort:
    // a graph hiccup must never abort the rewind itself.
    try {
      await entityGraphService.repairAfterRewind({
        instanceId,
        playerId,
        sequence,
        doomedEventIds: doomedIds,
        lastSurvivingEventId: survivors.length ? survivors[survivors.length - 1]._id : null,
      })
    } catch (err) {
      console.warn('Rewind: entity graph repair failed:', (err as Error).message)
    }
    // 3d. Kinship graph: when the codex was exactly rebuilt from the ledger, rebuild
    // the typed relationship edges from the same surviving ledger so authority and
    // sever/retcon order are reconstructed exactly (not just provenance-pruned).
    // Best-effort; a kinship hiccup must never abort the rewind.
    if (hasLedgeredDeltas && !usedCheckpointRebuild) {
      try {
        await kinshipGraphService.rebuildFromLedger({
          instanceId,
          playerId,
          isSentient: !!template.is_sentient,
          playerName: instance.persona_snapshot?.name,
        })
      } catch (err) {
        console.warn('Rewind: kinship graph rebuild failed:', (err as Error).message)
      }
    }
    try {
      await pruneDanglingMemoryEntityRefs(iid)
      await pruneDanglingMemoryVersionLinks(iid)
      await pruneAsymmetricMemoryUpdates(iid)
    } catch (err) {
      console.warn('Rewind: memory graph cleanup failed:', (err as Error).message)
    }

    // 4. Replay survivors from template defaults to rebuild state.
    const statLimits: Record<string, { min: number; max: number }> = {}
    let worldState: Record<string, number> = {}
    for (const [key, def] of Object.entries(template.base_stats_template || {})) {
      worldState[key] = def.default
      statLimits[key] = { min: def.min, max: def.max }
    }
    let activeFlags: Record<string, unknown> = {}
    for (const [key, def] of Object.entries(template.flag_definitions || {})) {
      activeFlags[key] = def.default
    }

    // FINDING 2: resume from the most recent projection checkpoint at/before the
    // last surviving turn and replay only the SUFFIX of survivor deltas, instead
    // of folding every surviving turn. Same final state; falls back to a full
    // survivor replay when no usable checkpoint exists. `survivors` itself is
    // still loaded in full above for the codex/kinship/graph rebuilds.
    const lastSurvivingSeq = survivors.length ? survivors[survivors.length - 1].sequence : 0
    const stateSnapshot =
      lastSurvivingSeq > 0
        ? await projectionCheckpointService.instanceStateBefore(instanceId, lastSurvivingSeq).catch(() => null)
        : null
    if (stateSnapshot) {
      worldState = { ...worldState, ...(stateSnapshot.world_state || {}) }
      activeFlags = { ...activeFlags, ...(stateSnapshot.active_flags || {}) }
    }
    const stateSuffix = stateSnapshot ? survivors.filter((ev) => ev.sequence > stateSnapshot.sequence) : survivors
    for (const ev of stateSuffix) {
      worldState = applyStateMutations(worldState, ev.data?.state_mutations || {}, statLimits)
      activeFlags = applyFlagMutations(activeFlags, ev.data?.flag_mutations || {})
    }

    // 5. Current scene from the tail of survivors.
    const last = survivors[survivors.length - 1]
    const sceneTag = last?.scene_tag || 'dialogue'
    let turnCount = 0
    for (let i = survivors.length - 1; i >= 0; i--) {
      if (survivors[i].scene_tag === sceneTag) turnCount++
      else break
    }
    const rewindTimeAnchor =
      last?.time_anchor ||
      (await timeService.initialAnchor({
        instanceId,
        templateId: idString(template._id),
        sequence: 0,
      }))
    const rewindLocation = last?.location_anchor || null
    const groupSnapshot = last?.data.group_state_after
    const rewindGroupState = template.kind === 'group' ? {
      ...Object.fromEntries(Object.entries(instance.group_state || {}).filter(([key]) => key !== 'direct_threads' && key !== 'pending_direct')),
      ...(groupSnapshot?.direct_threads ? { direct_threads: groupSnapshot.direct_threads } : {}),
      silent_for: groupSnapshot?.silent_for || Object.fromEntries(Object.keys(instance.group_state?.silent_for || {}).map(id => [id, 0])),
      topics_used: groupSnapshot?.topics_used || 0,
      unprompted_since_player: groupSnapshot?.unprompted_since_player || 0,
      writing_calls: groupSnapshot?.writing_calls || 0,
      curated_through_sequence: groupSnapshot?.curated_through_sequence ?? 1,
      summarized_through_sequence: groupSnapshot?.summarized_through_sequence ?? 1,
    } : undefined

    // 6. Persist rolled-back instance state.
    await worldInstances().updateOne(
      { _id: iid },
      {
        $set: {
          ...(rewindGroupState ? { group_state: rewindGroupState } : {}),
          world_state: worldState,
          active_flags: activeFlags,
          current_scene: {
            tag: sceneTag,
            turn_count: turnCount,
            summary_pending: false,
          },
          current_time_anchor: rewindTimeAnchor,
          active_timeline_id: rewindTimeAnchor.timeline_id,
          default_calendar_id: rewindTimeAnchor.story_calendar?.calendar_id,
          current_location: rewindLocation,
          focus_character_id: null,
          'meta.total_events': survivors.length,
          'meta.total_memories': Math.max(0, (instance.meta?.total_memories || 0) - deletedMemories),
          // Milestones earned in the removed turns no longer happened.
          'meta.milestones': (instance.meta?.milestones || []).filter((m) => m.sequence < sequence),
          // The fate-seed marker may point at a removed turn; clamp it below the
          // rewind point so fate seeding isn't blocked on surviving play.
          'meta.last_fate_seed_sequence': Math.min(
            instance.meta?.last_fate_seed_sequence || 0,
            Math.max(0, sequence - 1),
          ),
          updated_at: new Date(),
        },
      },
    )

    // 7. Drop the cached session so the next generation uses fresh state.
    await getRedisClient().del(`session:${instanceId}`)

    // Tell every connected client which projections this rewind invalidated so
    // they can refetch the affected surfaces (see SHARED CONTRACT v1 item 4).
    try {
      await getRedisClient().publish(
        `user:${playerId}:events`,
        JSON.stringify({
          type: 'world_projection_updated',
          instance_id: instanceId,
          scopes: ['bonds', 'threads', 'recap', 'places', 'calendar', 'codex', 'presence'],
          source: 'rewind',
        }),
      )
    } catch (err) {
      console.warn('Rewind: world_projection_updated publish failed:', (err as Error).message)
    }

    return { success: true, deletedEvents: doomedIds.length, deletedMemories }
  },

  async editEvent(eventId: string, playerId: string, updates: any) {
    const eid = parseObjectId(eventId)
    const pid = parseObjectId(playerId)

    if (typeof updates.ai_response === 'string' && updates.ai_response.trim().length === 0) {
      throw new HttpError(400, 'ai_response cannot be empty.')
    }
    if (typeof updates.player_input === 'string' && updates.player_input.trim().length === 0) {
      throw new HttpError(400, 'player_input cannot be empty.')
    }
    const hasAiResponse = typeof updates.ai_response === 'string'
    const hasPlayerInput = typeof updates.player_input === 'string'
    if (!hasAiResponse && !hasPlayerInput) {
      throw new HttpError(400, 'No editable event fields provided. Use ai_response and/or player_input.')
    }

    const event = await events().findOne({
      _id: eid,
      player_id: pid,
    })
    if (!event) throw new Error('Event not found')
    if (event.data.lines) throw new HttpError(400, 'Editing and replaying messages is not available in group chats yet.')

    const nextAiResponse = updates.ai_response ?? event.data.ai_response
    const nextPlayerInput = updates.player_input ?? event.data.player_input
    const parsedPlayerInput = parsePlayerInput(nextPlayerInput || '')
    const aiChanged = typeof updates.ai_response === 'string' && updates.ai_response !== event.data.ai_response
    const playerChanged = typeof updates.player_input === 'string' && updates.player_input !== event.data.player_input
    const contentChanged = aiChanged || playerChanged
    if (!contentChanged) {
      throw new HttpError(400, 'Event edit did not change ai_response or player_input.')
    }
    const replayVariants = normalizeReplayVariants(event)
    const [editCharacterNames, editInstance, editPlayer] = await Promise.all([
      characterNamesForInstance(event.instance_id),
      worldInstances().findOne(
        { _id: event.instance_id, player_id: pid },
        {
          projection: {
            message_length: 1,
            narration_pov: 1,
            template_id: 1,
            world_state: 1,
            active_flags: 1,
            persona_snapshot: 1,
            current_location: 1,
            reply_language: 1,
          },
        },
      ),
      // The re-extracted chips are the player's own words too; read only the
      // onboarding gender, in the same round trip as the save.
      users().findOne({ _id: pid }, { projection: { 'preferences.gender': 1 } }),
    ])
    const editPlayerGender = effectivePlayerGender(
      editInstance?.persona_snapshot,
      editPlayer?.preferences?.gender,
    )
    const editTemplate = editInstance
      ? await worldTemplates().findOne(
          { _id: editInstance.template_id },
          { projection: { is_sentient: 1, seed_prompt: 1, global_lore: 1 } },
        )
      : null
    // §7: the event's own witness language wins, else the save's. No entry means
    // English/off, and then no witness may survive this edit.
    const editLanguageEntry = replyLanguageForEvent(event, editInstance)
    const editWitnessLanguage = witnessLanguageOf(editLanguageEntry)
    const storedEditWitness = storedWitness(event)
    const proseHygieneIssues = validateProseHygiene({
      narrative: nextAiResponse || '',
      characterNames: editCharacterNames,
      messageLength: editInstance?.message_length || 'medium',
      playerAddressMode: editTemplate?.is_sentient ? 'you' : editInstance?.narration_pov === 'first' ? 'self' : 'role',
      avoidOpeningNames: editCharacterNames,
      replyLanguage: editLanguageEntry?.code,
    })

    // The copy is made BEFORE the extraction (§7), so the extractor reads one
    // English view. A prose-only edit keeps the stored English prose; a
    // player-only edit copies both and the returned prose is discarded; both
    // changed is one copy of both. A refused copy reads native.
    let editAcceptedWitness: { player: string; prose: string } | null = null
    if (contentChanged && editWitnessLanguage) {
      const glossary = await witnessGlossaryFor({
        instanceId: event.instance_id,
        instance: editInstance,
        template: editTemplate,
        present: Array.isArray(event.data?.present_characters) ? event.data.present_characters : [],
        currentLocationName: (event as any).location_anchor?.name || editInstance?.current_location?.name || null,
      })
      const editProtagonistName =
        ((await characters().findOne({ instance_id: event.instance_id, is_protagonist: true })) as any)?.canonical_name ||
        editTemplate?.protagonist?.name ||
        null
      const { accepted } = await runFlowWitness({
        language: editWitnessLanguage,
        playerNative: nextPlayerInput || '',
        proseNative: nextAiResponse || '',
        ...(aiChanged && !playerChanged && storedEditWitness
          ? { knownPlayerEnglish: storedEditWitness.player_input }
          : {}),
        people: glossary.people,
        places: glossary.places,
        pov: (editInstance?.narration_pov || 'third') === 'first' ? 'first' : 'third',
        playerName: editInstance?.persona_snapshot?.name ?? null,
        protagonistName: editProtagonistName,
        isSentient: !!editTemplate?.is_sentient,
        worldContext: [editTemplate?.seed_prompt, editTemplate?.global_lore].filter(Boolean).join('\n'),
        event,
        instanceId: event.instance_id,
        playerId: pid,
        flow: 'edit',
      })
      if (accepted) {
        editAcceptedWitness = {
          player: accepted.player,
          // A player-only edit must leave the stored English prose alone.
          prose: playerChanged && !aiChanged && storedEditWitness ? storedEditWitness.ai_response : accepted.prose,
        }
      }
    }
    const editViewNarrative = editAcceptedWitness ? editAcceptedWitness.prose : nextAiResponse || ''
    const editViewPlayer = editAcceptedWitness ? editAcceptedWitness.player : nextPlayerInput || ''

    let nextReplayVariants = replayVariants
    let nextSelectedReplayIndex =
      typeof event.data?.selected_replay_index === 'number'
        ? event.data.selected_replay_index
        : Math.max(0, replayVariants.length - 1)
    // A rewritten narrative invalidates the old chips + presence. Rather than
    // blank them, regenerate from the NEW prose (same extractor/anchor/roster as
    // a primary turn) and store them on the new 'edit' variant so it behaves like
    // any other variant. Only the AI text matters here; a player-only edit leaves
    // the prose — and its chips — unchanged.
    let editChoices: Awaited<ReturnType<typeof extractSceneMetadata>>['choices'] | null = null
    let editChoicesEn: ChoiceEnglish[] | null = null
    let editPresent: string[] | null = null
    let editBeatLedger: Awaited<ReturnType<typeof extractSceneMetadata>>['beat_ledger'] | null = null
    let editTrackableMentions: ReturnType<typeof trackableMentionsForProse> | null = null

    if (aiChanged && typeof nextAiResponse === 'string' && nextAiResponse.trim()) {
      const editCodex = await characters()
        .find({ instance_id: event.instance_id })
        .sort({ mention_count: -1, updated_at: -1 })
        .limit(16)
        .toArray()
      const editProtagonistCard = (editCodex as any[]).find((c) => c.is_protagonist)
      // Same effective gender as replay and pick: a GM world's protagonist card
      // drops the line; a sentient world's never does, and a persona still wins.
      const editTurnGender = storyPlayerGender(
        editPlayerGender,
        editProtagonistCard,
        !!editInstance?.persona_snapshot,
        !!editTemplate?.is_sentient,
      )
      const editProtagonist = editTemplate?.is_sentient
        ? editInstance?.persona_snapshot?.name
          ? { name: editInstance.persona_snapshot.name, aliases: [] }
          : null
        : editProtagonistCard
          ? {
              name: editProtagonistCard.canonical_name,
              aliases: editProtagonistCard.aliases || [],
            }
          : editInstance?.persona_snapshot?.name
            ? { name: editInstance.persona_snapshot.name, aliases: [] }
            : null
      const editRoster = (editCodex as any[])
        .filter((c) => c.canonical_name && (editTemplate?.is_sentient || !c.is_protagonist))
        .map((c) => ({
          name: c.canonical_name as string,
          aliases: (c.aliases || []) as string[],
        }))
      const editKnownNames = (editCodex as any[]).flatMap((card) => [
        card?.canonical_name,
        ...((card?.aliases as string[]) || []),
      ]).filter((name): name is string => typeof name === 'string' && !!name.trim())
      const editCandidates = entityAdjudicationCandidates({
        prose: editViewNarrative,
        knownNames: editKnownNames,
        exclude: [editProtagonist?.name || '', ...(editProtagonist?.aliases || [])],
      })
      const [editMeta, editEntityAdjudication] = await Promise.all([
        extractSceneMetadata(
          editViewNarrative,
          statDescriptors(editTemplate?.base_stats_template || editInstance?.world_state),
          Object.keys(editInstance?.active_flags || {}),
          {
            isSentient: !!editTemplate?.is_sentient,
            currentLocationName: (event as any).location_anchor?.name || editInstance?.current_location?.name || null,
            protagonist: editProtagonist,
            roster: editRoster,
            worldContext: [editTemplate?.seed_prompt, editTemplate?.global_lore].filter(Boolean).join('\n'),
            playerGender: editTurnGender,
            // The player's own line, for the repeat check. On a non-English
            // turn this is the English view, and the native chips compare
            // against `choiceLanguage.playerInput` instead.
            playerInput: editViewPlayer,
            // English turn: the request is exactly as before. Non-English: the
            // witness half reads the English view and the choice half the native
            // values (§5/§7).
            ...(editWitnessLanguage
              ? {
                  choiceLanguage: {
                    name: editWitnessLanguage.name,
                    narrative: nextAiResponse || '',
                    playerInput: nextPlayerInput || '',
                  },
                  // The English line is known only when the copy settled.
                  ...(editAcceptedWitness ? { playerInputEnglish: editAcceptedWitness.player } : {}),
                }
              : {}),
          },
        ),
        adjudicateEntityCandidates({
          prose: editViewNarrative,
          candidates: editCandidates,
          knownCast: editKnownNames,
          knownPlaces: [],
          worldContext: [editTemplate?.seed_prompt, editTemplate?.global_lore].filter(Boolean).join('\n'),
        }),
      ])
      editMeta.present_characters = filterAdjudicatedPresence(
        editMeta.present_characters || [],
        editCandidates,
        editEntityAdjudication,
      )
      editChoices = editMeta.choices
      editChoicesEn = editMeta.choices_en ?? null
      editPresent = editMeta.present_characters
      editBeatLedger = editMeta.beat_ledger
      editTrackableMentions = trackableMentionsForProse({
        // The same side the live turn uses: the English prose on an accepted
        // copy, native on a refused/English one.
        prose: editViewNarrative,
        present: editPresent,
        codex: editCodex,
        exclude: editInstance?.persona_snapshot?.name ? [editInstance.persona_snapshot.name] : [],
      })

      nextReplayVariants = [...replayVariants]
      if (nextReplayVariants[nextReplayVariants.length - 1]?.narrative !== nextAiResponse) {
        nextReplayVariants.push({
          id: randomUUID(),
          narrative: nextAiResponse,
          model_used: event.data?.model_used || AI_MODELS.narrationSfw,
          created_at: new Date(),
          source: 'edit',
          prose_hygiene_issues: proseHygieneIssues,
          choices: editChoices,
          present_characters: editPresent,
          beat_ledger: editBeatLedger,
          trackable_mentions: editTrackableMentions || [],
          ...(editWitnessLanguage
            ? replayWitnessFields({
                language: editWitnessLanguage,
                accepted: editAcceptedWitness,
                // A prose edit replaces the chips.
                choices: editChoicesEn ?? undefined,
              })
            : {}),
        })
      }
      nextSelectedReplayIndex = nextReplayVariants.length - 1
    }

    // §7: the player text is shared by every variant, so a player edit touches
    // every variant that carries a witness. A refused copy invalidates them all;
    // an edit on a turn whose language is off removes any witness, event and
    // variants alike, so none outlives the text it was made from.
    const withoutWitness = (variant: any) => {
      if (!variant || typeof variant !== 'object') return variant
      const copy = { ...variant }
      delete copy.witness
      delete copy.witness_status
      return copy
    }
    if (contentChanged && !editLanguageEntry) {
      nextReplayVariants = nextReplayVariants.map(withoutWitness)
    } else if (playerChanged) {
      nextReplayVariants = nextReplayVariants.map((variant: any) => {
        if (!variant?.witness) return variant
        if (editAcceptedWitness) {
          return { ...variant, witness: { ...variant.witness, player_input: editAcceptedWitness.player } }
        }
        const copy = withoutWitness(variant)
        return { ...copy, witness_status: 'failed' as const }
      })
    }

    // The event's own witness fields (§7). An accepted copy sets `witness` and
    // clears any old failure; a refusal clears the witness and marks the turn;
    // language off removes both keys.
    const editWitnessSet: Record<string, unknown> = {}
    const editWitnessUnset: Record<string, ''> = {}
    if (contentChanged) {
      if (!editLanguageEntry) {
        // English: only touch a key that exists, so a plain English edit writes
        // the exact document it always did.
        if (event.data?.witness) editWitnessUnset['data.witness'] = ''
        if (event.data?.witness_status !== undefined) editWitnessUnset['data.witness_status'] = ''
      } else if (editAcceptedWitness && editWitnessLanguage) {
        editWitnessSet['data.witness'] = witnessEventFields({
          language: editWitnessLanguage,
          accepted: editAcceptedWitness,
          // A prose edit replaces the chips; a player-only edit keeps the
          // stored English chips (they were never re-derived).
          choices: aiChanged ? editChoicesEn ?? undefined : storedEditWitness?.choices,
        }).witness
        editWitnessUnset['data.witness_status'] = ''
      } else {
        editWitnessUnset['data.witness'] = ''
        editWitnessSet['data.witness_status'] = 'failed'
      }
    }

    await purgeMedia({ event_id: eid })
    await events().updateOne({ _id: eid }, {
      $unset: { 'data.voice_attribution': '', ...editWitnessUnset },
      $push: {
        edit_history: {
          previous_data: event.data,
          edited_at: new Date(),
        },
      },
      $set: {
        'data.ai_response': nextAiResponse,
        ...spokenLineUpdate(nextAiResponse, parsedPlayerInput.spoken, nextPlayerInput),
        'data.player_input': nextPlayerInput,
        'data.player_spoken_input': parsedPlayerInput.spoken,
        'data.player_narration_facts': parsedPlayerInput.narrationFacts,
        'data.replay_variants': nextReplayVariants,
        'data.selected_replay_index': nextSelectedReplayIndex,
        'data.prose_hygiene_issues': proseHygieneIssues,
        ...editWitnessSet,
        // Fresh chips + presence re-derived from the rewritten narrative.
        ...(aiChanged
          ? {
              'data.choices': editChoices || [],
              'data.present_characters': editPresent || [],
              'data.beat_ledger': editBeatLedger,
              'data.trackable_mentions': editTrackableMentions || [],
            }
          : {}),
        is_user_edited: true,
        updated_at: new Date(),
      },
    } as import('mongodb').UpdateFilter<import('../models/world-event.model').WorldEventDoc>)
    await purgeMedia({ event_id: eid })
    const spokenEvent = await events().findOne({ _id: eid })
    if (spokenEvent) await publishSpokenLines(spokenEvent).catch(() => {})

    let deletedMemories = 0

    if (contentChanged) {
      // §7: recuration reads the accepted English view (raw, spoken, facts and
      // prose); a refused or English edit keeps today's native values.
      const recurationInput = editAcceptedWitness
        ? parsePlayerInput(editAcceptedWitness.player)
        : parsedPlayerInput
      deletedMemories = await recurateMemoriesForEvent(
        event,
        playerId,
        recurationInput.raw,
        recurationInput.spoken,
        recurationInput.narrationFacts,
        editAcceptedWitness ? editAcceptedWitness.prose : nextAiResponse || '',
      )
      await staleSummariesCoveringEvent(event)
    }

    // Notify clients which projections this edit invalidated (SHARED CONTRACT v1
    // item 4). An AI rewrite can move bonds/threads/codex/places/etc.; a
    // player-only edit only reshapes recap/threads.
    try {
      await getRedisClient().publish(
        `user:${playerId}:events`,
        JSON.stringify({
          type: 'world_projection_updated',
          instance_id: idString(event.instance_id),
          scopes: aiChanged
            ? ['bonds', 'threads', 'recap', 'places', 'calendar', 'codex', 'presence']
            : ['threads', 'recap'],
          source: 'edit',
        }),
      )
    } catch (err) {
      console.warn('editEvent: world_projection_updated publish failed:', (err as Error).message)
    }

    return {
      success: true,
      memories_deleted: deletedMemories,
      recuration_queued: contentChanged,
      // Fresh chips + presence when the narrative was rewritten, so the client
      // can swap stale ones without a refetch (null when the prose was untouched).
      spoken_lines: wireSpokenLines(spokenEvent?.data.spoken_lines),
      choices: editChoices,
      present_characters: editPresent,
      trackable_mentions: editTrackableMentions,
    }
  },

  /**
   * Generate an alternative response for an event. When [onDelta] is supplied
   * the narration is streamed token-by-token through the callback (used by the
   * streaming worker path); otherwise it is generated in one shot (REST).
   */
  /**
   * [onSaved] is called once the version, its choices, people and place are saved,
   * and the cards are refolded after it. The caller must hold the turn lock until
   * this resolves: the refold drops the cards before it writes them back.
   * [superseded] answers true when newer work wants the turn, and stops the refold
   * early with this version's cards unread.
   */
  async replayEvent(
    eventId: string,
    playerId: string,
    onDelta?: (chunk: string) => void,
    onSaved?: (result: ReplayResult) => Promise<void>,
    superseded?: () => Promise<boolean>,
  ) {
    const eid = parseObjectId(eventId)
    const pid = parseObjectId(playerId)

    const event = await events().findOne({ _id: eid, player_id: pid })
    if (!event) throw new Error('Event not found')
    if (event.data.lines) throw new HttpError(400, 'Editing and replaying messages is not available in group chats yet.')
    if (!(event.data?.ai_response || '').trim() || event.data?.model_used === 'seed') {
      throw new Error('Replay is only supported for generated AI turns')
    }

    // Keep state consistency simple: replay only the latest turn in a thread.
    const newerCount = await events().countDocuments({
      instance_id: event.instance_id,
      sequence: { $gt: event.sequence },
    })
    if (newerCount > 0) {
      throw new Error('Replay is only available for the latest turn. Rewind first for earlier turns.')
    }

    const instance = await worldInstances().findOne({
      _id: event.instance_id,
      player_id: pid,
    })
    if (!instance) throw new Error('Instance not found')
    const template = await worldTemplates().findOne({
      _id: instance.template_id,
    })
    if (!template) throw new Error('Template not found')

    // The same read that answers NSFW consent carries the onboarding gender, so
    // the one effective gender costs no extra round trip on a replay.
    const player = await users().findOne(
      { _id: pid },
      { projection: { ...ADULT_CONSENT_PROJECTION, 'preferences.gender': 1 } },
    )
    const userNsfwEnabled = adultAllowed(player)
    const replayPlayerGender = effectivePlayerGender(instance.persona_snapshot, player?.preferences?.gender)

    const parsed = parsePlayerInput(event.data.player_input || '')
    const replayVariants = normalizeReplayVariants(event)
    const replayDepth = replayVariants.length // 1-based progression after base

    // Incremental retrieval widening per replay, bounded aggressively.
    const factor = Math.min(1 + replayDepth * 0.35, 2.5)
    const loreTopK = Math.min(
      Math.max(Math.round((template.max_lore_results || 10) * factor), template.max_lore_results || 10),
      40,
    )
    const memoryTopK = Math.min(
      Math.max(Math.round((template.max_context_memories || 25) * factor), template.max_context_memories || 25),
      80,
    )
    const recentWindow = Math.min(6 + replayDepth * 2, 20)

    const priorEvents = await events()
      .find({
        instance_id: event.instance_id,
        sequence: { $lt: event.sequence },
      })
      .sort({ sequence: -1 })
      .limit(recentWindow)
      .toArray()
    priorEvents.reverse()

    const activeSummary = await sceneSummaries().findOne(
      {
        instance_id: event.instance_id,
        'event_range.end_sequence': { $lt: priorEvents[0]?.sequence || 0 },
        status: { $ne: 'stale' },
      },
      { sort: { 'event_range.end_sequence': -1 } },
    )

    const codex = await characters()
      .find({ instance_id: event.instance_id })
      .sort({ mention_count: -1, updated_at: -1 })
      .limit(16)
      .toArray()
    const replayCodex: any[] = [...(codex as any[])]
    if (
      template.is_sentient &&
      template.protagonist?.name &&
      !replayCodex.some((c) => c.is_protagonist || c.canonical_name === template.protagonist?.name)
    ) {
      replayCodex.unshift({
        canonical_name: template.protagonist.name,
        persona: template.protagonist.persona,
        appearance: template.protagonist.appearance,
        immutable_facts: [],
        mutable_state: [],
        mention_count: 0,
        last_seen_sequence: event.sequence,
        is_protagonist: true,
      })
    }

    // The narrator and the choice pass read the protagonist card the same way:
    // a GM world's card drops the gender line, exactly as before; a sentient
    // world's never does, and a persona still wins over it.
    const replayTurnGender = storyPlayerGender(
      replayPlayerGender,
      replayCodex.find((card) => card?.is_protagonist),
      !!instance.persona_snapshot,
      !!template.is_sentient,
    )

    // §7: replay runs in the save's effective language. The stored witness is
    // the event's earlier English copy, usable only while it still exists.
    const replyLanguageEntry = effectiveReplyLanguage(instance.reply_language)
    const replayWitnessLanguage = witnessLanguageOf(replyLanguageEntry)
    const replayStoredWitness = storedWitness(event)

    // Recall keeps today's embedding text, except a turn with no player text
    // (a continue) embeds the English prose; keyword search prefers the stored
    // English player text because memories are written in English.
    const ragQuery = parsed.raw || witnessOf(event).ai_response || template.seed_prompt
    const keywordText = replayStoredWitness?.player_input?.trim() ? replayStoredWitness.player_input : undefined
    const rag = keywordText
      ? await queryRag(
          idString(template._id),
          idString(event.instance_id),
          ragQuery,
          loreTopK,
          memoryTopK,
          [],
          undefined,
          undefined,
          undefined,
          undefined,
          keywordText,
        )
      : await queryRag(idString(template._id), idString(event.instance_id), ragQuery, loreTopK, memoryTopK)

    const mode = instance.mode || DEFAULT_CHAT_MODE
    const modeWantsNsfw = mode === NSFW_MODE
    const sceneClass =
      template.is_nsfw_capable && userNsfwEnabled
        ? modeWantsNsfw
          ? 'nsfw'
          : classifyScene(replayStoredWitness?.player_input ?? parsed.raw, priorEvents)
        : 'sfw'
    const modelId =
      sceneClass === 'nsfw'
        ? template.model_preferences?.narration_nsfw || AI_MODELS.narrationNsfw
        : template.model_preferences?.narration_sfw || AI_MODELS.narrationSfw
    const replayFallbackModels = sceneClass === 'nsfw'
      ? AI_MODELS.narrationNsfwFallbacks
      : AI_MODELS.narrationSfwFallbacks

    const prompt = buildPrompt({
      seedPrompt: template.seed_prompt,
      isSentient: template.is_sentient,
      worldState: instance.world_state,
      activeFlags: instance.active_flags,
      globalLore: template.global_lore,
      retrievedLore: rag.loreTexts,
      retrievedMemories: rag.memoryTexts,
      openThreads: rag.openThreads,
      sceneSummary: activeSummary?.summary_text || null,
      recentEvents: priorEvents,
      userMessage: parsed.spoken || '[No spoken dialogue from player this turn.]',
      userSpokenInput: parsed.spoken,
      userNarrationFacts: parsed.narrationFacts,
      maxTokens: 7000,
      proseOnly: true,
      narrationPov: instance.narration_pov || 'third',
      chatMode: mode,
      narrativeStyle: template.narrative_style || '',
      narrationTone: instance.narration_tone,
      toneExampleSeed: idString(instance._id),
      styleNotes: template.style_notes || '',
      playerPersona: instance.persona_snapshot || null,
      playerGender: replayTurnGender,
      messageLength: instance.message_length || 'medium',
      characterCodex: replayCodex,
      focusCharacterName: (() => {
        const fid = instance.focus_character_id ? idString(instance.focus_character_id) : ''
        const c = replayCodex.find((x) => x._id && idString(x._id) === fid)
        return c?.canonical_name
      })(),
      replyLanguage: replyLanguageEntry,
    })

    const replayDirective = replayVariants
      .slice(-3)
      .map(
        (v, i) =>
          `Variant ${replayVariants.length - Math.min(3, replayVariants.length) + i + 1}: ${continuityText(v.narrative || '')}`,
      )
      .join('\n')

    // The replay directive MUST sit BEFORE the final user turn. If appended
    // after it, the model often "answers" the directive — emitting the raw
    // REQUIREMENTS/bullet text instead of narrating. Splicing it in just before
    // the user message keeps the user turn last, so the model replies in-story.
    const baseMessages = prompt.messages
    const replayMessages = spliceReplayDirective(
      baseMessages,
      `REPLAY OPTIMIZATION DIRECTIVE (instruction — do NOT repeat or quote this; respond only with in-character story prose):
- Produce a DISTINCT alternative response to the same turn.
- Improve precision, characterization, and continuity.
- Keep canonical narration facts true.
- Keep within context constraints (do not invent off-screen lore).
- If prior variants were weak, correct that.

REPLAY HYGIENE:
- This is an alternative handling of the SAME story beat, not a new timeline branch.
- Keep the same player intent, scene scope, involved characters, and canonical facts.
- Do not introduce new named characters, locations, lore, danger, romance, or escalation merely to be distinct.
- Distinct means better characterization, clearer prose, sharper continuity, cleaner formatting, or better pacing.
- If prior variants had hygiene issues, fix them; do not imitate their wording, structure, or mistakes.
- Do not line-edit, paraphrase, or lightly expand the immediately previous variant. Recompose the beat from the player turn and continuity facts.
- Preserve the player's *action/narration* facts as already happened in this same beat; never respond as if those actions are only pending.
- Natural conversation flow is mandatory: do not open with a character name, do not repeat protagonist or side-character names unless clarity requires it, and avoid full canonical names in ordinary narration.

Recent variants (for contrast, do not copy):
${replayDirective || '(none)'}`,
      replyLanguageEntry,
    )
    const replayTemp = Math.max(0.4, narrationTemperature(modelId) - replayDepth * 0.04)
    // Match the alternative's length budget to the player's chosen reply length,
    // exactly like the primary turn — so a regenerate respects short/medium/long
    // instead of always running to a fixed 900-token ceiling.
    const replayMaxTokens = lengthMaxTokens(instance.message_length || 'medium')
    const replayResult = onDelta
      ? await callLLMStreamWithFallback(
          {
            model: modelId,
            messages: replayMessages,
            temperature: replayTemp,
            maxTokens: replayMaxTokens,
            sessionId: idString(instance._id),
          },
          replayFallbackModels,
          onDelta,
        )
      : await callLLMWithFallback(
          {
            model: modelId,
            messages: replayMessages,
            temperature: replayTemp,
            maxTokens: replayMaxTokens,
            sessionId: idString(instance._id),
          },
          replayFallbackModels,
        )
    const replayNarrative = replayResult.content
    const replayModelId = replayResult.model
    const repairedReplay = await repairProseHygiene({
      narrative: replayNarrative.trim(),
      characterNames: replayCodex.map((c) => c.canonical_name),
      messageLength: instance.message_length || 'medium',
      playerAddressMode: template.is_sentient
          ? 'you'
          : (instance.narration_pov || 'third') === 'first'
          ? 'self'
          : 'role',
      previousOpeningNames: (() => {
        const previousOpeningName = openingCharacterName(
          priorEvents,
          replayCodex.map((c) => c.canonical_name),
        )
        return previousOpeningName ? [previousOpeningName] : []
      })(),
      avoidOpeningNames: replayCodex.map((c) => c.canonical_name),
      // A non-English replay must never be repaired into English: the rewrite
      // is told to stay in the save's language, and the validator keeps only
      // language-neutral codes.
      replyLanguage: replyLanguageEntry?.code,
      replyLanguageName: replyLanguageEntry?.name,
      // Replay repair follows the same reliable formatting path as live turns.
      model: AI_MODELS.metadata,
    })

    // A replay must never overwrite the selected version with the same prose.
    // The model may vary only Markdown markers while returning an otherwise
    // identical completion; normalize those cosmetic differences before the
    // comparison.  The client restores the original event on this error, so an
    // unhelpful duplicate cannot become canonical or pollute rewind history.
    if (duplicatesExistingReplay(repairedReplay.narrative, replayVariants)) {
      throw new HttpError(
        422,
        'That replay matched the existing response. Nothing was changed; please try Replay again.',
      )
    }

    // §7: the final NATIVE prose gets its hidden English copy, awaited BEFORE
    // any extractor. A prose-only turn needs no retranslation of the player
    // text when the event's usable witness is in the same language. A refused
    // copy reads native on both sides.
    let replayAcceptedWitness: { player: string; prose: string } | null = null
    if (replayWitnessLanguage) {
      const newestPrior = priorEvents[priorEvents.length - 1]
      const presentNow = Array.isArray(newestPrior?.data?.present_characters)
        ? newestPrior.data.present_characters.filter((name: unknown): name is string => typeof name === 'string')
        : []
      const glossary = await witnessGlossaryFor({
        instanceId: event.instance_id,
        instance,
        template,
        present: presentNow,
        currentLocationName: (event as any).location_anchor?.name || instance.current_location?.name || null,
      })
      const protagonistName =
        replayCodex.find((card) => card?.is_protagonist)?.canonical_name || template.protagonist?.name || null
      const { accepted } = await runFlowWitness({
        language: replayWitnessLanguage,
        playerNative: event.data.player_input || '',
        proseNative: repairedReplay.narrative,
        ...(replayStoredWitness && replayStoredWitness.lang === replayWitnessLanguage.code
          ? { knownPlayerEnglish: replayStoredWitness.player_input }
          : {}),
        people: glossary.people,
        places: glossary.places,
        pov: (instance.narration_pov || 'third') === 'first' ? 'first' : 'third',
        playerName: instance.persona_snapshot?.name ?? null,
        protagonistName,
        isSentient: !!template.is_sentient,
        worldContext: [template.seed_prompt, template.global_lore].filter(Boolean).join('\n'),
        event,
        instanceId: event.instance_id,
        playerId: pid,
        flow: 'replay',
      })
      replayAcceptedWitness = accepted
    }
    // ONE view, never mixed: the accepted copy's two texts, or native both.
    const replayViewNarrative = replayAcceptedWitness ? replayAcceptedWitness.prose : repairedReplay.narrative
    const replayViewPlayer = replayAcceptedWitness ? replayAcceptedWitness.player : event.data.player_input || ''

    // Regenerate the turn projections FROM THE NEW VARIANT. Replay is limited to
    // the latest turn, so we can safely recompute the instance's current state
    // from prior event deltas + this replay's extracted mutations/location.
    const replayProjection = await projectLatestReplayTurn({
      event,
      playerId,
      instance,
      template,
      narrative: replayViewNarrative,
      playerInput: replayViewPlayer,
      codex: replayCodex,
      playerGender: replayTurnGender,
      ...(replayWitnessLanguage
        ? {
            languageName: replayWitnessLanguage.name,
            nativeNarrative: repairedReplay.narrative,
            nativePlayerInput: event.data.player_input || '',
            ...(replayAcceptedWitness ? { playerInputEnglish: replayAcceptedWitness.player } : {}),
          }
        : {}),
    })
    const replayMeta = replayProjection.meta
    const extractDeltas = () => extractReplayCodexDeltas({
      event,
      playerId,
      instance,
      template,
      narrative: replayViewNarrative,
      playerInput: replayViewPlayer,
      presentCharacters: replayMeta.present_characters,
    })
    // With a caller waiting to be told, the cards are read after the version is
    // saved (below); without one the replay is whole before it returns.
    const replayCodexDeltas = onSaved ? null : await extractDeltas()
    // Claimed in the same write that replaces the prose: the old prose's own card
    // pass loses its claim, the repair sweep leaves this one alone, and a worker
    // that dies here leaves the turn for that sweep instead of stale deltas.
    const codexClaimedAt = new Date()
    const replayTrackableMentions = trackableMentionsForProse({
      // The same side the live turn uses.
      prose: replayViewNarrative,
      present: replayMeta.present_characters,
      codex: replayCodex,
      exclude: instance.persona_snapshot?.name ? [instance.persona_snapshot.name] : [],
    })
    // The first pass over this turn may have landed while the replay was written.
    const ledgerNow = onSaved
      ? (await events().findOne({ _id: eid }, { projection: { 'data.codex_deltas': 1, 'data.codex_refold': 1 } }))?.data
      : event.data
    const hadLedgeredCodexDeltas = Array.isArray(event.data?.codex_deltas) || Array.isArray(ledgerNow?.codex_deltas) ||
      ledgerNow?.codex_refold === true
    const projectionKey = await replayProjectionKeyFor(event)
    const projectionOf = (narrative: string, from: { state_mutations?: any; flag_mutations?: any }, sceneTag: string,
      anchor: any, codexDeltas?: CharacterCodexDelta[]): ReplayVariantProjection => ({
      key: projectionKey(narrative),
      state_mutations: from.state_mutations || {},
      flag_mutations: from.flag_mutations || {},
      scene_tag: sceneTag,
      location_anchor: anchor ?? null,
      ...(codexDeltas ? { codex_deltas: codexDeltas } : {}),
    })
    // The first replay: version one is the turn as it stands, so keep what it did.
    const [firstVersion] = replayVariants
    const keptVariants = replayVariants.length === 1 && !event.is_user_edited &&
      firstVersion.narrative === event.data?.ai_response && !firstVersion.projection
      ? [{
          ...firstVersion,
          projection: projectionOf(firstVersion.narrative, event.data, event.scene_tag, event.location_anchor,
            event.data?.codex_deltas ?? ledgerNow?.codex_deltas),
        }]
      : replayVariants

    const nextVariant = {
      id: randomUUID(),
      narrative: repairedReplay.narrative,
      model_used: replayModelId,
      ...(replayModelId !== modelId ? { requested_model: modelId } : {}),
      ...(replayResult.fallbackAttempts.length ? { fallback_attempts: replayResult.fallbackAttempts } : {}),
      created_at: new Date(),
      source: 'replay',
      prose_hygiene_issues: repairedReplay.issues,
      choices: replayMeta.choices,
      present_characters: replayMeta.present_characters,
      beat_ledger: replayMeta.beat_ledger,
      trackable_mentions: replayTrackableMentions,
      state_mutations: replayMeta.state_mutations,
      flag_mutations: replayMeta.flag_mutations,
      scene_tag: replayMeta.scene_tag,
      projection: projectionOf(repairedReplay.narrative, replayMeta, replayMeta.scene_tag, replayProjection.locationAnchor,
        replayCodexDeltas ?? undefined),
      // §5/§7: the native chips are stored, and the witness holds English pairs
      // by index. A refusal marks the variant so selecting it retries once.
      ...(replayWitnessLanguage
        ? replayWitnessFields({
            language: replayWitnessLanguage,
            accepted: replayAcceptedWitness,
            choices: replayMeta.choices_en,
          })
        : {}),
      retrieval_profile: {
        lore_top_k: loreTopK,
        memory_top_k: memoryTopK,
        recent_event_window: recentWindow,
      },
    }
    const nextVariants = [...keptVariants, nextVariant]
    const selectedIdx = nextVariants.length - 1

    // The event's own witness (§7): accepted sets it and clears an old failure;
    // refused clears it and marks the turn; English/off removes both, so no
    // witness outlives the prose it was made from.
    const replayWitnessSet: Record<string, unknown> = {}
    const replayWitnessUnset: Record<string, ''> = {}
    if (replayWitnessLanguage) {
      if (replayAcceptedWitness) {
        replayWitnessSet['data.witness'] = witnessEventFields({
          language: replayWitnessLanguage,
          accepted: replayAcceptedWitness,
          choices: replayMeta.choices_en,
        }).witness
        replayWitnessUnset['data.witness_status'] = ''
      } else {
        replayWitnessUnset['data.witness'] = ''
        replayWitnessSet['data.witness_status'] = 'failed'
      }
    } else {
      // English: only remove a key that exists, so a plain English replay writes
      // the exact document it always did.
      if (event.data?.witness) replayWitnessUnset['data.witness'] = ''
      if (event.data?.witness_status !== undefined) replayWitnessUnset['data.witness_status'] = ''
    }

    await purgeMedia({ event_id: eid })
    await events().updateOne({ _id: eid }, {
      $unset: {
        'data.voice_attribution': '',
        ...replayWitnessUnset,
        ...(replayCodexDeltas ? {} : { 'data.codex_deltas': '', 'data.codex_projection_error': '', 'data.codex_projection_attempts': '' }),
      },
      $push: {
        edit_history: {
          previous_data: withoutVariants(event.data),
          edited_at: new Date(),
        },
      },
      $set: {
        'data.ai_response': nextVariant.narrative,
        ...spokenLineUpdate(nextVariant.narrative, event.data.player_spoken_input ?? event.data.player_input, event.data.player_input),
        'data.model_used': replayModelId,
        ...(replayModelId !== modelId ? { 'data.requested_model': modelId } : {}),
        ...(replayResult.fallbackAttempts.length ? { 'data.fallback_attempts': replayResult.fallbackAttempts } : {}),
        'data.replay_variants': nextVariants,
        'data.selected_replay_index': selectedIdx,
        'data.prose_hygiene_issues': repairedReplay.issues,
        // Fresh projections, re-derived from the NEW variant (the prior ones
        // reflected the replaced prose).
        'data.choices': replayMeta.choices,
        'data.present_characters': replayMeta.present_characters,
        'data.beat_ledger': replayMeta.beat_ledger,
        'data.trackable_mentions': replayTrackableMentions,
        'data.state_mutations': replayMeta.state_mutations,
        'data.flag_mutations': replayMeta.flag_mutations,
        ...(replayCodexDeltas
          ? { 'data.codex_deltas': replayCodexDeltas }
          : {
              'data.codex_projection_status': 'processing' as const,
              'data.codex_projection_claimed_at': codexClaimedAt,
              // A worker that dies before the refold leaves this for the repair.
              ...(hadLedgeredCodexDeltas ? { 'data.codex_refold': true as const } : {}),
            }),
        scene_tag: replayMeta.scene_tag,
        location_anchor: replayProjection.locationAnchor,
        ...replayWitnessSet,
        updated_at: new Date(),
      },
    } as import('mongodb').UpdateFilter<import('../models/world-event.model').WorldEventDoc>)
    await purgeMedia({ event_id: eid })
    const spokenEvent = await events().findOne({ _id: eid })
    if (spokenEvent) await publishSpokenLines(spokenEvent).catch(() => {})

    await worldInstances().updateOne(
      { _id: event.instance_id, player_id: pid },
      {
        $set: {
          world_state: replayProjection.worldState,
          active_flags: replayProjection.activeFlags,
          current_scene: replayProjection.currentScene,
          current_location: replayProjection.locationAnchor,
          updated_at: new Date(),
        },
      },
    )
    await getRedisClient().del(`session:${idString(event.instance_id)}`)

    // The memory extractor reads the same one view as every other extractor.
    const replayRecurationInput = replayAcceptedWitness ? parsePlayerInput(replayAcceptedWitness.player) : parsed
    const deletedMemories = await recurateMemoriesForEvent(
      event,
      playerId,
      replayRecurationInput.raw,
      replayRecurationInput.spoken,
      replayRecurationInput.narrationFacts,
      replayViewNarrative,
    )
    await staleSummariesCoveringEvent(event)
    const rebuildCards = (deltas: CharacterCodexDelta[]) => rebuildCodexAndRelationsAfterReplay({
      event,
      playerId,
      instance,
      template,
      narrative: replayViewNarrative,
      playerInput: replayViewPlayer,
      deltas,
      forceExactRebuild: hadLedgeredCodexDeltas,
    }).catch((err) => {
      console.warn('Replay projection: codex/kinship rebuild skipped:', (err as Error).message)
    })
    if (replayCodexDeltas) await rebuildCards(replayCodexDeltas)

    const updated = await events().findOne({ _id: eid })
    // Post-replay instance projection for the replay_complete frame (SHARED
    // CONTRACT v1 item 3) so the client can update the Play instance directly.
    // current_time_anchor is unchanged by replay, so read it from the instance.
    const instance_state = {
      world_state: replayProjection.worldState,
      active_flags: replayProjection.activeFlags,
      current_scene: replayProjection.currentScene,
      current_location: replayProjection.locationAnchor,
      current_time_anchor: (instance as any).current_time_anchor ?? null,
    }
    const result: ReplayResult = {
      success: true,
      event: updated ? (await withTurnMedia([publicMediaEvent(updated)]))[0] : updated,
      replay_count: nextVariants.length,
      selected_index: selectedIdx,
      memories_deleted: deletedMemories,
      instance_state,
    }
    if (onSaved) {
      await onSaved(result)
      await finishReplayCards({
        event, claimedAt: codexClaimedAt, extractDeltas, rebuildCards, variantIndex: selectedIdx, superseded,
      })
    }
    return result
  },

  async selectReplayVariant(eventId: string, playerId: string, variantIndex: number) {
    const eid = parseObjectId(eventId)
    const pid = parseObjectId(playerId)
    const event = await events().findOne({ _id: eid, player_id: pid })
    if (!event) throw new Error('Event not found')
    if (event.data.lines) throw new HttpError(400, 'Editing and replaying messages is not available in group chats yet.')

    const variants = normalizeReplayVariants(event)
    if (variantIndex < 0 || variantIndex >= variants.length) {
      throw new Error('Invalid replay variant index')
    }

    const newerCount = await events().countDocuments({
      instance_id: event.instance_id,
      sequence: { $gt: event.sequence },
    })
    if (newerCount > 0) {
      throw new Error('Replay variant selection is only available for the latest turn. Rewind first for earlier turns.')
    }

    const chosen = variants[variantIndex]
    const nextAi = chosen.narrative || event.data.ai_response || ''
    const changed = nextAi !== event.data.ai_response
    const [selectedCharacterNames, selectedInstance, selectedCodex, selectedUser] = await Promise.all([
      characterNamesForInstance(event.instance_id),
      worldInstances().findOne(
        { _id: event.instance_id, player_id: pid },
        {
          projection: {
            message_length: 1,
            narration_pov: 1,
            template_id: 1,
            world_state: 1,
            active_flags: 1,
            persona_snapshot: 1,
            current_location: 1,
            focus_character_id: 1,
            reply_language: 1,
          },
        },
      ),
      characters()
        .find({ instance_id: event.instance_id })
        .sort({ mention_count: -1, updated_at: -1 })
        .limit(16)
        .toArray(),
      // The choice half re-extracted by a pick is the player's own words too;
      // read only the onboarding gender, in the same round trip.
      users().findOne({ _id: pid }, { projection: { 'preferences.gender': 1 } }),
    ])
    const selectedPlayerGender = effectivePlayerGender(
      selectedInstance?.persona_snapshot,
      selectedUser?.preferences?.gender,
    )
    const selectedTemplate = selectedInstance
      ? await worldTemplates().findOne(
          { _id: selectedInstance.template_id },
          {
            projection: {
              is_sentient: 1,
              seed_prompt: 1,
              global_lore: 1,
              base_stats_template: 1,
              flag_definitions: 1,
            },
          },
        )
      : null

    // §7: the chosen variant decides the view. Its own witness wins; a failed
    // one gets one new attempt; a variant with neither is an English turn and
    // carries no witness. When the prose did not change, the witness is not
    // touched at all.
    const chosenWitness = storedWitness({ data: chosen })
    const chosenFailed = chosen?.witness_status === 'failed'
    const chosenFailedLanguage =
      effectiveReplyLanguage(selectedInstance?.reply_language) ??
      effectiveReplyLanguage(event.data.witness?.lang)
    const selectLanguageEntry = chosenWitness
      ? effectiveReplyLanguage(chosenWitness.lang)
      : chosenFailed
        ? chosenFailedLanguage
        : undefined
    const selectWitnessLanguage = witnessLanguageOf(selectLanguageEntry)
    let selectAcceptedWitness: { player: string; prose: string } | null = null
    let selectViewNarrative = chosenWitness
      ? chosenWitness.ai_response
      : chosen.narrative || event.data.ai_response || ''
    let selectViewPlayer = chosenWitness ? chosenWitness.player_input : event.data.player_input || ''

    if (changed && chosenFailed && selectWitnessLanguage && selectedInstance) {
      const glossary = await witnessGlossaryFor({
        instanceId: event.instance_id,
        instance: selectedInstance,
        template: selectedTemplate,
        present: Array.isArray(event.data?.present_characters) ? event.data.present_characters : [],
        currentLocationName: (event as any).location_anchor?.name || selectedInstance.current_location?.name || null,
      })
      const protagonistName =
        (selectedCodex as any[]).find((card) => card?.is_protagonist)?.canonical_name ||
        selectedTemplate?.protagonist?.name ||
        null
      const { accepted } = await runFlowWitness({
        language: selectWitnessLanguage,
        playerNative: event.data.player_input || '',
        proseNative: nextAi,
        people: glossary.people,
        places: glossary.places,
        pov: (selectedInstance.narration_pov || 'third') === 'first' ? 'first' : 'third',
        playerName: selectedInstance.persona_snapshot?.name ?? null,
        protagonistName,
        isSentient: !!selectedTemplate?.is_sentient,
        worldContext: [selectedTemplate?.seed_prompt, selectedTemplate?.global_lore].filter(Boolean).join('\n'),
        event,
        instanceId: event.instance_id,
        playerId: pid,
        flow: 'select',
      })
      selectAcceptedWitness = accepted
      if (accepted) {
        selectViewNarrative = accepted.prose
        selectViewPlayer = accepted.player
      } else {
        selectViewNarrative = nextAi
        selectViewPlayer = event.data.player_input || ''
      }
    }

    const proseHygieneIssues = Array.isArray(chosen.prose_hygiene_issues)
      ? chosen.prose_hygiene_issues
      : validateProseHygiene({
          narrative: nextAi,
          characterNames: selectedCharacterNames,
          messageLength: selectedInstance?.message_length || 'medium',
          playerAddressMode: selectedTemplate?.is_sentient
            ? 'you'
            : selectedInstance?.narration_pov === 'first'
              ? 'self'
              : 'role',
          avoidOpeningNames: selectedCharacterNames,
          replyLanguage: selectLanguageEntry?.code,
        })

    const reused = changed && selectedInstance && selectedTemplate ? await reusableReplayProjection(event, chosen) : null
    const selectedProjection: Awaited<ReturnType<typeof projectLatestReplayTurn>> | null =
      reused
        ? {
            meta: {
              choices: chosen.choices,
              present_characters: chosen.present_characters,
              beat_ledger: chosen.beat_ledger,
              state_mutations: reused.state_mutations,
              flag_mutations: reused.flag_mutations,
              scene_tag: reused.scene_tag,
            } as Awaited<ReturnType<typeof projectLatestReplayTurn>>['meta'],
            locationAnchor: reused.location_anchor as any,
            ...(await deriveLatestTurnState({ event, template: selectedTemplate, meta: reused })),
          }
        : changed && selectedInstance && selectedTemplate
        ? await projectLatestReplayTurn({
            event,
            playerId,
            instance: selectedInstance,
            template: selectedTemplate,
            narrative: selectViewNarrative,
            playerInput: selectViewPlayer,
            codex: selectedCodex as any[],
            playerGender: selectedPlayerGender,
            ...(selectWitnessLanguage
              ? {
                  languageName: selectWitnessLanguage.name,
                  nativeNarrative: nextAi,
                  nativePlayerInput: event.data.player_input || '',
                  ...(selectAcceptedWitness ? { playerInputEnglish: selectAcceptedWitness.player } : {}),
                }
              : {}),
          })
        : null
    // An empty list may be a reading that failed, so it is read again.
    const selectedCodexDeltas =
      reused?.codex_deltas?.length
        ? reused.codex_deltas as CharacterCodexDelta[]
        : changed && selectedProjection && selectedInstance && selectedTemplate
        ? await extractReplayCodexDeltas({
            event,
            playerId,
            instance: selectedInstance,
            template: selectedTemplate,
            narrative: selectViewNarrative,
            playerInput: selectViewPlayer,
            presentCharacters: selectedProjection.meta.present_characters,
          })
        : null
    const selectedTrackableMentions =
      changed && selectedProjection && selectedInstance
        ? trackableMentionsForProse({
            prose: selectViewNarrative,
            present: selectedProjection.meta.present_characters,
            codex: selectedCodex,
            exclude: selectedInstance.persona_snapshot?.name ? [selectedInstance.persona_snapshot.name] : [],
        })
        : null
    const hadLedgeredCodexDeltas = Array.isArray(event.data?.codex_deltas) || event.data?.codex_refold === true

    // §7: the event's witness follows the chosen view. A variant with its own
    // usable witness rebuilds it; a failed variant's one retry either sets it
    // or leaves it failed; a variant with neither clears both. An unchanged
    // prose never touches it.
    const selectWitnessSet: Record<string, unknown> = {}
    const selectWitnessUnset: Record<string, ''> = {}
    if (changed) {
      if (chosenWitness) {
        const parsedEnglish = parsePlayerInput(chosenWitness.player_input)
        const alignedChoices =
          chosenWitness.choices &&
          Array.isArray(chosen.choices) &&
          chosenWitness.choices.length === chosen.choices.length
            ? chosenWitness.choices
            : undefined
        selectWitnessSet['data.witness'] = {
          lang: chosenWitness.lang,
          ai_response: chosenWitness.ai_response,
          player_input: chosenWitness.player_input,
          player_spoken_input: parsedEnglish.spoken,
          player_narration_facts: parsedEnglish.narrationFacts,
          ...(alignedChoices ? { choices: alignedChoices } : {}),
        }
        selectWitnessUnset['data.witness_status'] = ''
      } else if (chosenFailed) {
        if (selectWitnessLanguage && selectAcceptedWitness) {
          selectWitnessSet['data.witness'] = witnessEventFields({
            language: selectWitnessLanguage,
            accepted: selectAcceptedWitness,
          }).witness
          selectWitnessUnset['data.witness_status'] = ''
        } else if (selectWitnessLanguage) {
          selectWitnessUnset['data.witness'] = ''
          selectWitnessSet['data.witness_status'] = 'failed'
        } else if (event.data?.witness || event.data?.witness_status !== undefined) {
          // No language to retry in: the turn is English now; clear only what exists.
          if (event.data?.witness) selectWitnessUnset['data.witness'] = ''
          if (event.data?.witness_status !== undefined) selectWitnessUnset['data.witness_status'] = ''
        }
      } else if (event.data?.witness || event.data?.witness_status !== undefined) {
        // Neither: an English turn's variant; a plain English select writes the
        // exact document it always did.
        if (event.data?.witness) selectWitnessUnset['data.witness'] = ''
        if (event.data?.witness_status !== undefined) selectWitnessUnset['data.witness_status'] = ''
      }
    }

    // Choices/presence are part of a replay variant's player-facing snapshot.
    // Do not overwrite a stored variant's chips merely because choosing it also
    // reprojects state: a second metadata extraction is nondeterministic and
    // made the base variant display a different menu from the one it saved.
    // Only legacy variants with no saved snapshot fall back to re-extraction.
    const selectedChoices = Array.isArray(chosen.choices) && chosen.choices.length > 0
      ? chosen.choices
      : selectedProjection?.meta.choices ?? []
    const selectedPresentCharacters = Array.isArray(chosen.present_characters)
      ? chosen.present_characters
      : selectedProjection?.meta.present_characters ?? []
    const selectedBeatLedger = chosen.beat_ledger ?? selectedProjection?.meta.beat_ledger ?? event.data?.beat_ledger

    const nextVariants = [...variants]
    if (selectedProjection) {
      nextVariants[variantIndex] = {
        ...chosen,
        prose_hygiene_issues: proseHygieneIssues,
        choices: selectedChoices,
        present_characters: selectedPresentCharacters,
        beat_ledger: selectedBeatLedger,
        trackable_mentions: selectedTrackableMentions ?? chosen.trackable_mentions ?? [],
        state_mutations: selectedProjection.meta.state_mutations,
        flag_mutations: selectedProjection.meta.flag_mutations,
        scene_tag: selectedProjection.meta.scene_tag,
        projection: {
          key: reused?.key ?? (await replayProjectionKeyFor(event))(chosen.narrative || ''),
          state_mutations: selectedProjection.meta.state_mutations || {},
          flag_mutations: selectedProjection.meta.flag_mutations || {},
          scene_tag: selectedProjection.meta.scene_tag,
          location_anchor: selectedProjection.locationAnchor,
          ...(selectedCodexDeltas ? { codex_deltas: selectedCodexDeltas } : {}),
        } satisfies ReplayVariantProjection,
      }
    }
    // This version's cards are whole, so a pass a stopped replay left open is closed.
    const closesCards = !!selectedCodexDeltas && ['pending', 'processing'].includes(event.data?.codex_projection_status || '')
    // A failed variant whose retry succeeded keeps its copy, so choosing it again
    // neither pays for another one nor risks losing it.
    if (changed && chosenFailed && selectWitnessLanguage && selectAcceptedWitness) {
      const { witness_status: _failed, ...retried } = nextVariants[variantIndex]
      nextVariants[variantIndex] = {
        ...retried,
        ...replayWitnessFields({ language: selectWitnessLanguage, accepted: selectAcceptedWitness }),
      }
    }

    await purgeMedia({ event_id: eid })
    await events().updateOne({ _id: eid }, {
      $unset: {
        'data.voice_attribution': '',
        ...selectWitnessUnset,
        ...(closesCards ? { 'data.codex_projection_claimed_at': '' } : {}),
      },
      $push: {
        edit_history: {
          previous_data: withoutVariants(event.data),
          edited_at: new Date(),
        },
      },
      $set: {
        'data.ai_response': nextAi,
        ...spokenLineUpdate(nextAi, event.data.player_spoken_input ?? event.data.player_input, event.data.player_input),
        'data.model_used': chosen.model_used || event.data.model_used,
        'data.replay_variants': nextVariants,
        'data.selected_replay_index': variantIndex,
        'data.prose_hygiene_issues': proseHygieneIssues,
        // Restore the chosen variant's projections. If this selection changes
        // canonical prose, re-extract so older variants that predate projection
        // fields cannot leave stale chips/presence/state behind.
        'data.choices': selectedChoices,
        'data.present_characters': selectedPresentCharacters,
        ...(selectedBeatLedger ? { 'data.beat_ledger': selectedBeatLedger } : {}),
        ...(selectedTrackableMentions ? { 'data.trackable_mentions': selectedTrackableMentions } : {}),
        ...(selectedCodexDeltas ? { 'data.codex_deltas': selectedCodexDeltas } : {}),
        ...(closesCards ? { 'data.codex_projection_status': 'completed' as const } : {}),
        ...(selectedProjection
          ? {
              'data.state_mutations': selectedProjection.meta.state_mutations,
              'data.flag_mutations': selectedProjection.meta.flag_mutations,
              scene_tag: selectedProjection.meta.scene_tag,
              location_anchor: selectedProjection.locationAnchor,
            }
          : {}),
        ...selectWitnessSet,
        updated_at: new Date(),
      },
    } as import('mongodb').UpdateFilter<import('../models/world-event.model').WorldEventDoc>)
    await purgeMedia({ event_id: eid })
    const spokenEvent = await events().findOne({ _id: eid })
    if (spokenEvent) await publishSpokenLines(spokenEvent).catch(() => {})

    if (selectedProjection) {
      await worldInstances().updateOne(
        { _id: event.instance_id, player_id: pid },
        {
          $set: {
            world_state: selectedProjection.worldState,
            active_flags: selectedProjection.activeFlags,
            current_scene: selectedProjection.currentScene,
            current_location: selectedProjection.locationAnchor,
            updated_at: new Date(),
          },
        },
      )
      await getRedisClient().del(`session:${idString(event.instance_id)}`)
    }

    let deletedMemories = 0
    if (changed) {
      // The memory extractor reads the chosen view, English when the variant
      // carried a usable copy and native otherwise.
      const recurationInput = parsePlayerInput(selectViewPlayer)
      deletedMemories = await recurateMemoriesForEvent(
        event,
        playerId,
        recurationInput.raw,
        recurationInput.spoken,
        recurationInput.narrationFacts,
        selectViewNarrative,
      )
      await staleSummariesCoveringEvent(event)
      if (selectedProjection && selectedInstance && selectedTemplate && selectedCodexDeltas) {
        await rebuildCodexAndRelationsAfterReplay({
          event,
          playerId,
          instance: selectedInstance,
          template: selectedTemplate,
          narrative: selectViewNarrative,
          playerInput: selectViewPlayer,
          deltas: selectedCodexDeltas,
          forceExactRebuild: hadLedgeredCodexDeltas,
        }).catch((err) => {
          console.warn('Replay selection: codex/kinship rebuild skipped:', (err as Error).message)
        })
        if (event.data?.codex_refold) await events().updateOne({ _id: eid }, { $unset: { 'data.codex_refold': '' } })
      }
    }

    if (changed) {
      // Selecting a different variant re-projects the turn — same surfaces an
      // edit touches (SHARED CONTRACT v1 item 4).
      try {
        await getRedisClient().publish(
          `user:${playerId}:events`,
          JSON.stringify({
            type: 'world_projection_updated',
            instance_id: idString(event.instance_id),
            scopes: ['bonds', 'threads', 'recap', 'places', 'calendar', 'codex', 'presence'],
            source: 'edit',
          }),
        )
      } catch (err) {
        console.warn('selectReplayVariant: world_projection_updated publish failed:', (err as Error).message)
      }
    }

    const updated = await events().findOne({ _id: eid })
    return {
      success: true,
      event: updated ? (await withTurnMedia([publicMediaEvent(updated)]))[0] : updated,
      replay_count: nextVariants.length,
      selected_index: variantIndex,
      memories_deleted: deletedMemories,
    }
  },
}
