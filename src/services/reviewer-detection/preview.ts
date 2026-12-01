/**
 * The approval-time preview, pure (`everlore-docs/phases/reviewer-detection.md`,
 * "Admin API", `POST /admin/releases/public/:version/preview`, and I3, I4).
 *
 * The owner types Play Console's "Released on" time; the server shows every
 * account that used that version **before** then. The one dangerous mistake is
 * typing a time that is too late — it would sweep a real player who happened to
 * install the public build after approval — so that is refused outright (I3).
 *
 * Account rows here already carry the fields from `users`: the pure part only
 * filters, sorts and caps. The Mongo wrapper reads the joins.
 */

/** One account first seen on a version, as the preview shows it. */
export type PreviewAccount = {
  user_id: string
  name: string
  country: string | null
  device: { model: string | null; locale: string | null } | null
  first_at: Date
  lines: string[]
}

/** A `account_builds` row joined with the account's own flags. */
export type PreviewRow = PreviewAccount & {
  version: string
  internal?: boolean
  reviewer?: boolean
}

/** The contract's own ceiling on one preview. */
export const PREVIEW_MAX = 200

/** How far before `first_seen_at` an approval time may plausibly fall. */
const MAX_DAYS_BEFORE = 60

/**
 * The accounts to show: those first seen on this version strictly before
 * `approvedAt`, never internal and never already flagged (I4), oldest first, at
 * most {@link PREVIEW_MAX}.
 */
export function selectPreview<T extends PreviewRow>(
  rows: readonly T[],
  approvedAt: Date,
  firstSeenAt: Date,
): T[] {
  return rows
    // Before approval, and never after the server first saw the version itself
    // public: the approval time is at or before that, so the second bound only
    // drops a row the first would already have (a defensive tie).
    .filter((row) => row.first_at.getTime() < approvedAt.getTime())
    .filter((row) => row.first_at.getTime() <= firstSeenAt.getTime())
    // I4: a team account is never listed, and a flagged one is not flagged twice.
    .filter((row) => row.internal !== true && row.reviewer !== true)
    .sort((left, right) => left.first_at.getTime() - right.first_at.getTime())
    .slice(0, PREVIEW_MAX)
}

/**
 * Why an approval time is refused, or null when it is acceptable.
 *
 * Refused when it is in the future, after the server first saw that version
 * public (I3), or more than 60 days before it. `firstSeenAt` is the server's
 * clock from `public_versions`, never a client's.
 */
export function validateApprovedAt(approvedAt: Date, firstSeenAt: Date, now: Date): string | null {
  if (Number.isNaN(approvedAt.getTime())) return 'Enter the time Play Console shows on the release.'
  if (approvedAt.getTime() > now.getTime()) return 'That time is in the future.'
  if (approvedAt.getTime() > firstSeenAt.getTime()) {
    return 'That time is after the server first saw this version public. Enter the time Play Console shows.'
  }
  if (approvedAt.getTime() < firstSeenAt.getTime() - MAX_DAYS_BEFORE * 86_400_000) {
    return `That time is more than ${MAX_DAYS_BEFORE} days before this version appeared.`
  }
  return null
}
