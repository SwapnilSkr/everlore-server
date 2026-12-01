import { mongoColl } from '../../config/mongo'
import { log } from '../../utils/logger'
import { compareVersions } from './gate'
import { parseStoreVersion } from './store-page'
import { sendApprovalReminders } from './approval-reminder'

/**
 * The store-page job (`everlore-docs/phases/reviewer-detection.md`, "Store page").
 *
 * Play's Developer API cannot say what is public — its production track lists a
 * release while it is still in review — but the public store page can. So the
 * worker fetches it, parses the app's own version out of the page's data shape,
 * and writes it to `play_public.public_version`, which the gate reads from
 * memory.
 *
 * Bounded: one fetch per run, a 15 s timeout, never a retry loop. A failed fetch
 * or parse keeps the last good `public_version` and marks `public_failing_since`
 * so the console can show a red line; it never clears the version, so a store
 * outage cannot lift the gate or shut it wrongly.
 */

const STORE_URL = 'https://play.google.com/store/apps/details?id=com.everloreapp&hl=en&gl=US'
const FETCH_TIMEOUT_MS = 15_000
const ANDROID = 'android'

/** A browser-like request: Play's page can answer differently to an unknown agent. */
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36'

/** Fetch the store page's HTML once, or null on any failure. */
async function fetchStoreHtml(): Promise<string | null> {
  try {
    const response = await fetch(STORE_URL, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) {
      log.warn('reviewer_detection.store_fetch_status', { status: response.status })
      return null
    }
    return await response.text()
  } catch (error) {
    log.warn('reviewer_detection.store_fetch_failed', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Fetch and record the public version. Returns what the job did, for logs.
 *
 * On success: `public_version` and `public_checked_at` set, `public_failing_since`
 * unset, and the version appended to `public_versions` if it is new — unless it
 * is numerically older than the stored one, which is a cached page and is left
 * alone.
 */
export async function checkPublicVersion(now: Date = new Date()): Promise<
  { checked: false } | { checked: true; version: string; changed: boolean }
> {
  const html = await fetchStoreHtml()
  const parsed = html ? parseStoreVersion(html) : null

  if (!parsed) {
    // Keep the version we have; mark the failure for the console's red line, but
    // only the first failure since a success. A pipeline keeps the "set once"
    // conditional in one write — a filter on `public_failing_since: { $exists:
    // false }` would fail to match an already-failing doc and the upsert would
    // then collide on `_id`.
    await mongoColl.playPublic().updateOne(
      { _id: ANDROID },
      [{ $set: { public_failing_since: { $ifNull: ['$public_failing_since', now] } } }],
      { upsert: true },
    )
    log.warn('reviewer_detection.store_parse_failed', { fetched: !!html })
    return { checked: false }
  }

  const doc = await mongoColl.playPublic().findOne(
    { _id: ANDROID },
    { projection: { public_version: 1, public_versions: 1 } },
  )
  const stored = typeof doc?.public_version === 'string' ? doc.public_version : null

  // A page that is older than what we already saw is a cache; keep the newer one.
  if (stored && compareVersions(parsed, stored) < 0) {
    log.warn('reviewer_detection.store_stale_page', { parsed, stored })
    await mongoColl.playPublic().updateOne(
      { _id: ANDROID },
      { $set: { public_checked_at: now }, $unset: { public_failing_since: '' } },
      { upsert: true },
    )
    await sendApprovalReminders(now).catch((error) => log.warn('reviewer_detection.reminder_error', { error: error instanceof Error ? error.message : String(error) }))
    return { checked: true, version: stored, changed: false }
  }

  const seen = (doc?.public_versions ?? []).some((entry) => entry.version === parsed)
  await mongoColl.playPublic().updateOne(
    { _id: ANDROID },
    {
      $set: {
        public_version: parsed,
        public_checked_at: now,
        ...(seen ? {} : { public_versions: [...(doc?.public_versions ?? []), { version: parsed, first_seen_at: now }] }),
      },
      $unset: { public_failing_since: '' },
    },
    { upsert: true },
  )
  log.info('reviewer_detection.store_checked', { version: parsed, changed: !seen })
  await sendApprovalReminders(now).catch((error) => log.warn('reviewer_detection.reminder_error', { error: error instanceof Error ? error.message : String(error) }))
  return { checked: true, version: parsed, changed: !seen }
}
