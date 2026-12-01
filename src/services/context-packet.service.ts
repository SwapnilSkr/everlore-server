import { env } from '../config/env'
import { mongoColl } from '../config/mongo'
import type { CharacterProfileDoc } from '../models/character-profile.model'
import type { WorldEventDoc } from '../models/world-event.model'
import { queryRag, querySummaries, type VectorPrefetch } from '../providers/rag.provider'
import * as ragPrefetch from '../providers/rag.provider'
import { rankCodexForInjection } from './character-codex.service'
import { entityGraphService } from './entity-graph.service'
import { kinshipGraphService } from './kinship-graph.service'
import { timeService } from './time.service'
import { idString, parseObjectId } from '../utils/mongo-id'
import { EVENT_WINDOWS } from '../utils/event-window'
import type { TimeAnchorDoc } from '../models/time.model'
import type { LocationAnchorDoc } from '../models/location.model'
import { type WorldFactSource, confidenceTier } from '../utils/world-authority'
import { loadCurrentSceneState } from './scene-state.service'
import { witnessOf, keywordQueryTextFor } from '../utils/witness'
import { NAME_BOUNDARY, NAME_LOWER, NAME_START, NAME_UPPER } from '../utils/name-match'
import { offeredChipEnglish } from '../../worker/lib/player-turn'
import type { SceneStateDoc } from '../models/scene-state.model'
import type { PrepStages } from '../models/generation-log.model'

/** Injected codex size (recency-ranked top-K before pinning). */
const CODEX_INJECT_LIMIT = 16
/** Candidate pool the ranking selects from. */
const CODEX_POOL_LIMIT = 40
/** Cards pinned because RETRIEVED MEMORIES are about them (indirect mentions). */
const MEMORY_PIN_LIMIT = 3
/** Position-brief recency tier (§6): a character last seen within this many
 *  sequences is asserted as canon ("was last seen in X"); a staler position is
 *  hedged to a hint so the narrator won't teleport them back to a place they
 *  likely left long ago. The recency analog of the kinship brief's confidence tier. */
const FRESH_POSITION_WINDOW = 30
/** Capitalized name runs the turn's input names, to wake dormant stubs by.
 *  @internal for the audit */
export const NAME_CUE_PATTERN = new RegExp(`${NAME_START}[${NAME_UPPER}][${NAME_LOWER}'’-]+${NAME_BOUNDARY}`, 'g')

/**
 * Everything one turn's prompt is assembled from, gathered in ONE place and in
 * the RIGHT order: retrieval runs first, so the codex can include characters
 * the retrieved memories are about — not just characters the ranking or the
 * player's literal words selected. Each section is bounded here (counts) and
 * again in the prompt builder (tokens).
 */
