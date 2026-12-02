import { mongoColl } from '../../config/mongo'
import { requireIdentity } from '../guest-policy'
import { parseObjectId } from '../../utils/mongo-id'
import { HttpError } from '../../utils/http-error'
import { log } from '../../utils/logger'
import { effectiveReplyLanguage } from '../../utils/reply-language'
import type { PushDeviceDoc } from '../../models/push-device.model'
import { fcmSender, type PushPayload } from './fcm'

function deviceBody(body: unknown, registering: boolean): { token: string; platform?: 'android'; tz_offset_minutes?: number } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Please try again.')
  const input = body as Record<string, unknown>
  if (Object.keys(input).some(key => !['token', ...(registering ? ['platform', 'tz_offset_minutes'] : [])].includes(key)) ||
    typeof input.token !== 'string' || input.token.length < 1 || input.token.length > 4096 || /\s/.test(input.token) ||
    (registering && input.platform !== 'android') ||
    (input.tz_offset_minutes !== undefined && (!Number.isInteger(input.tz_offset_minutes) || Math.abs(input.tz_offset_minutes as number) > 14 * 60))) throw new HttpError(400, 'Please try again.')
  return { token: input.token, ...(registering ? { platform: 'android' as const } : {}),
    ...(input.tz_offset_minutes !== undefined ? { tz_offset_minutes: input.tz_offset_minutes as number } : {}) }
}

export async function registerPushDevice(playerId: string, body: unknown, now = new Date(), appLanguage?: unknown) {
  await requireIdentity(playerId)
  const { token, tz_offset_minutes } = deviceBody(body, true)
  // The phone sends the app's language on every request; English is absent, so a
  // device that switched back to English loses its stored code rather than
  // keeping the last one.
  const entry = typeof appLanguage === 'string' ? effectiveReplyLanguage(appLanguage.trim().toLowerCase()) : undefined
  try {
    await mongoColl.pushDevices().updateOne({ token }, {
      $set: { player_id: parseObjectId(playerId), token, platform: 'android', updated_at: now, ...(tz_offset_minutes !== undefined ? { tz_offset_minutes } : {}),
        ...(entry ? { app_language: entry.code } : {}) },
      ...(entry ? {} : { $unset: { app_language: '' } }),
    }, { upsert: true })
  } catch { throw new HttpError(503, 'Please try again in a moment.') }
  return { success: true }
}

export async function removePushDevice(playerId: string, body: unknown) {
  await requireIdentity(playerId)
  const { token } = deviceBody(body, false)
  try {
    await mongoColl.pushDevices().deleteOne({ player_id: parseObjectId(playerId), token })
  } catch { throw new HttpError(503, 'Please try again in a moment.') }
  return { success: true }
}

/** How one push's words are built for one phone: English gets no code. */
export type PushBuild = (code: string | undefined) => PushPayload | Promise<PushPayload>

/** The language a device reads its push in; English is the absence of a code. */
function deviceLanguage(device: PushDeviceDoc): string {
  return device.app_language ?? 'en'
}

/**
 * One payload per language among these phones, built ONCE per language rather
 * than once per device. A build that throws costs that language only: its
 * phones are skipped and the others still hear. The code is logged, never text.
 */
export async function payloadsByLanguage(devices: readonly PushDeviceDoc[], build: PushBuild): Promise<Map<string, PushPayload>> {
  const languages = [...new Set(devices.map(deviceLanguage))]
  const payloads = new Map<string, PushPayload>()
  await Promise.all(languages.map(async (language) => {
    try {
      payloads.set(language, await build(language === 'en' ? undefined : language))
    } catch {
      log.warn('push.build_failed', { code: language })
    }
  }))
  return payloads
}

/**
 * Sends one payload to every registered device of a player. The one switch that
 * governs server push is `preferences.group_notifications`; only `false` turns
 * it off. Guests have no devices of their own, and a banned player is not
 * reached. A failure is logged and never reaches the caller.
 *
 * A build function is honoured per language: each phone gets the words in the
 * language it stored, and a phone whose words could not be built is skipped.
 * A plain payload is sent to every device exactly as before.
 */
export async function pushToPlayerDevices(
  playerId: string,
  payload: PushPayload | PushBuild,
  sender: { configured: () => boolean; send: (device: PushDeviceDoc, payload: PushPayload) => Promise<boolean> } = fcmSender,
): Promise<number> {
  try {
    if (!sender.configured()) return 0
    const pid = parseObjectId(playerId)
    const player = await mongoColl.users().findOne({ _id: pid })
    if (!player || player.guest || player.account_status === 'banned') return 0
    if (player.preferences?.group_notifications === false) return 0
    const devices = await mongoColl.pushDevices().find({ player_id: pid }).toArray()
    if (!devices.length) return 0
    if (typeof payload === 'function') {
      const payloads = await payloadsByLanguage(devices, payload)
      const results = await Promise.allSettled(devices.flatMap(device => {
        const built = payloads.get(deviceLanguage(device))
        return built ? [sender.send(device, built)] : []
      }))
      return results.filter(result => result.status === 'fulfilled' && result.value).length
    }
    const results = await Promise.allSettled(devices.map(device => sender.send(device, payload)))
    return results.filter(result => result.status === 'fulfilled' && result.value).length
  } catch (error) {
    log.warn('push.player_failed', { error: error instanceof Error ? error.message : String(error) })
    return 0
  }
}
