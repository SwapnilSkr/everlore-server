import type { ObjectId } from 'mongodb'

/**
 * `account_builds` — when the server first saw an account on an app version
 * (`everlore-docs/phases/reviewer-detection.md`, "Data").
 *
 * One row per (account, version). `_id` is `<user_id>:<version>` and the write is
 * `$setOnInsert` only, so `first_at` is the server's clock — never a phone's —
 * and a version a reviewer installed before approval keeps the moment it was
 * first seen. The approval-time preview reads a version's rows before a typed
 * "Released on" time; the repeated-line store never touches this.
 */
export interface AccountBuildDoc {
  /** `<user_id>:<version>`, so a second sighting is a no-op. */
  _id: string
  user_id: ObjectId
  version: string
  build: number
  /** Server clock: the first time this account was seen on this version. */
  first_at: Date
}

/**
 * `play_public` — what the public Play store page has shown
 * (`everlore-docs/phases/reviewer-detection.md`, "Store page" and "Data").
 *
 * Own document, never the `app_release` singleton: `app_release` is empty on
 * prod, and writing public fields into it would create the release doc the
 * update reminder reads. One row, at `_id: 'android'`.
 */
export interface PlayPublicDoc {
  _id: 'android'
  /** The last version parsed from the public store page. */
  public_version?: string
  /** When `public_version` was last fetched and parsed successfully. */
  public_checked_at?: Date
  /** The first failed fetch or parse since a success; unset on the next success. */
  public_failing_since?: Date
  /** Every version the store page has shown, with its approval when entered. */
  public_versions?: PublicVersionEntry[]
}

/**
 * One version the public store page has shown. Appended the first time a new
 * `public_version` is seen, so the approval-time preview knows when the server
 * first saw it public.
 */
export interface PublicVersionEntry {
  version: string
  /** Server clock: the first time this version was parsed from the store page. */
  first_seen_at: Date
  /** Play Console's "Released on", entered by the owner. */
  approved_at?: Date
  approved_by?: string
  /** Last approval-reminder email sent for this version (server clock). */
  reminded_at?: Date
  /** Accounts flagged from this version's preview. */
  flagged?: number
}

export type ReviewerLineAlertStatus = 'open' | 'flagged' | 'dismissed'

/**
 * `reviewer_line_alerts` — a player sent a whole line a flagged reviewer sent
 * (`everlore-docs/phases/reviewer-detection.md`, "Repeated-line alert").
 *
 * Insert-once, keyed by account and line, and never an automatic flag: it is an
 * alert for the owner to look at, and only their one click writes a flag (I1).
 * Matching is exact equality after normalization, never a word test (I6).
 */
export interface ReviewerLineAlertDoc {
  /** `<user_id>:<sha1 of the normalized line>`, so one alert per account per line. */
  _id: string
  user_id: ObjectId
  /** The normalized line the player sent. */
  line: string
  /** sha1 hex of `line`; indexed so "how many other accounts sent this" is a tiny read. */
  line_hash: string
  /** The flagged reviewer whose line it matches. */
  reviewer_user_id: ObjectId
  event_id: ObjectId
  /** When the line was sent (the event's own `created_at`). */
  at: Date
  status: ReviewerLineAlertStatus
  decided_by?: string
  decided_at?: Date
}
