import { gated } from '../services/reviewer-detection/gate'
import { currentPublicVersion } from '../services/reviewer-detection/public-version'
import type { ClientNewest } from '../models/user.model'

/**
 * Whether an account may ever get an adult turn, picture or voice.
 *
 * Two independent rules close it, and this is the single read every call site
 * uses (`scripts/reviewer-adult-audit.ts` fails on one that doesn't):
 *
 *  - **The reviewer flag.** A Play review account never gets adult content,
 *    whatever its toggle or a story's mode says (owner, 2026-11-29, after Play
 *    rejected 1.0.15 over a reviewer's adult group line). The flag is sticky and
 *    written by `reviewer-accounts`, so this is a read of stored fields.
 *  - **The unreleased-build gate** (`everlore-docs/phases/reviewer-detection.md`).
 *    A request from an app version newer than the one on the public store page
 *    gets no adult content — only a reviewer or tester can have that build. It
 *    writes nothing and lifts the moment the page catches up, and an unknown
 *    public version means no gate at all.
 *
 * Every non-admin read of `preferences.nsfw_enabled` goes through here.
 */
export type AdultConsentRow = {
  reviewer?: unknown
  preferences?: { nsfw_enabled?: unknown } | null
  /** Newest app version this account used; the gate reads its version. */
  client_newest?: Partial<ClientNewest> | null
  /** The team's own accounts are exempt from the build gate. */
  internal?: unknown
} | null | undefined

/**
 * What a read must project for {@link adultAllowed} to see every field it
 * decides on: the toggle, the reviewer flag, the newest build, and the team
 * exemption. `scripts/reviewer-adult-audit.ts` fails on a projection missing one.
 */
export const ADULT_CONSENT_PROJECTION = {
  'preferences.nsfw_enabled': 1,
  reviewer: 1,
  client_newest: 1,
  internal: 1,
} as const

export function adultAllowed(row: AdultConsentRow): boolean {
  if (row?.preferences?.nsfw_enabled !== true) return false
  return !gated(row, currentPublicVersion())
}
