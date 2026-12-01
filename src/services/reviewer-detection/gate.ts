/**
 * The pure half of the unreleased-build gate (`everlore-docs/phases/reviewer-
 * detection.md`, "The gate" and I2, I5).
 *
 * A Play reviewer installs a build before Google has made it public, so a
 * request from an app version newer than the version on the public store page
 * can only come from a reviewer, a tester or a robot. Such a request gets no
 * adult content — but nothing about the account is written, so a real player
 * who somehow sits ahead of the store page just has the toggle ignored for that
 * request until the page catches up (I1, I2).
 *
 * Version names are compared part by part, numerically: `1.0.10 > 1.0.9`. That
 * is a deliberate exception to "builds, never version strings" — the store page
 * shows only the name, never a build number (I5).
 *
 * No Mongo here: the audit loads this module with `--no-env-file` and never
 * touches a database.
 */

import type { ClientNewest } from '../../models/user.model'

export type { ClientNewest }

export type GateRow = {
  reviewer?: unknown
  internal?: unknown
  client_newest?: Partial<ClientNewest> | null
} | null | undefined

const VERSION_PARTS = /^\d+\.\d+\.\d+$/

function partsOf(version: string): number[] | null {
  if (!VERSION_PARTS.test(version)) return null
  return version.split('.').map((part) => Number(part))
}

/**
 * −1, 0 or 1 for `left` below, equal to or above `right`, compared part by
 * part. A string that is not `d.d.d` sorts below everything, so an unparseable
 * version can never look "newer than public".
 */
export function compareVersions(left: string, right: string): -1 | 0 | 1 {
  const a = partsOf(left)
  const b = partsOf(right)
  if (!a || !b) {
    if (!a && !b) return 0
    return a ? 1 : -1
  }
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

/**
 * Whether an account may get adult content for this request. Synchronous and
 * unchanged in name: it is the single read every call site uses.
 *
 * - `publicVersion` unknown (null/undefined, or not `d.d.d`) ⇒ no gate (I2).
 * - `row.internal === true` ⇒ never gated by the build rule (I4).
 * - `row.reviewer === true` ⇒ still gated: a reviewer never reaches adult.
 * - `cur_version` newer than public ⇒ gated (I2). Equal or older is not.
 */
export function gated(row: GateRow, publicVersion: string | null | undefined): boolean {
  // The reviewer flag comes first: an account that is both flagged and a team
  // account (the review phone can be both) still never reaches adult content.
  if (row?.reviewer === true) return true
  if (row?.internal === true) return false
  if (!publicVersion || !partsOf(publicVersion)) return false
  const current = row?.client_newest?.version
  if (typeof current !== 'string' || !partsOf(current)) return false
  return compareVersions(current, publicVersion) > 0
}
