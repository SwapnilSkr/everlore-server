import { validateGroupAction } from './group-chat/actions'
import { resolveGroupThread } from './group-chat/threads'
import { groupThreadFilter } from './group-chat/memory'
import { requireIdentity } from './guest-policy'
import { publicGroupData } from './group-chat/public'
import { reserveGuestTurn, releaseGuestTurn } from './guest-policy'
import { mongoColl } from '../config/mongo'
import type { MemoryDoc } from '../models/memory.model'
import type { CharacterProfileDoc } from '../models/character-profile.model'
import type { WorldEventDoc } from '../models/world-event.model'
import type { WorldInstanceDoc } from '../models/world-instance.model'
import type { WorldTemplateDoc } from '../models/world-template.model'
import { getGenerationQueue, QUEUE_RETENTION } from '../queues'
import { instanceService } from './instance.service'
import { parseObjectId } from '../utils/mongo-id'
import { EVENT_WINDOWS, buildEventWindow } from '../utils/event-window'
import type { PlayerWorldAction } from '../utils/world-action'
import { getRedisClient } from '../config/redis'
import { generationLockKey } from '../utils/generation-lock'
import { publicMediaEvent, withTurnMedia } from './media/events'
import { screenPlayerInput, type GuardVerdict } from '../utils/input-guard'
import { screenPlayerInputIn } from '../utils/input-guard-languages'
import { HttpError } from '../utils/http-error'
import { adultAllowed, ADULT_CONSENT_PROJECTION } from '../utils/adult-consent'

/**
 * An idea tap (group-reply-language §9) marks its message payload `from_idea:
 * true` so §3's writing detection can skip it. The marker is additive and
 * optional (old apps omit it), so only that literal counts: anything else is a
 * typed turn and runs the check as today.
 */
export function fromIdeaTap(value: unknown): true | undefined {
  return value === true ? true : undefined
}

/** The job fields an idea tap adds, and nothing at all for a typed turn or a
 *  solo save: those jobs stay byte-identical to before the marker existed. */
export function groupIdeaTapJobFields(group: boolean, value: unknown): { fromIdea?: true } {
  return group && fromIdeaTap(value) ? { fromIdea: true } : {}
}

/** A refused line names its theme in a code too: a pt/es app words the refusal itself. */
function refusedLine(verdict: GuardVerdict): HttpError {
  return new HttpError(400, verdict.message!, verdict.category === 'incest' ? { code: 'line_family' } : { code: 'line_minor' })
}

const users = () => mongoColl.users()
const worldInstances = () => mongoColl.worldInstances()
const worldTemplates = () => mongoColl.worldTemplates()
const events = () => mongoColl.events()
const memories = () => mongoColl.memories()
const characters = () => mongoColl.characters()