export interface ContextPacket {
  /** Last raw turns, oldest first (continuity window). */
  recentEvents: WorldEventDoc[]
  /** Latest non-stale scene summary ending before the recent window. */
  sceneSummary: string | null
  /** Semantically-relevant DISTANT chapter/scene summaries (long-horizon recall
   *  the recent window + injected scene summary don't already cover). */
  relevantSummaries: string[]
  /** Ranked + pinned cards: [input mentions, memory-driven pins, ranked top-K]. */
  characterCodex: CharacterProfileDoc[]
  /** Explicitly deceased NPCs remain canon but must not be cast as alive. */
  deceasedCharacterNames: string[]
  /** Every NPC this save knows, living and dead, with the surfaces they answer
   *  to. Names only, and deliberately NOT the narrator's budget-ranked pool:
   *  that pool is empty on a world's opening turns, which meant nobody could
   *  die then, and it excludes the dead, which meant nobody could ever come
   *  back. */
  lifecycleRoster: Array<{ canonical_name: string; aliases: string[]; role?: string }>
  /** Entity ids the player named this turn (drives neighborhood retrieval). */
  mentionedEntityIds: string[]
  loreTexts: string[]
  memoryTexts: string[]
  openThreads: string[]
  /** Entity ids linked to retrieved memories (provenance of the memory pins). */
  retrievedEntityIds: string[]
  /** Ms this turn waited for the query embedding — shared flight and cache hits
   *  included, 0 when the deadline dropped the vector half. */
  embedMs: number
  /** Ms the whole RAG phase took, embedding included. */
  ragMs: number
  /** CANON BRIEF (relationships) — compact, always-on kinship facts for the turn's
   *  active cast, incl. lifecycle state ("father (deceased)"). Surfaces the kinship
   *  graph to the NARRATOR, not just the choice guard. */
  relationshipFacts: string[]
  /** CANON BRIEF (positions) — where active-cast characters were last seen when they
   *  are NOT in the current place ("Mara was last seen in the Ash Tavern"), so a
   *  "go find X" / "where is X" turn resolves against canon. */
  positionFacts: string[]
  /** SCENE STATE — who is physically in the room and what physical configuration
   *  holds, as of the end of the previous turn. This is the ONE thing the
   *  narrator was never told, which is why characters entered rooms they were
   *  already standing in and let go of collars they were no longer holding. */
  sceneState: SceneStateDoc | null
  /** CANON BRIEF (companions) — who is travelling WITH the player right now, surfaced
   *  so the narrator keeps them present by default (they don't show in positionFacts). */
  companionFacts: string[]
  /** Sequence of the latest existing event (0 on a fresh world). */
  currentSequence: number
  currentTimeAnchor: TimeAnchorDoc | null
  timeContext: string | null
  currentLocation: LocationAnchorDoc | null
  locationContext: string | null
  /** Speculative search reuse, absent unless this was a successor chat turn. */
  prefetchOutcome?: string
  /** Wall-clock ms of each prep step that ran while this packet was built. The
   *  worker adds its own (live check, fence, post-packet) before logging. */
  prepStages: PrepStages
}

/** The session fields the packet builder reads (subset of the cached session). */
interface PacketSession {
  template_id: string
  is_sentient?: boolean
  protagonist?: { name?: string; persona?: string; appearance?: string } | null
  max_lore_results?: number
  max_context_memories?: number
  current_time_anchor?: TimeAnchorDoc | null
  current_location?: LocationAnchorDoc | null
  /** Companions explicitly travelling with the player (cache stores entity_id as a
   *  string). Surfaced to the narrator as present-by-default. */
  travelling_with?: Array<{ entity_id?: string; name: string; source?: WorldFactSource; confidence?: number }> | null
  /** The world's authored cast. These people have no `characters` row until the
   *  codex mints one, so they must be named from here or a death on the opening
   *  turns has no victim it is allowed to name. */
  seed_cast_snapshot?: Array<{ name?: string; aliases?: string[] }> | null
}

function normalizeLocationAnchor(raw: any): LocationAnchorDoc | null {
  // A PROVISIONAL anchor has no `entity_id` — that is the whole point of the
  // nullable field, and requiring one here silently threw the cursor away.
  //
  // The effect was total on any world created after the promotion gate landed.
  // Nothing had been minted yet, so every anchor was provisional, so the packet
  // reported NO CURRENT LOCATION on every turn — and `cursorName` is what the
  // whole location stack arbitrates against. Drift repair cannot fire without a
  // cursor to contradict, `locationNamesCompatible(x, cursorName)` cannot refuse
  // a move to where you already are, and the "a new name on a still turn is a
  // re-description" rule is bypassed entirely, because with no cursor every turn
  // takes the FIRST-ANCHOR path. Live, that let a turn where the HARBOURMASTER
  // walked back to the Counting House move the player there while he stood on
  // the pier. The narrator also lost its `Current place:` line, which is the
  // upstream half of the retcon loop this branch fixed downstream.
  if (!raw?.name) return null
  try {
    return {
      entity_id: raw.entity_id
        ? typeof raw.entity_id === 'string'
          ? parseObjectId(raw.entity_id)
          : raw.entity_id
        : null,
      name: raw.name,
      name_normalized: raw.name_normalized || entityGraphService.normalizeEntityName(raw.name),
    }
  } catch {
    return null
  }
}

