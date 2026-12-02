import { publicGroupPayload } from './group-chat/public'
import { groupFrameLanguageFields, localizeGroupPayload } from './group-chat/authored-language'
import { recordLastActive } from './last-active.service'
import { getRedisClient, getRedisSubscriber } from '../config/redis'
import { generationService } from './generation.service'
import { parsePlayerWorldAction } from '../utils/world-action'
import { effectiveGroupReplyLanguage, effectiveReplyLanguage, liveFrameLanguage } from '../utils/reply-language'
import { localizeWorldTemplates } from './world-language.service'
import { placeNameGlossary } from './archive-language.service'
import { verifyWsToken, type AuthUser } from '../middleware/auth'
import { rateLimit } from '../middleware/rate-limit'
import { log } from '../utils/logger'
import { toClientError } from '../utils/ws-error'
import { acquireGenerationTurn, pastReplayTail, releaseGenerationLock, generationLockKey } from '../utils/generation-lock'
import { billingService } from './billing.service'
import { authService } from './auth.service'
import { canReadTemplateAuthoring, publicTemplate } from '../utils/template-public-projection'
import { clearPlayerOnline, clearWatching, markPlayerOnline, markSaveStoryRepliesRead, markWatching } from './notifications.service'
import { instanceService } from './instance.service'
import { mongoColl } from '../config/mongo'
import { parseObjectId } from '../utils/mongo-id'
import { NSFW_MODE } from '../utils/chat-modes'
import { adultAllowed, ADULT_CONSENT_PROJECTION } from '../utils/adult-consent'

/** Underlying Bun socket — stable identity; Elysia passes a new `ElysiaWS` wrapper per event. */
type RawWs = { send: (data: string) => void }

// The app links at most 40 tagged names; a few spare cover the ones it drops as
// character names.
const ENTITY_NAME_CAP = 60
const activeConnections = new Map<string, Set<RawWs>>()
/** Which save each socket is looking at, so a close can tell whether another
 *  socket of the same player still watches it. */
const watchedBySocket = new Map<string, Map<RawWs, string>>()

/** Closes all WebSocket connections for a user (e.g. after account deletion). */
export function disconnectUserSockets(userId: string): void {
  const connections = activeConnections.get(userId)
  if (!connections) return

  for (const socket of connections) {
    try {
      socket.send(JSON.stringify({ type: 'account_deleted' }))
    } catch {
      // Socket may already be closed.
    }
  }

  activeConnections.delete(userId)
  watchedBySocket.delete(userId)
  void clearPlayerOnline(userId)
  getRedisSubscriber()
    .unsubscribe(`user:${userId}:events`)
    .catch(() => {})
}

export function setupRedisPubSub() {
  const subscriber = getRedisSubscriber()

  subscriber.on('message', (channel: string, message: string) => {
    const match = channel.match(/^user:(.+):events$/)
    if (!match) return

    const userId = match[1]
    const connections = activeConnections.get(userId)
    if (!connections) {
      // A frame was published but nobody is subscribed/tracked for this user —
      // this is exactly the "stream goes nowhere" symptom worth surfacing.
      const t = (() => { try { return JSON.parse(message).type } catch { return '?' } })()
      log.warn('ws.relay.no_connection', { userId, type: t })
      return
    }

    const parsed = JSON.parse(message)
    if (parsed?.type === 'replay_delta' || parsed?.type === 'replay_complete') {
      log.info('ws.relay', { userId, type: parsed.type, sockets: connections.size })
    }
    for (const ws of connections) {
      try {
        ws.send(JSON.stringify(parsed))
      } catch {
        // Connection likely closed
      }
    }
  })
}

type PlayWs = {
  send: (data: string) => void
  close: () => void
  /** Bun upgrade payload; shared across all ElysiaWS wrapper instances for this connection. */
  data: WsUpgradeData
}

type WsUpgradeData = {
  query?: { token?: string }
  jwt: { verify: (t: string) => Promise<unknown> }
  _user?: AuthUser
  /** The save this socket last loaded or acted in; the bell reads it as "watching". */
  instanceId?: string
  /** A backgrounded app is not watching: false until a true or a new load. */
  foreground?: boolean
}

function getWsData(ws: { data: WsUpgradeData }): WsUpgradeData {
  return ws.data
}

function getRawSocket(ws: PlayWs): RawWs {
  return (ws as unknown as { raw: RawWs }).raw
}

