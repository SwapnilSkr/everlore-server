/**
 * Whether an account may ever get an adult turn, picture or voice.
 *
 * The player's own toggle is not enough: a Play review account never gets
 * adult content, whatever its toggle or a story's mode says (owner,
 * 2026-11-29, after Play rejected 1.0.15 over a reviewer's adult group line).
 * The flag is sticky and written by `reviewer-accounts`, so this is a read of
 * stored fields and never a guess from a name.
 *
 * Every non-admin read of `preferences.nsfw_enabled` goes through here, and
 * `scripts/reviewer-adult-audit.ts` fails on one that doesn't.
 */
export type AdultConsentRow = {
  reviewer?: unknown
  preferences?: { nsfw_enabled?: unknown } | null
} | null | undefined

/** What a read must project for {@link adultAllowed} to see both fields. */
export const ADULT_CONSENT_PROJECTION = { 'preferences.nsfw_enabled': 1, reviewer: 1 } as const

export function adultAllowed(row: AdultConsentRow): boolean {
  return row?.preferences?.nsfw_enabled === true && row.reviewer !== true
}
