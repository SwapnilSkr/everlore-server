import { createHash } from 'node:crypto'
import { ObjectId } from 'mongodb'
import { coll, mongoColl } from '../../config/mongo'
import { HttpError } from '../../utils/http-error'
import { log } from '../../utils/logger'
import { normalizeLine, buildKnownLines, matchesKnownLine, MIN_LINE_LENGTH } from './lines'
import { flagReviewers } from './flag'

/**
 * The repeated-line alert (`everlore-docs/phases/reviewer-detection.md`,
 * "Repeated-line alert", I1, I4, I6).
 *
 * A non-reviewer account that sends a whole line identical to one a flagged
 * reviewer sent raises an alert in the console. It never flags on its own: the
 * owner clicks. The known set is rebuilt each run from the small, stable set of
 * reviewer lines, and a line two or more players have sent is dropped as common
 * (so a normal phrase never becomes an alert).
 *
 * The cursor is the last `events._id` scanned, which is the only cheap ordering:
 * `_id` is indexed, while `created_at` is not. History is never scanned — the
 * first run starts the cursor at now and only new turns are read.
 */

const CURSOR_ID = 'reviewer-line-alert-cursor'
const SCAN_LIMIT = 5_000

/** The cursor's own tiny document: where the last run finished scanning. */
const cursorColl = () => coll<{ _id: string; last_id: ObjectId }>('reviewer_line_alert_cursor')

/** The flagged reviewers' own lines, normalized, and their account ids. */
async function reviewerLines(): Promise<{ lines: Set<string>; reviewerByLine: Map<string, ObjectId> }> {
  const reviewers = await mongoColl.users()
    .find({ reviewer: true }, { projection: { _id: 1 } })
    .toArray()
  const reviewerIds = new Set(reviewers.map((row) => String(row._id)))
  const byLine = new Map<string, ObjectId>()
  if (reviewers.length === 0) return { lines: new Set(), reviewerByLine: byLine }

  // Bounded per reviewer and newest first: a reviewer's repeated lines are the
  // ones that matter, and their history is tiny next to the player base.
  for (const reviewer of reviewers) {
    const events = await mongoColl.events()
      .find(
        { player_id: reviewer._id, 'data.player_input': { $exists: true, $ne: '' } },
        { projection: { 'data.player_input': 1 } },
      )
      .sort({ created_at: -1 })
      .limit(200)
      .toArray()
    for (const event of events) {
      const line = normalizeLine(String(event.data.player_input))
      if (line.length >= MIN_LINE_LENGTH && !byLine.has(line)) byLine.set(line, reviewer._id)
    }
  }
  return { lines: new Set(byLine.keys()), reviewerByLine: byLine }
}

/**
 * The cursor's value, or null when the job has never run. The first run writes
 * one at now: history is never scanned.
 */
async function readCursor(): Promise<ObjectId | null> {
  const row = await cursorColl().findOne({ _id: CURSOR_ID })
  return row?.last_id instanceof ObjectId ? row.last_id : null
}

async function writeCursor(id: ObjectId): Promise<void> {
  await cursorColl().updateOne({ _id: CURSOR_ID }, { $set: { last_id: id } }, { upsert: true })
}

/**
 * The `reviewer-line-alert` job: scan new events, raise an alert for each
 * non-reviewer, non-internal account whose whole line matches a reviewer's.
 * Returns how many alerts were raised and how many events it read.
 */
