import { randomBytes } from 'node:crypto'
import { ObjectId } from 'mongodb'
import { mongoColl } from '../../config/mongo'
import { HttpError } from '../../utils/http-error'
import { log } from '../../utils/logger'
import {
  PREVIEW_MAX,
  selectPreview,
  validateApprovedAt,
  type PreviewRow,
} from './preview'
import { flagReviewers } from './flag'

/**
 * The admin half of the approval-time flag (`everlore-docs/phases/reviewer-
 * detection.md`, "Admin API"). The owner enters Play Console's "Released on"
 * time, previews who used that version before it, and flags them in one click.
 *
 * Nothing here runs on its own: every write follows an admin request (I1). The
 * dangerous mistake is a time typed too late, which would sweep a real player
 * who installed the public build after approval — so a time after the server
 * first saw the version public is refused (I3).
 */

const ANDROID = 'android'
const CONFIRM_TTL_MS = 10 * 60_000
const LINES_PER_ACCOUNT = 3
const LINE_MAX = 140

type PublicVersionView = {
  version: string
  first_seen_at: Date
  needs_approval: boolean
  approved_at?: Date
  approved_by?: string
  flagged?: number
}

/** `GET /admin/releases/public`. Versions newest first; no approval time means it needs one. */
export async function adminPublicReleases() {
  const doc = await mongoColl.playPublic().findOne({ _id: ANDROID })
  const versions = [...(doc?.public_versions ?? [])]
    .sort((left, right) => right.first_seen_at.getTime() - left.first_seen_at.getTime())
    .map((entry): PublicVersionView => ({
      version: entry.version,
      first_seen_at: entry.first_seen_at,
      needs_approval: !entry.approved_at,
      ...(entry.approved_at ? { approved_at: entry.approved_at } : {}),
      ...(entry.approved_by ? { approved_by: entry.approved_by } : {}),
      ...(entry.flagged !== undefined ? { flagged: entry.flagged } : {}),
    }))
  return {
    public_version: doc?.public_version ?? null,
    public_checked_at: doc?.public_checked_at ?? null,
    public_failing_since: doc?.public_failing_since ?? null,
    versions,
  }
}

/** The stored entry for a version, or 404. */
async function versionEntry(version: string) {
  const doc = await mongoColl.playPublic().findOne(
    { _id: ANDROID },
    { projection: { public_versions: 1 } },
  )
  const entry = (doc?.public_versions ?? []).find((candidate) => candidate.version === version)
  if (!entry) throw new HttpError(404, 'That version is not in the list.')
  return entry
}

/** A body's `approved_at` as a Date; a bad or missing value is a 400. */
function parseApprovedAt(value: unknown): Date {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'Enter the time Play Console shows on the release.')
  }
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) {
    throw new HttpError(400, 'Enter the time Play Console shows on the release.')
  }
  return at
}

type PreviewAccountView = {
  user_id: string
  name: string
  country: string | null
  device: { model: string | null; locale: string | null } | null
  first_at: Date
  lines: string[]
}

/** Cut a player line to the contract's ceiling without splitting a surrogate pair. */
function cutLine(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= LINE_MAX ? trimmed : `${trimmed.slice(0, LINE_MAX - 1)}…`
}

/**
 * Read the accounts first seen on `version` before `approvedAt`, joined with the
 * flags, name, country, newest device and first player lines the preview shows.
 * The pure {@link selectPreview} decides who is in it and in what order.
 */
async function previewRows(version: string, approvedAt: Date, firstSeenAt: Date): Promise<PreviewRow[]> {
  const builds = await mongoColl.accountBuilds()
    .find({ version, first_at: { $lt: approvedAt } })
    .sort({ first_at: 1 })
    .toArray()
  if (builds.length === 0) return []

  const ids = builds.map((row) => row.user_id)
  const users = await mongoColl.users().find(
    { _id: { $in: ids } },
    { projection: { username: 1, country: 1, internal: 1, reviewer: 1, 'preferences.player_name': 1 } },
  ).toArray()
  const byId = new Map(users.map((row) => [String(row._id), row]))

  const rows: PreviewRow[] = []
  for (const build of builds) {
    const user = byId.get(String(build.user_id))
    if (!user) continue
    rows.push({
      user_id: String(build.user_id),
      version: build.version,
      first_at: build.first_at,
      internal: user.internal === true,
      reviewer: user.reviewer === true,
      name: user.preferences?.player_name || user.username,
      country: user.country ?? null,
      device: null,
      lines: [],
    })
  }
  return selectPreview(rows, approvedAt, firstSeenAt)
}

