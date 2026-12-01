import { ObjectId } from 'mongodb'
import { mongoColl } from '../../config/mongo'
import { log } from '../../utils/logger'
import { compareVersions, type ClientNewest } from './gate'

/**
 * Recording an account's newest app version, from the request header and from
 * telemetry batches (`everlore-docs/phases/reviewer-detection.md`, "Data" and
 * "The gate").
 *
 * Two writes, both cheap and idempotent:
 *   - `users.client_newest` — the newest version this account used in the last
 *     7 days. Written only by the server, from a header or a telemetry batch.
 *   - `account_builds` — the first time an account was seen on a version, set
 *     with `$setOnInsert` so `first_at` is the server's clock and a second
 *     sighting is a no-op. The approval-time preview reads these rows.
 *
 * Every authenticated request lands here, so an in-memory memo skips the work
 * of a repeat within ten minutes for the same (account, version) — the same
 * pattern `recordLastActive` uses. The writes never block the request.
 */

/** The header the app sends its `PackageInfo` version in. */
export const VERSION_HEADER = 'x-everlore-version'
/** The header the app sends its build number in. */
export const BUILD_HEADER = 'x-everlore-build'

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/
/** Play's own ceiling for a versionCode. */
const BUILD_MAX = 2_100_000_000
const DAY_MS = 86_400_000

type Client = { version: string; build: number }

/**
 * The version and build a request carries, or null.
 *
 * Invalid or missing values are ignored, never rejected: a phone that cannot
 * read its own version must still be able to use the app.
 */
export function parseClientHeader(
  versionHeader: string | undefined,
  buildHeader: string | undefined,
): Client | null {
  if (typeof versionHeader !== 'string' || !VERSION_PATTERN.test(versionHeader)) return null
  const build = Number(buildHeader)
  if (!Number.isSafeInteger(build) || build <= 0 || build > BUILD_MAX) return null
  return { version: versionHeader, build }
}

// A request from the same (account, version) within ten minutes is a no-op; the
// next sighting still writes, so `users.client_newest.at` keeps moving once the
// window passes. Bounded, and cleared wholesale like `recordLastActive`'s memo.
const lastWrittenAt = new Map<string, number>()
const MEMO_LIMIT = 50_000
const MEMO_MS = 10 * 60_000

export function recordClientBuild(userId: string, client: Client): void {
  if (!ObjectId.isValid(userId)) return
  const version = client.version
  const memoKey = `${userId}:${version}`
  const nowMs = Date.now()
  const previous = lastWrittenAt.get(memoKey)
  if (previous !== undefined && nowMs - previous < MEMO_MS) return
  if (lastWrittenAt.size >= MEMO_LIMIT) lastWrittenAt.clear()
  lastWrittenAt.set(memoKey, nowMs)

  void (async () => {
    const uid = new ObjectId(userId)
    const now = new Date(nowMs)
    // `account_builds` first: its `first_at` is the moment the preview measures.
    await mongoColl.accountBuilds().updateOne(
      { _id: `${userId}:${version}` },
      { $setOnInsert: { user_id: uid, version, build: client.build, first_at: now } },
      { upsert: true },
    )
    await bumpClientNewest(uid, { version, build: client.build, at: now }, now)
  })().catch((error) => log.warn('reviewer_detection.client_build_write_failed', {
    error: error instanceof Error ? error.message : String(error),
  }))
}

/**
 * Replace `users.client_newest` when the incoming version is numerically newer,
 * or when the stored `at` is older than 7 days; otherwise only bump `at` when
 * the versions are equal. Never writes `null` under a sparse index — the key is
 * simply absent when it does not apply.
 */
async function bumpClientNewest(uid: ObjectId, incoming: ClientNewest, now: Date): Promise<void> {
  const row = await mongoColl.users().findOne({ _id: uid }, { projection: { client_newest: 1 } })
  if (!row) return
  const stored = row.client_newest
  const stale = !stored || !(stored.at instanceof Date) || now.getTime() - stored.at.getTime() > 7 * DAY_MS
  const newer = !stored || compareVersions(incoming.version, stored.version) > 0
  const equal = !!stored && compareVersions(incoming.version, stored.version) === 0
  if (!stale && !newer && !equal) return
  await mongoColl.users().updateOne(
    { _id: uid },
    { $set: { client_newest: { version: incoming.version, build: incoming.build, at: now } } },
  )
}
