import { env } from '../../config/env'
import { mongoColl } from '../../config/mongo'
import { log } from '../../utils/logger'
import type { PublicVersionEntry } from '../../models/reviewer-detection.model'

const REMIND_EVERY_MS = 24 * 60 * 60_000

/** Versions whose approval time is still missing and whose last reminder is a day old or more (or never sent). Pure. */
export function remindersDue(entries: readonly PublicVersionEntry[], now: Date): string[] {
  return entries
    .filter((entry) => !entry.approved_at)
    .filter((entry) => !entry.reminded_at || now.getTime() - entry.reminded_at.getTime() >= REMIND_EVERY_MS)
    .map((entry) => entry.version)
}

/** The email for one version. Pure. */
export function reminderEmail(version: string): { subject: string; text: string } {
  return {
    subject: `Everlore ${version} is live on Play: enter its approval time`,
    text: [
      `Everlore ${version} is now public on Google Play.`,
      '',
      'Open Play Console > Production > Releases and copy the "Released on" time for this release.',
      'Then open the admin console > Releases > Public on Play, enter that time, check the preview and confirm.',
      '',
      'This email repeats once a day until the time is entered.',
    ].join('\n'),
  }
}

/**
 * Email the owner for every version whose approval time is still missing, at
 * most once a day per version. A version is only marked reminded once Resend
 * accepted the email, so a failure retries on the next check.
 */
export async function sendApprovalReminders(now: Date = new Date()): Promise<number> {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM || !env.APPROVAL_REMINDER_TO) {
    log.warn('reviewer_detection.reminder_unconfigured')
    return 0
  }

  const doc = await mongoColl.playPublic().findOne(
    { _id: 'android' },
    { projection: { public_versions: 1 } },
  )
  const due = remindersDue(doc?.public_versions ?? [], now)

  let sent = 0
  for (const version of due) {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.RESEND_FROM,
          to: [env.APPROVAL_REMINDER_TO],
          ...reminderEmail(version),
        }),
        signal: AbortSignal.timeout(15_000),
      })

      if (!response.ok) {
        log.warn('reviewer_detection.reminder_failed', { version, status: response.status })
        continue
      }

      await mongoColl.playPublic().updateOne(
        { _id: 'android' },
        { $set: { 'public_versions.$[entry].reminded_at': now } },
        { arrayFilters: [{ 'entry.version': version }] },
      )
      sent++
    } catch (error) {
      log.warn('reviewer_detection.reminder_error', {
        version,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return sent
}
