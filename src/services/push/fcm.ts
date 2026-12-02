import { sign } from 'node:crypto'
import { env } from '../../config/env'
import { mongoColl } from '../../config/mongo'
import { log } from '../../utils/logger'
import { pushWords } from './push-words'
import type { PushDeviceDoc } from '../../models/push-device.model'

export interface DirectNotification {
  notification: { title: string; body: string }
  data: { type: 'group_direct'; instanceId: string; characterId: string }
}

/** Every push the server sends. The phone routes by `data.type` and ignores the
 *  rest. Nothing from a reply's text is ever carried: `notification` is the
 *  bell row's own words. */
export interface PushPayload {
  notification: { title: string; body: string }
  data:
    | { type: 'group_direct'; instanceId: string; characterId: string }
    | { type: 'story_reply'; instanceId: string; thread?: 'room' | 'direct' }
    | { type: 'film_ready'; instanceId: string; mediaId: string }
    /** A new release the owner announced; a tap runs the update check. */
    | { type: 'app_update'; build: string }
    /** A published "what's new" note; a tap opens that note. */
    | { type: 'whats_new'; build: string }
}

export function directNotification(title: string, name: string, instanceId: string, characterId: string, code?: string): DirectNotification {
  return { notification: { title, body: pushWords(code, 'group_direct', name) }, data: { type: 'group_direct', instanceId, characterId } }
}

export function storyReplyNotification(title: string, body: string, instanceId: string, thread?: 'room' | 'direct'): PushPayload {
  return { notification: { title, body }, data: { type: 'story_reply', instanceId, ...(thread ? { thread } : {}) } }
}

/** A finished film: the row's own words, and the film a tap opens. */
export function filmReadyNotification(title: string, body: string, instanceId: string, mediaId: string): PushPayload {
  return { notification: { title, body }, data: { type: 'film_ready', instanceId, mediaId } }
}

/**
 * The release nudge (`everlore-docs/phases/update-nudge.md`, "Notification").
 *
 * The words are fixed here rather than passed in, so no build number, version
 * or vendor can ever reach the phone: a tap only opens the app, where Play's
 * own update check decides what to show. `build` is a string because FCM's
 * `data` values must be.
 *
 * A pt/es phone reads the fixed pair in its own language; the owner's note is
 * English until it has a translated field of its own (#24), so it is not used
 * for those two.
 */
export function appUpdateNotification(firstNote: string | undefined, build: number, code?: string): PushPayload {
  const localized = code === 'pt' || code === 'es'
  return {
    notification: {
      title: localized ? pushWords(code, 'app_update_title') : 'A new Everlore is here',
      body: localized ? pushWords(code, 'app_update_body') : firstNote?.trim() || 'New stories and fixes are waiting',
    },
    data: { type: 'app_update', build: String(build) },
  }
}

/**
 * A published "what's new" note (`everlore-docs/phases/update-nudge.md`, part 2
 * section B).
 *
 * The words are the owner's title and intro, exactly as the in-app row carries
 * them, so the notification and the row the player later finds in the bell say
 * the same thing. `build` is a string because FCM's `data` values must be; a
 * tap opens `/whats-new/<build>`.
 */
/** `note` is already in the phone's language (`shownNote`); `code` words only the fallback line. */
export function whatsNewNotification(note: { title: string; intro?: string }, build: number, code?: string): PushPayload {
  return {
    notification: { title: note.title, body: note.intro?.trim() || pushWords(code, 'whats_new_body') },
    data: { type: 'whats_new', build: String(build) },
  }
}

/** No provider response or thrown transport error is logged: either may echo a token. */
export function createFcmSender(deps: {
  credentials?: () => string; enabled?: () => boolean; now?: () => Date; fetch?: typeof fetch
} = {}) {
  const credentials = deps.credentials ?? (() => env.FCM_SERVICE_ACCOUNT_JSON)
  const enabled = deps.enabled ?? (() => env.GROUP_NOTIFICATIONS_ENABLED)
  const now = deps.now ?? (() => new Date())
  const request = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  let warned = false
  let access: { token: string; expires: number } | undefined
  let authorizing: Promise<string> | undefined
  function configured() {
    if (!enabled()) return false
    if (credentials().trim()) return true
    if (!warned) { warned = true; log.warn('push.credentials_missing') }
    return false
  }
  async function authorize(account: { client_email: string; private_key: string }) {
    if (access && access.expires > now().getTime() + 60_000) return access.token
    if (authorizing) return authorizing
    authorizing = (async () => {
      const iat = Math.floor(now().getTime() / 1000)
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
      const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 })}`
      const assertion = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), account.private_key).toString('base64url')}`
      const response = await request('https://oauth2.googleapis.com/token', { method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error('Push authorization failed')
      const body = await response.json() as { access_token?: unknown; expires_in?: unknown }
      if (typeof body.access_token !== 'string' || !body.access_token || !Number.isFinite(Number(body.expires_in)) || Number(body.expires_in) <= 0) throw new Error('Push authorization failed')
      access = { token: body.access_token, expires: now().getTime() + Math.min(3600, Number(body.expires_in)) * 1000 }
      return access.token
    })()
    try { return await authorizing } finally { authorizing = undefined }
  }
  async function send(device: PushDeviceDoc, payload: PushPayload): Promise<boolean> {
    if (!configured()) return false
    try {
      const account = JSON.parse(credentials()) as { project_id: string; client_email: string; private_key: string }
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(account.project_id) || !account.client_email || !account.private_key) return false
      const bearer = await authorize(account)
      if (!enabled()) return false
      if (!await mongoColl.pushDevices().findOne({ token: device.token, player_id: device.player_id, updated_at: device.updated_at })) return false
      const response = await request(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { token: device.token, notification: payload.notification, data: payload.data } }), signal: AbortSignal.timeout(10_000),
      })
      if (response.ok) return true
      const body = await response.json().catch(() => ({})) as { error?: { details?: Array<{ '@type'?: string; errorCode?: string }> } }
      const invalid = body.error?.details?.some(detail => detail['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' &&
        (detail.errorCode === 'UNREGISTERED' || detail.errorCode === 'INVALID_ARGUMENT'))
      if (invalid) await mongoColl.pushDevices().deleteOne({ token: device.token, player_id: device.player_id, updated_at: device.updated_at })
      return false
    } catch { log.warn('push.send_failed'); return false }
  }
  return { configured, send }
}

export const fcmSender = createFcmSender()