/**
 * The text retrieval searches for, derived in ONE place.
 *
 * The worker starts the query embedding from this before it reads anything (see
 * generation.processor), and the packet asks RAG with it. Two derivations would
 * mean two different embeddings for one turn, which is the cost this exists to
 * avoid.
 *
 * A continuation has no player text — its query is the previous narration, which
 * only the packet has in hand — so those turns keep starting the embed here.
 */
export function ragQueryTextFor(params: {
  isContinuation: boolean
  userMessage: string
  lastNarration?: string | null
}): string {
  if (!params.isContinuation) return params.userMessage
  return String(params.lastNarration || '') || 'Continue the current scene.'
}

/**
 * The narration a continue searches with: the last turn's prose as the engine
 * decided it — the hidden English copy on a non-English save, else native.
 * This is a recall decision, not display (§4, §9a).
 */
export function continueNarration(events: unknown[]): string | undefined {
  return witnessOf(events[events.length - 1]).ai_response
}

/**
 * Build the context packet for one generated turn. Runs in the WORKER (not at
 * dispatch) so retrieval results can shape codex selection — the
 * codex-after-RAG ordering the memory architecture calls for.
 */
export async function buildContextPacket(params: {
  instanceId: string
  playerId: string
  session: PacketSession
  userMessage: string
  isContinuation: boolean
  vectorPrefetch?: VectorPrefetch
  /** Optional sidecar hook. Called as soon as the active cast is assembled;
   * never awaited by packet construction or the narration TTFT path. */
  onActiveCastReady?: (args: {
    characterCodex: CharacterProfileDoc[]
    currentSequence: number
    presentNames: string[]
    recentTurns: Array<{ sequence: number; playerInput: string; narration: string }>
  }) => void
}): Promise<ContextPacket> {
  const { instanceId, playerId, session, userMessage, isContinuation } = params
  const iid = parseObjectId(instanceId)
  // Each step below records from its own start to its settle, so a slow turn
  // says which read owned the wait. No step adds an await of its own.
  const prepStages: PrepStages = {}
  let prefetchOutcome: string | undefined
  const packetStartedAt = Date.now()

  const recentEvents = await mongoColl
    .events()
    .find({ instance_id: iid })
    .sort({ sequence: -1 })
    .limit(EVENT_WINDOWS.promptRecentEvents)
    .toArray() as WorldEventDoc[]
  recentEvents.reverse()
  const currentSequence = recentEvents[recentEvents.length - 1]?.sequence || 0
  prepStages.recent_events = Date.now() - packetStartedAt

  // Scene state is read from the event ledger, so it is rewind-safe for free.
  // Started here and awaited at the return so it never adds serial latency.
  const sceneStatePromise = loadCurrentSceneState(iid).catch(() => null)

  // These reads are independent of entity resolution and RAG. Start them now
  // and await each only at its first real consumer below; keeping them off the
  // serial first-token path noticeably reduces cold-turn latency.
  const summaryDocPromise = mongoColl.sceneSummaries().findOne(
      {
        instance_id: iid,
        'event_range.end_sequence': { $lt: recentEvents[0]?.sequence || 0 },
        // Stale = a source event inside the range was edited; the rebuild job
        // will restore it. Until then the prompt skips the contradicted recap.
        status: { $ne: 'stale' },
      },
      { sort: { 'event_range.end_sequence': -1 } },
    )
  const currentTimeAnchor =
    session.current_time_anchor ||
    recentEvents[recentEvents.length - 1]?.time_anchor ||
    null
  const timeContextPromise = timeService.timelineContext(instanceId, currentTimeAnchor)
  const currentLocation =
    normalizeLocationAnchor(session.current_location) ||
    normalizeLocationAnchor(recentEvents[recentEvents.length - 1]?.location_anchor) ||
    null
  // Prose-facing line only — no entity id, which the narration model could
  // echo into the story. Code consumers read packet.currentLocation instead.
  // Enriched with the containment ANCESTRY (owner-scoped identity, so "Marcus's
  // penthouse, within Downtown" can't be confused with another penthouse) and the
  // place's canon facts + current condition.
  // A PROVISIONAL anchor has no entity_id: the place is not on the map yet, so
  // there is no ancestry or canon to enrich it with. The name still reaches the
  // narrator.
  const locationContextPromise: Promise<string | null> = !currentLocation
    ? Promise.resolve(null)
    : !currentLocation.entity_id
      ? Promise.resolve(`Current place: ${currentLocation.name}.`)
      : Promise.all([
        entityGraphService
          .placeAncestry(instanceId, idString(currentLocation.entity_id))
          .catch(() => [] as string[]),
        mongoColl
          .entities()
          .findOne(
            { _id: currentLocation.entity_id, instance_id: iid, type: 'location' },
            { projection: { location_state: 1, location_facts: 1 } },
          )
          .catch(() => null) as Promise<{ location_state?: Array<{ text: string }>; location_facts?: Array<{ text: string }> } | null>,
      ]).then(([ancestry, placeEntity]) => {
        let context = `Current place: ${currentLocation.name}.`
        if (ancestry.length) context += ` (within ${ancestry.join(', ')})`
        const facts = (placeEntity?.location_facts || []).slice(-3).map((f) => f.text)
        const state = (placeEntity?.location_state || []).slice(-3).map((f) => f.text)
        if (facts.length) context += `\nAbout this place: ${facts.join(' ')}`
        if (state.length) context += `\nCurrent condition: ${state.join(' ')}`
        return context
      })

  const codexPoolPromise = mongoColl
    .characters()
    .find({ instance_id: iid, life_state: { $ne: 'deceased' } })
    .sort({ is_protagonist: -1, mention_count: -1, updated_at: -1 })
    .limit(CODEX_POOL_LIMIT)
    .toArray() as Promise<CharacterProfileDoc[]>
  // Start independently so the lifecycle guard has no serial retrieval cost.
  // EVERY card in the save, names only — not the ranked pool the narrator gets.
  //
  // The lifecycle pass was fed `characterCodex`, which is budget-ranked for the
  // prompt and is EMPTY on a world's first turns because nothing has been
  // mentioned or retrieved yet. So for the opening stretch of every story the
  // pass logged `no_candidates` and nobody could die at all — the seed cast was
  // sitting in the database the whole time. Matching a name costs nothing;
  // there is no reason for it to share the narrator's context budget.
  const lifecycleRosterPromise = mongoColl
    .characters()
    .find(
      { instance_id: iid, is_protagonist: { $ne: true } },
      { projection: { canonical_name: 1, aliases: 1, role: 1, life_state: 1 } },
    )
    .limit(80)
    .toArray()

  // ── 1. Direct mentions: entities + dormant codex cards named in the input ──
  // (On a continue turn the player says nothing — nothing to resolve.)
  let mentionedEntityIds: string[] = []
  let mentionPinnedCards: CharacterProfileDoc[] = []
  if (!isContinuation && userMessage) {
    const mentionsStartedAt = Date.now()
    try {
      const resolved = await entityGraphService.findMentionedCharacterCards(
        instanceId,
        userMessage,
        [], // codex not selected yet; dedup happens at assembly below
      )
      mentionedEntityIds = resolved.mentionedEntityIds
      mentionPinnedCards = resolved.cards
    } catch (err) {
      console.warn('Context packet: mention resolution skipped:', (err as Error).message)
    }
    prepStages.mentions = Date.now() - mentionsStartedAt

    // Wake long-dormant uncarded characters that THIS turn's cues make relevant —
    // named in the input, tied by a kin/relationship edge to someone present, or
    // tied to the current place — so a character last seen thousands of turns ago
    // resurfaces exactly when it matters (not injected wholesale). Woken stub ids
    // join the RAG entity neighbourhood below so their memories are retrievable.
    const stubWakeStartedAt = Date.now()
    try {
      const nameCues = (userMessage.match(NAME_CUE_PATTERN) || []).slice(0, 16)
      const woken = await entityGraphService.wakeStubsByCues({
        instanceId,
        names: nameCues,
        presentEntityIds: mentionedEntityIds,
        locationEntityId: currentLocation?.entity_id ? idString(currentLocation.entity_id) : null,
      })
      if (woken.entityIds.length) {
        mentionedEntityIds = [...new Set([...mentionedEntityIds, ...woken.entityIds])]
      }
    } catch (err) {
      console.warn('Context packet: stub wake skipped:', (err as Error).message)
    }
    prepStages.stub_wake = Date.now() - stubWakeStartedAt
  }

  // ── 2. Retrieval (vector + keyword + entity neighborhood + open threads) ──
  // A continue has no player text: its query is the previous narration, read
  // through `witnessOf` (see `continueNarration`).
  const ragQueryText = ragQueryTextFor({
    isContinuation,
    userMessage,
    lastNarration: continueNarration(recentEvents),
  })
  const keywordText = keywordQueryTextFor(
    ragQueryText,
    isContinuation ? null : offeredChipEnglish(userMessage, recentEvents[recentEvents.length - 1]),
  )
  let loreTexts: string[] = []
  let memoryTexts: string[] = []
  let openThreads: string[] = []
  let retrievedEntityIds: string[] = []

  const prefetched = env.OVERLAP_PREFETCH === 'on' && params.vectorPrefetch?.startedAt !== undefined
    ? await ragPrefetch.reusableVectorPrefetch(params.vectorPrefetch, {
        queryText: ragQueryText,
        maxLoreResults: session.max_lore_results || 10,
        maxMemoryResults: session.max_context_memories || 25,
        templateId: String(session.template_id), instanceId,
        timelineId: currentTimeAnchor?.timeline_id || 'main',
      })
    : undefined
  if (prefetched) {
    prefetchOutcome = prefetched.outcome
    const prefetch = params.vectorPrefetch!
    // For unfinished searches this is elapsed time at selection, never a wait.
    prepStages.vector_prefetch = prefetch.durationMs ?? Date.now() - prefetch.startedAt!
  }

  // Long-horizon recall runs CONCURRENTLY with the main RAG query so it adds no
  // extra serial latency to TTFT. Skipped on a continue (no query to match).
  const summariesStartedAt = Date.now()
  const summariesPromise: Promise<Awaited<ReturnType<typeof querySummaries>>> =
    !isContinuation && ragQueryText.trim()
      ? querySummaries(instanceId, ragQueryText, 3, prefetched?.responses.summary)
          .catch((err) => {
            console.warn('Context packet: summary retrieval skipped:', (err as Error).message)
            return []
          })
          .then((hits) => {
            prepStages.summaries = Date.now() - summariesStartedAt
            return hits
          })
      : Promise.resolve([])

  const ragStartedAt = Date.now()
  let ragEmbedMs = 0
  try {
    const rag = await queryRag(
      String(session.template_id),
      instanceId,
      ragQueryText,
      session.max_lore_results || 10,
      session.max_context_memories || 25,
      mentionedEntityIds,
      currentTimeAnchor?.timeline_id || 'main',
      currentLocation?.entity_id ? idString(currentLocation.entity_id) : null,
      prefetched?.responses,
      undefined,
      keywordText,
    )
    loreTexts = rag.loreTexts
    memoryTexts = rag.memoryTexts
    openThreads = rag.openThreads
    retrievedEntityIds = rag.retrievedEntityIds
    ragEmbedMs = rag.embedMs
    // The embedding wait is usually near zero here: the worker started it before
    // the recent-events read, so queryRag inherits a flight already in the air.
    Object.assign(prepStages, rag.stageMs)
  } catch (err) {
    console.warn(
      'RAG query failed, proceeding without retrieved memories:',
      (err as Error).message,
    )
  }
  // The whole retrieval phase as the turn waited for it. The two searches above
  // share one embedding request, so this is not two embed waits stacked.
  const ragMs = Date.now() - ragStartedAt

  // ── 2b. Long-horizon recall: exclude anything the recent raw window or the
  //    injected scene summary already covers so we don't double-narrate.
  const summaryDoc = await summaryDocPromise
  const earliestRecent = recentEvents[0]?.sequence ?? currentSequence
  const injectedEnd = summaryDoc?.event_range?.end_sequence ?? -1
  const relevantSummaries = (await summariesPromise)
    .filter((h) => h.endSequence < earliestRecent && h.endSequence !== injectedEnd)
    .map((h) => h.text)

  // ── 3. Codex selection (AFTER retrieval, so memories can shape it) ──
  // Pool read through the memory-driven pins: the pool itself was started above
  // and has had the whole retrieval phase to settle.
  const codexStartedAt = Date.now()
  const codexPool = await codexPoolPromise
  const ranked = rankCodexForInjection(codexPool, currentSequence, CODEX_INJECT_LIMIT)

  // Memory-driven pins: characters the RETRIEVED memories are about but whom
  // neither the ranking nor the player's literal words selected. Closes the
  // indirect-reference gap ("the woman from the ash bridge" retrieves Mira's
  // memories — now her card rides along too).
  const alreadyIncluded = new Set(
    [...ranked, ...mentionPinnedCards].map((c) => (c._id ? idString(c._id) : '')),
  )
  let memoryPinnedCards: CharacterProfileDoc[] = []
  const indirectEntityIds = retrievedEntityIds.filter((id) => !mentionedEntityIds.includes(id))
  if (indirectEntityIds.length > 0) {
    try {
      memoryPinnedCards = await entityGraphService.characterCardsForEntities(
        instanceId,
        indirectEntityIds,
        [...alreadyIncluded],
        MEMORY_PIN_LIMIT,
      )
    } catch (err) {
      console.warn('Context packet: memory-driven pinning skipped:', (err as Error).message)
    }
  }
  prepStages.codex = Date.now() - codexStartedAt

  // Assembly order = prompt priority: direct mentions first (the player is
  // asking about them NOW), then memory pins, then the ranked set. The codex
  // token budget trims from the tail, so pins are protected.
  const seen = new Set<string>()
  const characterCodex: CharacterProfileDoc[] = []
  for (const card of [...mentionPinnedCards, ...memoryPinnedCards, ...ranked]) {
    if (card.life_state === 'deceased') continue
    const key = card._id ? idString(card._id) : card.canonical_name
    if (seen.has(key)) continue
    seen.add(key)
    characterCodex.push(card)
  }

  // Sentient worlds always speak AS the protagonist: if the emergent codex
  // hasn't carded them yet (fresh world), synthesize their card from the
  // template-seeded session identity.
  const protagonistName = session.protagonist?.name
  if (
    session.is_sentient &&
    protagonistName &&
    !characterCodex.some((c) => c.is_protagonist || c.canonical_name === protagonistName)
  ) {
    characterCodex.unshift({
      canonical_name: protagonistName,
      persona: session.protagonist?.persona,
      appearance: session.protagonist?.appearance,
      immutable_facts: [],
      mutable_state: [],
      mention_count: 0,
      last_seen_sequence: currentSequence,
      is_protagonist: true,
    } as unknown as CharacterProfileDoc)
  }

  // Let optional semantic sidecars begin while the independent canon briefs
  // still run. The hook is deliberately fire-and-forget: a sidecar can enrich
  // this turn only if it wins the race naturally, never by delaying narration.
  try {
    const lastScenePresence = recentEvents[recentEvents.length - 1]?.data?.present_characters
    params.onActiveCastReady?.({
      characterCodex,
      currentSequence,
      presentNames: Array.isArray(lastScenePresence)
        ? lastScenePresence.filter((name: unknown): name is string => typeof name === 'string')
        : [],
      // This is already loaded for the narrator. Bounded excerpts give the
      // sidecar the pragmatics needed for irony without another database read.
      recentTurns: recentEvents.slice(-2).map((event) => ({
        sequence: event.sequence,
        playerInput: String(event.data?.player_input || ''),
        narration: String(event.data?.ai_response || ''),
      })),
    })
  } catch {
    // Optional observers cannot affect context assembly.
  }

  // ── 4. Canon brief (relationships): kinship facts for the active cast, surfaced
  //    to the narrator. ACTIVE = protagonist + injected codex + mentioned + memory-
  //    linked entities. One indexed graph read; skipped via KINSHIP_GRAPH_READS=off.
  //    CONSUMPTION-TIERED: kinshipBrief now grades each edge by confidence
  //    (world-authority.confidenceTier) — high → asserted as canon, medium → soft
  //    "possibly/unconfirmed" hint, low → dropped. This is the blast-radius control:
  //    a wrong low-confidence tie degrades to a hint instead of a hard line.
  //    The position brief (§6) applies the same tier vocabulary via a RECENCY signal;
  //    the companion brief (§5) via the membership confidence now carried on
  //    travelling_with (tagged in generation.processor by the authority of the join
  //    text — player narration outranks narrator prose).
  const relationshipFactsPromise: Promise<string[]> = process.env.KINSHIP_GRAPH_READS === 'off'
    ? Promise.resolve([])
    : (() => {
    const selfEntityId =
      (characterCodex.find((c) => c.is_protagonist)?.entity_id &&
        idString(characterCodex.find((c) => c.is_protagonist)!.entity_id!)) ||
      null
    const activeEntityIds = [
      ...(selfEntityId ? [selfEntityId] : []),
      ...characterCodex.map((c) => (c.entity_id ? idString(c.entity_id) : '')).filter(Boolean),
      ...mentionedEntityIds,
      ...retrievedEntityIds,
    ]
    return kinshipGraphService
      .kinshipBrief(instanceId, activeEntityIds, selfEntityId)
      .catch((err) => {
        console.warn('Context packet: kinship brief skipped:', (err as Error).message)
        return []
      })
    })()

  // ── 5. Canon brief (companions): who is travelling WITH the player (from the prior
  //    turn's persisted party). Surfaced as present-by-default, and excluded from the
  //    "elsewhere" position lines below so they're never reported as off-screen.
  const party = (session.travelling_with || []).filter((m) => m && m.name)
  // partyNameKeys still covers the WHOLE party (any tier) so §6 never double-reports
  // a companion as "elsewhere". CONSUMPTION-TIERED by membership confidence: a strong
  // (player/narrator) join is asserted as present; a low-confidence one — once a weak
  // detection path exists — is hedged; hidden-tier members drop out. Legacy rows carry
  // no confidence → confidenceTier defaults them to canon, so today's behavior is
  // unchanged until party-signal starts emitting weaker tiers.
  const partyNameKeys = new Set(party.map((m) => m.name.trim().toLowerCase()))
  const canonParty = party.filter((m) => confidenceTier(m.confidence) === 'canon')
  const hintParty = party.filter((m) => confidenceTier(m.confidence) === 'hint')
  const companionFacts: string[] = []
  if (canonParty.length > 0) {
    companionFacts.push(
      `Travelling with you right now: ${canonParty.map((m) => m.name).join(', ')}. Keep them present in the scene by default — do not drop or forget them across a move or a time skip unless the story shows them parting.`,
    )
  }
  if (hintParty.length > 0) {
    companionFacts.push(
      `Possibly still travelling with you (unconfirmed): ${hintParty.map((m) => m.name).join(', ')}.`,
    )
  }

  // ── 6. Canon brief (positions): where active-cast characters were last seen, for
  //    those who aren't in the current place — powers "go find X" / "where is X".
  const codexEntityIds = characterCodex
    .map((c) => (c.entity_id ? idString(c.entity_id) : ''))
    .filter(Boolean)
  const positionFactsPromise: Promise<string[]> = codexEntityIds.length === 0
    ? Promise.resolve([])
    : entityGraphService
      .characterPositions({
        instanceId,
        entityIds: codexEntityIds,
        currentLocationId: currentLocation?.entity_id ? idString(currentLocation.entity_id) : null,
      })
      // A companion travelling WITH the player is never "elsewhere".
      .then((rows) =>
        rows
          .filter((r) => !partyNameKeys.has(r.name.trim().toLowerCase()))
          .map((r) => {
            // Recency tiering (the §6 analog of §4's confidence tiering): a fresh
            // position is canon; a stale one degrades to a hedged hint.
            const age = currentSequence - (r.sequence || 0)
            return age <= FRESH_POSITION_WINDOW
              ? `${r.name} was last seen in ${r.place}.`
              : `${r.name} was last seen in ${r.place}, though that was a while ago — they may have moved since.`
          }),
      )
      .catch((err) => {
        console.warn('Context packet: character positions skipped:', (err as Error).message)
        return []
      })

  // The tail: the four canon/time/location briefs, then the two reads that were
  // started at the top of the packet. Same awaits as before, now timed together.
  const packetTailStartedAt = Date.now()
  const [relationshipFacts, positionFacts, timeContext, locationContext] =
    await Promise.all([
      relationshipFactsPromise,
      positionFactsPromise,
      timeContextPromise,
      locationContextPromise,
    ])
  const sceneState = await sceneStatePromise
  const lifecycleCards = await lifecycleRosterPromise
  prepStages.packet_tail = Date.now() - packetTailStartedAt

  return {
    recentEvents,
    sceneState,
    sceneSummary: summaryDoc?.summary_text || null,
    relevantSummaries,
    characterCodex,
    deceasedCharacterNames: lifecycleCards
      .filter((card) => (card as any).life_state === 'deceased')
      .map((card) => card.canonical_name)
      .filter(Boolean),
    // Everyone this save knows about, living and dead. The dead are kept OUT of
    // the codex pool so the narrator cannot cast them as alive — but that also
    // hid them from the one pass that could bring them back, which would have
    // made every revival impossible. A story that cannot un-kill anyone is
    // exactly the one-way door this work exists to remove.
    lifecycleRoster: ((cards: any[]) => {
      const roster = cards.map((card) => ({
        canonical_name: card.canonical_name,
        aliases: ((card as any).aliases || []) as string[],
      }))
      // …plus the AUTHORED SEED CAST, which has no card until the codex mints
      // one the first time someone acts in prose. Without this, a death on the
      // opening turns could not even name its victim: the roster was empty and
      // the pass abstained with `no_candidates`.
      const seen = new Set(roster.map((r) => entityGraphService.normalizeEntityName(r.canonical_name)))
      for (const seed of (session.seed_cast_snapshot || []) as any[]) {
        const name = String(seed?.name || '').trim()
        const key = name ? entityGraphService.normalizeEntityName(name) : ''
        if (!key || seen.has(key)) continue
        seen.add(key)
        roster.push({ canonical_name: name, aliases: (seed?.aliases || []) as string[] })
      }
      return roster
    })(lifecycleCards),
    mentionedEntityIds,
    loreTexts,
    memoryTexts,
    openThreads,
    retrievedEntityIds,
    embedMs: ragEmbedMs,
    ragMs,
    relationshipFacts,
    positionFacts,
    companionFacts,
    currentSequence,
    currentTimeAnchor,
    timeContext,
    currentLocation,
    locationContext,
    prepStages,
    ...(prefetchOutcome === undefined ? {} : { prefetchOutcome }),
  }
}