/** The newest install's model and locale for each account, and its first lines. */
async function enrich(rows: PreviewRow[]): Promise<PreviewAccountView[]> {
  const out: PreviewAccountView[] = []
  for (const row of rows) {
    const uid = new ObjectId(row.user_id)
    const install = await mongoColl.appInstalls()
      .find({ user_ids: uid }, { projection: { device: 1, last_seen: 1 } })
      .sort({ last_seen: -1 })
      .limit(1)
      .toArray()
    const device = install[0]?.device
      ? { model: install[0].device.model ?? null, locale: install[0].device.locale ?? null }
      : null
    const lines = await mongoColl.events()
      .find(
        { player_id: uid, 'data.player_input': { $exists: true, $ne: '' } },
        { projection: { 'data.player_input': 1 } },
      )
      .sort({ created_at: 1 })
      .limit(LINES_PER_ACCOUNT)
      .toArray()
    out.push({
      user_id: row.user_id,
      name: row.name,
      country: row.country,
      device,
      first_at: row.first_at,
      lines: lines.map((event) => cutLine(String(event.data.player_input))),
    })
  }
  return out
}

/** The (version, approved-at, exact id-set) confirmation token, ten minutes. */
type Confirm = { version: string; approvedKey: string; idsKey: string; expires: number }
const pendingConfirms = new Map<string, Confirm>()

function idsKey(ids: readonly string[]): string {
  return [...ids].sort().join(',')
}

function issuePreviewConfirm(version: string, approvedAt: Date, ids: readonly string[]): string {
  const now = Date.now()
  for (const [token, entry] of pendingConfirms) {
    if (entry.expires <= now) pendingConfirms.delete(token)
  }
  const token = randomBytes(24).toString('base64url')
  pendingConfirms.set(token, {
    version,
    approvedKey: approvedAt.toISOString(),
    idsKey: idsKey(ids),
    expires: now + CONFIRM_TTL_MS,
  })
  return token
}

/** The preview, or 404/422 per the contract. */
export async function previewPublicVersion(version: string, body: unknown) {
  const input = (body ?? {}) as Record<string, unknown>
  const entry = await versionEntry(version)
  const approvedAt = parseApprovedAt(input.approved_at)
  const refusal = validateApprovedAt(approvedAt, entry.first_seen_at, new Date())
  if (refusal) throw new HttpError(422, refusal)

  const rows = await previewRows(version, approvedAt, entry.first_seen_at)
  const accounts = await enrich(rows.slice(0, PREVIEW_MAX))
  return {
    version,
    approved_at: approvedAt,
    accounts,
    confirm: issuePreviewConfirm(version, approvedAt, rows.map((row) => row.user_id)),
  }
}

/**
 * `POST /admin/releases/public/:version/flag`. Recomputes the preview, flags
 * only ids in **both** the recomputed set and `user_ids`, and records the
 * approval on the version entry. A stale or mismatched `confirm` is a 409.
 *
 * A second press flags nobody new (already-flagged ids fall out of the set), so
 * the count drops to zero and the approval time stays on the entry.
 */
export async function flagPublicVersion(version: string, body: unknown, adminUser: string) {
  const input = (body ?? {}) as Record<string, unknown>
  const entry = await versionEntry(version)
  const approvedAt = parseApprovedAt(input.approved_at)
  const confirm = input.confirm
  const userIds = input.user_ids
  if (typeof confirm !== 'string' || !confirm) throw new HttpError(409, 'Run the preview again.')
  if (!Array.isArray(userIds) || userIds.some((id) => typeof id !== 'string')) {
    throw new HttpError(400, 'Send the account ids to flag.')
  }

  const refusal = validateApprovedAt(approvedAt, entry.first_seen_at, new Date())
  if (refusal) throw new HttpError(409, 'That preview has changed. Run the preview again.')

  const rows = await previewRows(version, approvedAt, entry.first_seen_at)
  const recomputedIds = rows.map((row) => row.user_id)

  const pending = pendingConfirms.get(confirm)
  pendingConfirms.delete(confirm)
  const matches = pending
    && pending.expires > Date.now()
    && pending.version === version
    && pending.approvedKey === approvedAt.toISOString()
    && pending.idsKey === idsKey(recomputedIds)
  if (!matches) throw new HttpError(409, 'That preview has changed. Run the preview again.')

  const accepted = new Set(recomputedIds)
  const toFlag = [...new Set(userIds as string[])]
    .filter((id) => accepted.has(id))
    .map((id) => new ObjectId(id))
  const flagged = await flagReviewers(toFlag, 'unreleased_build', adminUser)

  // Record the approval even with zero accounts: "nothing to flag" is a real answer.
  await mongoColl.playPublic().updateOne(
    { _id: ANDROID, public_versions: { $elemMatch: { version } } },
    { $set: { 'public_versions.$[entry].approved_at': approvedAt, 'public_versions.$[entry].approved_by': adminUser, 'public_versions.$[entry].flagged': flagged } },
    { arrayFilters: [{ 'entry.version': version }] },
  )
  log.info('reviewer_detection.public_version_flagged', { version, approved_at: approvedAt.toISOString(), flagged })
  return { flagged }
}