/**
 * The socket is on this save: remember it on the socket (so a close can tell
 * whether the player still watches it elsewhere) and in Redis (so the worker,
 * which never sees this process's sockets, knows the reply is being watched and
 * leaves the bell alone).
 */
async function watchSave(ws: PlayWs, userId: string, instanceId: string): Promise<void> {
  const data = getWsData(ws)
  const raw = getRawSocket(ws)
  const previous = data.instanceId
  data.instanceId = instanceId
  // The app went to the background: it still knows which save it is on, but it
  // is not looking at it, so nothing is claimed or renewed until it comes back.
  if (data.foreground === false) return
  let sockets = watchedBySocket.get(userId)
  if (!sockets) { sockets = new Map(); watchedBySocket.set(userId, sockets) }
  sockets.set(raw, instanceId)
  // Leaving a save for another stops watching the first, unless another socket
  // of this player is still there.
  if (previous && previous !== instanceId && ![...sockets.values()].includes(previous)) {
    await clearWatching(userId, previous)
  }
  await markWatching(userId, instanceId)
}

/**
 * The app's lifecycle frame: `foreground: false` means this socket is no longer
 * looking at the save it has open, so a reply that lands while the phone is in
 * the background becomes a bell row. `true` takes the save back. Presence
 * (`online:<player>`) is deliberately untouched — the socket is still open.
 */
async function setSocketForeground(ws: PlayWs, userId: string, foreground: boolean): Promise<void> {
  const data = getWsData(ws)
  const raw = getRawSocket(ws)
  data.foreground = foreground
  if (foreground) {
    if (!data.instanceId) return
    let sockets = watchedBySocket.get(userId)
    if (!sockets) { sockets = new Map(); watchedBySocket.set(userId, sockets) }
    sockets.set(raw, data.instanceId)
    await markWatching(userId, data.instanceId)
    return
  }
  const sockets = watchedBySocket.get(userId)
  sockets?.delete(raw)
  if (!sockets?.size) watchedBySocket.delete(userId)
  // Another socket of this player may still be on the same save.
  if (data.instanceId && !(watchedBySocket.get(userId) && [...watchedBySocket.get(userId)!.values()].includes(data.instanceId))) {
    await clearWatching(userId, data.instanceId)
  }
}

/**
 * A rate-limit frame the player can actually act on.
 *
 * The code alone reached the client as a bare `RATE_LIMITED` with no message,
 * so the app fell back to its generic line and — because a rate limit is an
 * authored failure, not a retryable one — offered no action either. The player
 * was told nothing and given nothing. Carry the wait in words.
 */
function rateLimitedFrame(retryAfter?: number) {
  const seconds = Math.max(1, Math.ceil(retryAfter ?? 0))
  const wait =
    seconds >= 120
      ? `about ${Math.ceil(seconds / 60)} minutes`
      : seconds >= 60
        ? 'about a minute'
        : `${seconds} second${seconds === 1 ? '' : 's'}`
  return {
    code: 'RATE_LIMITED',
    retryAfter,
    message: `You're moving faster than the story can keep up. Try again in ${wait}.`,
  }
}