export const generationService = {
  async dispatch(params: {
    instanceId: string
    playerId: string
    userMessage: string
    isContinuation?: boolean
    /** 'hours' | 'day' | 'days' | 'season' — turns a continue into a calendar tick. */
    timeAdvance?: string
    /** A structured, player-confirmed action such as travel or a relationship fact. */
    worldAction?: PlayerWorldAction
    billingReservationId?: string | null
    turnId?: string
    priorTurnId?: string
    kind?: unknown
    directWith?: unknown
    /** The message payload said this line is an idea tap, not typed (group only). */
    fromIdea?: unknown
  }) {
    const { instanceId, playerId, userMessage, isContinuation = false, timeAdvance, worldAction, billingReservationId } = params

    // Hard content bound on the player's own words, before any model sees them.
    // Runs first so a blocked turn costs nothing: the WS handler releases the
    // billing reservation on throw, and 400 reaches the client as BAD_REQUEST
    // carrying copy that names the theme (see utils/input-guard.ts).
    const verdict = screenPlayerInput(userMessage)
    if (verdict.blocked) throw refusedLine(verdict)

    const instance = await worldInstances().findOne({ _id: parseObjectId(instanceId), player_id: parseObjectId(playerId) })
    if (!instance) throw new HttpError(404, 'That story could not be found.')
    validateGroupAction(params.kind, !!instance.group_state, params.directWith, userMessage)
    const directWith = await resolveGroupThread(instance, params.directWith)
    const requestedAt = Date.now()
    const session = await instanceService.loadSession(instanceId, playerId)

    // The save's own language gets its own pack, and only that pack. English
    // saves and languages without a pack are clear here; the English screen
    // above is the one that reads them. Group chats dispatch through this same
    // path, so a group message is screened by the group save's language too.
    const languageVerdict = screenPlayerInputIn(session.reply_language, userMessage)
    if (languageVerdict.blocked) throw refusedLine(languageVerdict)

    if (session.kind === 'group') {
      await requireIdentity(playerId)
      if (isContinuation || worldAction) throw new HttpError(400, 'Send a message to keep this chat going.')
    }

    // Per-user NSFW consent is read fresh (not from the cached session) so a
    // user toggling the preference takes effect on their very next turn.
    const player = await users().findOne(
      { _id: parseObjectId(playerId) },
      { projection: ADULT_CONSENT_PROJECTION },
    )
    const userNsfwEnabled = adultAllowed(player)

    // Context assembly (recent turns, summary, retrieval, codex selection +
    // pinning) happens in the WORKER via the context-packet builder, AFTER
    // retrieval — so retrieved memories can shape which codex cards inject.
    // Dispatch stays thin: identity, session, consent, enqueue.
    const queue = getGenerationQueue()
    const guestTurn = await reserveGuestTurn(playerId)
    try {
      const job = await queue.add(
        'generate',
        {
          instanceId,
          playerId,
          userMessage,
          isContinuation,
          timeAdvance,
          worldAction,
          ...(directWith === undefined ? {} : { directWith }),
          ...(params.kind === 'action' ? { kind: 'action' } : {}),
          ...groupIdeaTapJobFields(session.kind === 'group', params.fromIdea),
          requestedAt,
          session,
          userNsfwEnabled,
          guestSession: guestTurn,
          billingReservationId,
          priorTurnId: params.priorTurnId,
        },
        {
          jobId: params.turnId,
          priority: 1,
          // A turn is a visible interaction, not a background task. Retrying a
          // failed generation can replace the scene the player just started
          // reading, so a failed turn is surfaced as a failure and the player
          // decides whether to try again.
          attempts: 1,
          removeOnComplete: QUEUE_RETENTION.generation.removeOnComplete,
          removeOnFail: QUEUE_RETENTION.generation.removeOnFail,
        },
      )

      return job.id
    } catch (error) {
      if (guestTurn) await releaseGuestTurn(playerId)
      throw error
    }
  },


  /** Enqueue a streaming replay (alternative response) for an existing event. */
  async dispatchReplay(params: { instanceId: string; playerId: string; eventId: string; billingReservationId?: string | null; turnId?: string }) {
    const { instanceId, playerId, eventId, billingReservationId } = params
    if (!await events().findOne({ _id: parseObjectId(eventId), instance_id: parseObjectId(instanceId), player_id: parseObjectId(playerId) })) throw new HttpError(404, 'That moment could not be found.')
    const replayInstance = await worldInstances().findOne({ _id: parseObjectId(instanceId), player_id: parseObjectId(playerId) })
    if (replayInstance?.group_state) throw new HttpError(400, 'Replaying messages is not available in group chats yet.')
    const queue = getGenerationQueue()
    const guestTurn = await reserveGuestTurn(playerId)
    try {
      const job = await queue.add(
        'replay',
        { mode: 'replay', instanceId, playerId, eventId, billingReservationId, guestSession: guestTurn },
        {
          jobId: params.turnId,
          priority: 1,
          attempts: 1,
          removeOnComplete: QUEUE_RETENTION.generation.removeOnComplete,
          removeOnFail: QUEUE_RETENTION.generation.removeOnFail,
        },
      )
      return job.id
    } catch (error) {
      if (guestTurn) await releaseGuestTurn(playerId)
      throw error
    }
  },

  async loadInstance(
    instanceId: string,
    playerId: string,
    directWith?: unknown,
  ): Promise<{
    instance: WorldInstanceDoc
    template: WorldTemplateDoc | null
    recentEvents: WorldEventDoc[]
    memories: MemoryDoc[]
    characters: CharacterProfileDoc[]
    operation: { kind: 'generation' | 'rewind' } | null
    eventWindow: {
      limit: number
      total: number
      hasOlder: boolean
    }
  }> {
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)

    const instance = await worldInstances().findOne({
      _id: iid,
      player_id: pid,
    })
    if (!instance) throw new Error('Instance not found')

    const template = await worldTemplates().findOne({
      _id: instance.template_id,
    })

    const thread = await resolveGroupThread(instance, directWith)
    const threadFilter = instance.group_state ? groupThreadFilter(thread) : {}
    const recentEvents = await events()
      .find({ instance_id: iid, ...threadFilter })
      .sort({ sequence: -1 })
      .limit(EVENT_WINDOWS.loadInstanceRecentEvents)
      .toArray()
    recentEvents.reverse()

    const mems = await memories()
      .find({ instance_id: iid, is_archived: false,
        ...(instance.group_state ? { $or: [{ private_to: { $exists: false } }, ...(thread ? [{ private_to: thread }] : [])] } : {}),
      })
      .sort({ importance: -1 })
      .limit(20)
      .toArray()

    const codex = await characters()
      .find({ instance_id: iid })
      .sort({ is_protagonist: -1, mention_count: -1, updated_at: -1 })
      .limit(30)
      .toArray()

    const totalEvents = instance.group_state ? await events().countDocuments({ instance_id: iid, ...threadFilter }) :
      typeof instance.meta?.total_events === 'number'
        ? instance.meta.total_events
        : await events().countDocuments({ instance_id: iid })

    const activeLock = await getRedisClient()
      .get(generationLockKey(playerId, instanceId))
      .catch(() => null)

    const filtered = recentEvents.map(publicMediaEvent)
    const result = {
      instance,
      template,
      recentEvents: await withTurnMedia(filtered),
      memories: mems,
      characters: codex,
      operation: activeLock
        ? { kind: activeLock.startsWith('rewind:') ? 'rewind' as const : 'generation' as const }
        : null,
      eventWindow: buildEventWindow(totalEvents, recentEvents.length),
    }
    return template?.kind === 'group' ? publicGroupData(result) : result
  },
}