export async function raiseReviewerLineAlerts(now: Date = new Date()): Promise<{ raised: number; scanned: number }> {
  const cursor = await readCursor()
  if (!cursor) {
    await writeCursor(ObjectId.createFromTime(Math.floor(now.getTime() / 1000)))
    return { raised: 0, scanned: 0 }
  }

  // `_id` is indexed and monotonic, so this reads only turns since the last run.
  const events = await mongoColl.events()
    .find({ _id: { $gt: cursor } }, { projection: { player_id: 1, 'data.player_input': 1, created_at: 1 } })
    .sort({ _id: 1 })
    .limit(SCAN_LIMIT)
    .toArray()

  // A quiet minute is not worth two user queries: the known set and the excluded
  // set are only loaded when some scanned event actually carries a line.
  const speaks = events.some((event) => {
    const raw = event.data?.player_input
    return typeof raw === 'string' && raw !== ''
  })
  if (!speaks) {
    if (events.length > 0) await writeCursor(events[events.length - 1]._id)
    return { raised: 0, scanned: events.length }
  }

  const { lines, reviewerByLine } = await reviewerLines()
  // Commonness is decided from the alerts table below, one line at a time; here
  // only the length rule applies.
  const known = buildKnownLines(lines, new Map())

  // Reviewers and the team are never alerted (I4).
  const excluded = new Set(
    (await mongoColl.users()
      .find({ $or: [{ reviewer: true }, { internal: true }] }, { projection: { _id: 1 } })
      .toArray())
      .map((row) => String(row._id)),
  )

  let raised = 0
  for (const event of events) {
    const raw = event.data?.player_input
    if (typeof raw !== 'string' || raw === '') continue
    const sender = String(event.player_id)
    if (excluded.has(sender)) continue
    const line = normalizeLine(raw)
    if (!matchesKnownLine(line, known)) continue
    const reviewer = reviewerByLine.get(line)
    if (!reviewer) continue
    const hash = createHash('sha1').update(line).digest('hex')

    // Two or more other accounts already sent this line: it is common, so it is
    // not a reviewer's. Dismiss any open alerts for it and never insert.
    const others = await mongoColl.reviewerLineAlerts()
      .distinct('user_id', { line_hash: hash, user_id: { $ne: event.player_id } })
    if (others.length >= 2) {
      await mongoColl.reviewerLineAlerts().updateMany(
        { line_hash: hash, status: 'open' },
        { $set: { status: 'dismissed', decided_by: 'common_line', decided_at: now } },
      )
      continue
    }

    const alert = {
      _id: `${sender}:${hash}`,
      user_id: event.player_id,
      line,
      line_hash: hash,
      reviewer_user_id: reviewer,
      event_id: event._id,
      at: event.created_at,
      status: 'open' as const,
    }
    try {
      await mongoColl.reviewerLineAlerts().insertOne(alert)
      raised++
    } catch (error) {
      if (!(error && typeof error === 'object' && (error as { code?: unknown }).code === 11000)) {
        log.error('reviewer_detection.alert_insert_failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  if (events.length > 0) await writeCursor(events[events.length - 1]._id)
  if (raised > 0) log.info('reviewer_detection.line_alerts_raised', { raised })
  return { raised, scanned: events.length }
}

/** `GET /admin/reviewer-alerts?status=open`. */
export async function listReviewerAlerts(status: string | undefined) {
  const wanted = status === 'flagged' || status === 'dismissed' ? status : 'open'
  const alerts = await mongoColl.reviewerLineAlerts()
    .find({ status: wanted }, { projection: { user_id: 1, line: 1, reviewer_user_id: 1, event_id: 1, at: 1, status: 1 } })
    .sort({ at: -1 })
    .limit(200)
    .toArray()

  const ids = [...new Set(alerts.flatMap((row) => [row.user_id, row.reviewer_user_id]))]
  const users = ids.length > 0
    ? await mongoColl.users()
      .find({ _id: { $in: ids } }, { projection: { username: 1, country: 1, 'preferences.player_name': 1 } })
      .toArray()
    : []
  const byId = new Map(users.map((row) => [String(row._id), row]))

  const items = []
  for (const alert of alerts) {
    const account = byId.get(String(alert.user_id))
    const reviewer = byId.get(String(alert.reviewer_user_id))
    const install = await mongoColl.appInstalls()
      .find({ user_ids: alert.user_id }, { projection: { device: 1, last_seen: 1 } })
      .sort({ last_seen: -1 })
      .limit(1)
      .toArray()
    const device = install[0]?.device
      ? { model: install[0].device.model ?? null, locale: install[0].device.locale ?? null }
      : null
    items.push({
      id: alert._id,
      line: alert.line,
      at: alert.at,
      account: {
        user_id: String(alert.user_id),
        name: account?.preferences?.player_name || account?.username || '',
        country: account?.country ?? null,
        device,
      },
      reviewer: { user_id: String(alert.reviewer_user_id), name: reviewer?.preferences?.player_name || reviewer?.username || '' },
    })
  }
  return { status: wanted, alerts: items }
}

/** Read one alert, or 404. */
async function alertRow(id: string) {
  const alert = await mongoColl.reviewerLineAlerts().findOne({ _id: id })
  if (!alert) throw new HttpError(404, 'That alert could not be found.')
  return alert
}

/** `POST /admin/reviewer-alerts/:id/flag` — flag the account `manual`, then mark the alert. */
export async function flagReviewerAlert(id: string, adminUser: string) {
  const alert = await alertRow(id)
  const flagged = await flagReviewers([alert.user_id], 'manual', adminUser)
  await mongoColl.reviewerLineAlerts().updateOne(
    { _id: id },
    { $set: { status: 'flagged', decided_by: adminUser, decided_at: new Date() } },
  )
  return { flagged }
}

/** `POST /admin/reviewer-alerts/:id/dismiss`. */
export async function dismissReviewerAlert(id: string, adminUser: string) {
  await alertRow(id)
  await mongoColl.reviewerLineAlerts().updateOne(
    { _id: id },
    { $set: { status: 'dismissed', decided_by: adminUser, decided_at: new Date() } },
  )
  return { dismissed: true }
}