export const playWsService = {
  async handleOpen(ws: PlayWs) {
    const { query, jwt } = getWsData(ws)
    const token = query?.token
    if (!token) {
      ws.send(JSON.stringify({ type: 'error', code: 'UNAUTHENTICATED', message: 'Your session has expired. Sign in again to continue.' }))
      ws.close()
      return
    }

    const tokenUser = await verifyWsToken(jwt, token)
    if (!tokenUser) {
      ws.send(JSON.stringify({ type: 'error', code: 'UNAUTHENTICATED', message: 'Your session has expired. Sign in again to continue.' }))
      ws.close()
      return
    }

    // WebSockets do not pass through the HTTP auth middleware on every frame;
    // check the live account state at connection time so a banned user cannot
    // keep using an already-issued JWT.
    const live = await authService.getLiveAccess(tokenUser.id)
    if (!live || live.account_status === 'banned') {
      ws.send(JSON.stringify({ type: 'error', code: 'ACCOUNT_BANNED', message: 'This account is banned' }))
      ws.close()
      return
    }
    recordLastActive(tokenUser.id)
    const user = { ...tokenUser, tier: live.tier }

    getWsData(ws)._user = user

    if (!activeConnections.has(user.id)) {
      activeConnections.set(user.id, new Set())
    }
    const sockets = activeConnections.get(user.id)!
    const isFirstSocket = sockets.size === 0
    sockets.add(getRawSocket(ws))

    const subscriber = getRedisSubscriber()
    if (isFirstSocket) {
      await subscriber.subscribe(`user:${user.id}:events`)
    }

    await markPlayerOnline(user.id)
    ws.send(JSON.stringify({ type: 'connected', userId: user.id }))
  },

  async handleMessage(ws: PlayWs, msg: unknown) {
    const user = getWsData(ws)._user
    if (!user) {
      ws.send(JSON.stringify({ type: 'error', code: 'UNAUTHENTICATED', message: 'Your session has expired. Sign in again to continue.' }))
      return
    }

    const redis = getRedisClient()
    const data = typeof msg === 'string' ? JSON.parse(msg) : msg
    const action = (data as { action?: string }).action

    // Re-check on every non-heartbeat frame so a ban also cuts off an already
    // open socket, rather than only preventing the next connection.
    if (action !== 'ping') {
      const live = await authService.getLiveAccess(user.id)
      if (!live || live.account_status === 'banned') {
        ws.send(JSON.stringify({ type: 'error', code: 'ACCOUNT_BANNED', message: 'This account is banned' }))
        ws.close()
        return
      }
      // Keep the cached tier current after an admin promotion/demotion.
      recordLastActive(user.id)
      user.tier = live.tier
    }

    // A lifecycle frame from the app: in front, or sent to the background.
    // Only a boolean `foreground` is honoured; an unknown shape is ignored,
    // never an error.
    const frame = data as { type?: unknown; action?: unknown; instance_id?: unknown; foreground?: unknown }
    if (frame.type === 'presence' || frame.action === 'presence') {
      if (typeof frame.foreground === 'boolean') await setSocketForeground(ws, user.id, frame.foreground)
      return
    }

    // Any frame keeps the player "open", and any frame naming a save moves the
    // socket's claim to it; a bare ping renews whichever save it is already on.
    await markPlayerOnline(user.id)
    // Opening a save is looking at it, whatever the app said before.
    if (action === 'load_instance') getWsData(ws).foreground = true
    const frameInstance = frame.instance_id
    const watched = getWsData(ws).instanceId
    if (typeof frameInstance === 'string' && frameInstance) await watchSave(ws, user.id, frameInstance)
    else if (watched && getWsData(ws).foreground !== false) await markWatching(user.id, watched)

    if (action !== 'ping') {
      log.info('ws.message', {
        userId: user.id,
        action: action ?? '(none)',
        instanceId: (data as { instance_id?: string }).instance_id,
        eventId: (data as { event_id?: string }).event_id,
      })
    }

    switch (action) {
      case 'chat': {
        const instanceId = (data as { instance_id?: string }).instance_id
        if (!instanceId) {
          ws.send(JSON.stringify({ type: 'error', message: 'Missing instance_id' }))
          return
        }

        const rl = await rateLimit(user.id, 'chat')
        if (!rl.allowed) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'RATE_LIMITED',
              retryAfter: rl.retryAfter,
            }),
          )
          return
        }

        const lockKey = generationLockKey(user.id, instanceId)
        const turnId = crypto.randomUUID()
        const locked = await acquireGenerationTurn(redis, lockKey, turnId, true)
        if (!locked) {
          ws.send(JSON.stringify({ type: 'error', code: 'GENERATION_IN_PROGRESS' }))
          return
        }

        let reservationId: string | null = null
        try {
          const kind = (data as { kind?: unknown }).kind
          const directWith = (data as { direct_with?: unknown }).direct_with
          const payload = (data as { payload?: { message?: string; from_idea?: unknown } }).payload
          const message = payload?.message
          if (!message || typeof message !== 'string' || message.length === 0 || message.length > 4000) {
            await releaseGenerationLock(redis, lockKey, turnId)
            ws.send(JSON.stringify({ type: 'error', message: 'Invalid message' }))
            return
          }

          const reservation = await billingService.reserve(user.id, 'story_turn', crypto.randomUUID())
          reservationId = reservation.reservation_id

          const jobId = await generationService.dispatch({
            instanceId,
            playerId: user.id,
            userMessage: message,
            ...(directWith === undefined ? {} : { directWith }),
            ...(kind === undefined ? {} : { kind }),
            // §9: an idea tap's marker travels unchanged; `dispatch` decides what
            // counts, and only for a group. A typed frame omits it entirely.
            ...(payload.from_idea === undefined ? {} : { fromIdea: payload.from_idea }),
            billingReservationId: reservation.reservation_id,
            turnId,
            priorTurnId: locked.priorTurnId,
          })

          ws.send(JSON.stringify({ type: 'ack', jobId }))
        } catch (err: unknown) {
          await billingService.release(user.id, reservationId)
          await releaseGenerationLock(redis, lockKey, turnId)
          ws.send(JSON.stringify({ type: 'error', ...toClientError(err, { at: 'ws.send', userId: user.id, instanceId }) }))
        }
        break
      }

      case 'continue': {
        const instanceId = (data as { instance_id?: string }).instance_id
        if (!instanceId) {
          ws.send(JSON.stringify({ type: 'error', message: 'Missing instance_id' }))
          return
        }

        const rl = await rateLimit(user.id, 'chat')
        if (!rl.allowed) {
          ws.send(
            JSON.stringify({ type: 'error', ...rateLimitedFrame(rl.retryAfter) }),
          )
          return
        }

        const lockKey = generationLockKey(user.id, instanceId)
        const turnId = crypto.randomUUID()
        const locked = await acquireGenerationTurn(redis, lockKey, turnId, true)
        if (!locked) {
          ws.send(JSON.stringify({ type: 'error', code: 'GENERATION_IN_PROGRESS' }))
          return
        }

        let reservationId: string | null = null
        try {
          // No player message — the world advances on its own. Optional payload
          // `advance` turns the quiet continue into a time-skip (calendar tick).
          const advanceRaw = (data as { payload?: { advance?: string } }).payload?.advance
          const timeAdvance =
            advanceRaw && ['hours', 'day', 'days', 'season'].includes(advanceRaw)
              ? advanceRaw
              : undefined
          const reservation = await billingService.reserve(user.id, 'story_turn', crypto.randomUUID())
          reservationId = reservation.reservation_id
          const jobId = await generationService.dispatch({
            instanceId,
            playerId: user.id,
            userMessage: '',
            isContinuation: true,
            timeAdvance,
            billingReservationId: reservation.reservation_id,
            turnId,
            priorTurnId: locked.priorTurnId,
          })
          ws.send(JSON.stringify({ type: 'ack', jobId }))
        } catch (err: unknown) {
          await billingService.release(user.id, reservationId)
          await releaseGenerationLock(redis, lockKey, turnId)
          ws.send(JSON.stringify({ type: 'error', ...toClientError(err, { at: 'ws.continue', userId: user.id }) }))
        }
        break
      }

      case 'world_action': {
        const instanceId = (data as { instance_id?: string }).instance_id
        const worldAction = parsePlayerWorldAction((data as { payload?: unknown }).payload)
        if (!instanceId || !worldAction) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid world action' }))
          return
        }
        const rl = await rateLimit(user.id, 'chat')
        if (!rl.allowed) {
          ws.send(JSON.stringify({ type: 'error', ...rateLimitedFrame(rl.retryAfter) }))
          return
        }
        const lockKey = generationLockKey(user.id, instanceId)
        const turnId = crypto.randomUUID()
        const locked = await acquireGenerationTurn(redis, lockKey, turnId, true)
        if (!locked) {
          ws.send(JSON.stringify({ type: 'error', code: 'GENERATION_IN_PROGRESS' }))
          return
        }
        let reservationId: string | null = null
        try {
          const reservation = await billingService.reserve(user.id, 'story_turn', crypto.randomUUID())
          reservationId = reservation.reservation_id
          const jobId = await generationService.dispatch({
            instanceId,
            playerId: user.id,
            userMessage: '',
            worldAction,
            billingReservationId: reservation.reservation_id,
            turnId,
            priorTurnId: locked.priorTurnId,
          })
          ws.send(JSON.stringify({ type: 'ack', jobId }))
        } catch (err: unknown) {
          await billingService.release(user.id, reservationId)
          await releaseGenerationLock(redis, lockKey, turnId)
          ws.send(JSON.stringify({ type: 'error', ...toClientError(err, { at: 'ws.world_action', userId: user.id }) }))
        }
        break
      }

      case 'replay': {
        const instanceId = (data as { instance_id?: string }).instance_id
        const eventId = (data as { event_id?: string }).event_id
        if (!instanceId || !eventId) {
          ws.send(JSON.stringify({ type: 'error', message: 'Missing instance_id or event_id' }))
          return
        }

        const rl = await rateLimit(user.id, 'chat')
        if (!rl.allowed) {
          ws.send(
            JSON.stringify({ type: 'error', ...rateLimitedFrame(rl.retryAfter) }),
          )
          return
        }

        const lockKey = generationLockKey(user.id, instanceId)
        const turnId = crypto.randomUUID()
        const locked = await pastReplayTail(
          redis, lockKey, () => acquireGenerationTurn(redis, lockKey, turnId, false), { supersede: true },
        )
        if (!locked) {
          ws.send(JSON.stringify({ type: 'error', code: 'GENERATION_IN_PROGRESS' }))
          return
        }

        let reservationId: string | null = null
        try {
          const reservation = await billingService.reserve(user.id, 'story_turn', crypto.randomUUID())
          reservationId = reservation.reservation_id
          const jobId = await generationService.dispatchReplay({
            instanceId,
            playerId: user.id,
            eventId,
            billingReservationId: reservation.reservation_id,
            turnId,
          })
          log.info('ws.replay.dispatched', { userId: user.id, instanceId, eventId, jobId })
          ws.send(JSON.stringify({ type: 'ack', jobId }))
        } catch (err: unknown) {
          await billingService.release(user.id, reservationId)
          await releaseGenerationLock(redis, lockKey, turnId)
          ws.send(
            JSON.stringify({
              type: 'error',
              ...toClientError(err, { at: 'ws.replay', userId: user.id, instanceId, eventId }),
            }),
          )
        }
        break
      }

      case 'load_instance': {
        try {
          const instanceId = (data as { instance_id?: string }).instance_id
          const directWith = (data as { direct_with?: unknown }).direct_with
          const state = directWith === undefined
            ? await generationService.loadInstance(instanceId!, user.id)
            : await generationService.loadInstance(instanceId!, user.id, directWith)
          let responseState = state.template && !canReadTemplateAuthoring(state.template, user)
            ? { ...state, template: publicTemplate(state.template) }
            : state
          // §8: a group's authored text (description, member roles, statuses) is
          // read in the chat's language, cache-first: one batch read for the whole
          // payload, a miss is English and never waits. An English chat and a chat
          // whose group language is off make no call and change nothing — the
          // frame stays byte-for-byte as it was.
          const isGroup = state.template?.kind === 'group'
          const groupEntry = isGroup ? effectiveGroupReplyLanguage(state.instance) : undefined
          if (state.template && groupEntry) {
            const localized = await localizeGroupPayload({
              template: responseState.template as never,
              characters: responseState.characters as never,
              entry: groupEntry,
            })
            responseState = {
              ...responseState,
              template: localized.template as never,
              ...(localized.characters !== undefined ? { characters: localized.characters as never } : {}),
            }
          }
          // §9: the app draws the "Chat language" row only when a load carries
          // `reply_languages`, so every group frame carries the pair whenever the
          // group switch is on — an English group included, which has no
          // `groupEntry` to translate. Switch off: `groupFrameLanguageFields` is
          // null and the frame stays byte-for-byte as it was.
          if (isGroup) {
            responseState = { ...responseState, ...(groupFrameLanguageFields(state.instance) ?? {}) }
          }
          // A solo save's world summary (the realm screen's header) follows the
          // save's own story language, as the Tomo del Saber beside it does: the
          // socket carries no app language. Cache-first, never waits, and an
          // English save makes no read and changes nothing.
          const soloEntry = !isGroup && responseState.template ? effectiveReplyLanguage(state.instance?.reply_language) : undefined
          if (soloEntry && responseState.template) {
            const [shownTemplate] = await localizeWorldTemplates([responseState.template], { entry: soloEntry, requesterId: user.id })
            responseState = { ...responseState, template: shownTemplate }
          }
          // The same Story language fields `GET /instances/:id` sends, from the
          // same helper. A group's frame carries its own (group switch) pair.
          // The prose links the names memories are tagged with, which are English;
          // a pt/es save's prose names them the way the Places tab shows them.
          // So the frame carries each tagged name's shown form (same cache, never
          // waits; a miss stays English and fills for the next open). An English
          // save makes no read and the frame stays byte-for-byte as it was.
          const entityNames = soloEntry && instanceId
            ? await placeNameGlossary(instanceId, soloEntry, responseState.memories.flatMap((memory) => [...(memory.subjects ?? []), ...(memory.objects ?? [])]), {}, ENTITY_NAME_CAP)
            : []
          if (entityNames.length) responseState = { ...responseState, ...{ entity_names: Object.fromEntries(entityNames.map(({ name, shown }) => [name, shown])) } }
          const storyFrame = { ...responseState, ...liveFrameLanguage(state.instance) }
          // Replies to concurrent loads can overtake each other, so a thread's answer names its thread.
          // Faces come from the template read on this request, so art published later still reaches an old save.
          ws.send(JSON.stringify({ type: 'instance_loaded', ...(directWith === undefined ? {} : { directWith }), data: state.template?.kind === 'group' ? publicGroupPayload(responseState, state.template) : storyFrame }))
          // Entering a save is opening it: the replies it gathered while the
          // player was away have been seen.
          if (instanceId) await markSaveStoryRepliesRead({ playerId: user.id, instanceId })
        } catch (err: unknown) {
          ws.send(JSON.stringify({ type: 'error', ...toClientError(err, { at: 'ws.load_instance', userId: user.id }) }))
        }
        break
      }

      case 'draft': {
        // The player is still typing. Judge the line now and cache the answer so
        // the send that follows usually routes without a model call. Nothing is
        // ever sent back — success, failure or a rate limit all stay silent — and
        // the text itself never reaches a log.
        const instanceId = typeof frame.instance_id === 'string' ? frame.instance_id : ''
        const text = (data as { payload?: { text?: unknown } }).payload?.text
        if (!instanceId || typeof text !== 'string') return
        const trimmed = text.trim()
        if (trimmed.length < 3 || trimmed.length > 600) return
        const rl = await rateLimit(user.id, 'draft')
        if (!rl.allowed) return
        try {
          // Ask only where the turn's own router would ask: an adult-capable save,
          // a player who turned adult content on, outside the authored adult mode.
          // Anywhere else the answer could never be used, so it is never paid for.
          // A group save asks the same way: its typed turn reads the cache exactly
          // as a solo one, so the answer a draft caches is the answer it uses. The
          // session load also proves the save is this player's.
          const session = await instanceService.loadSession(instanceId, user.id)
          if (!session.is_nsfw_capable || session.mode === NSFW_MODE) return
          const player = await mongoColl.users().findOne(
            { _id: parseObjectId(user.id) },
            { projection: ADULT_CONSENT_PROJECTION },
          )
          if (!adultAllowed(player)) return
          // Imported here so a socket service the pure audits load without the
          // worker's model stack does not pull it in for every frame.
          const { cacheIntent, intentCacheKey, judgeSexualIntent } = await import('../../worker/lib/intent-router')
          const answer = await judgeSexualIntent(trimmed)
          if (answer !== undefined) {
            await cacheIntent(redis, intentCacheKey(user.id, instanceId, trimmed), answer, 120)
          }
        } catch {
          // A missed draft only means the next turn asks the router as usual.
        }
        break
      }

      case 'ping': {
        ws.send(JSON.stringify({ type: 'pong' }))
        break
      }

      default: {
        log.warn('ws.unknown_action', { userId: user.id, action: String(action) })
        ws.send(JSON.stringify({ type: 'error', message: `Unknown action: ${String(action)}` }))
      }
    }
  },

  async handleClose(ws: PlayWs) {
    const user = getWsData(ws)._user
    if (!user) return
    const raw = getRawSocket(ws)
    const instanceId = getWsData(ws).instanceId
    const watched = watchedBySocket.get(user.id)
    watched?.delete(raw)
    if (!watched?.size) watchedBySocket.delete(user.id)
    // Another socket of this player may still be on the same save.
    if (instanceId && !(watched && [...watched.values()].includes(instanceId))) {
      await clearWatching(user.id, instanceId)
    }
    const connections = activeConnections.get(user.id)
    if (!connections) return
    connections.delete(raw)
    if (connections.size === 0) {
      activeConnections.delete(user.id)
      await clearPlayerOnline(user.id)
      const subscriber = getRedisSubscriber()
      subscriber.unsubscribe(`user:${user.id}:events`).catch(() => {})
    }
  },
}
