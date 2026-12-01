import type { ObjectId } from 'mongodb'
import { mongoColl } from '../../config/mongo'
import { resetReviewerScopeCache, type ReviewerReason } from '../reviewer-accounts'

/**
 * The one write that flags an account a reviewer, shared by the approval-time
 * preview and the repeated-line alert (`everlore-docs/phases/reviewer-detection.md`,
 * "Admin API" and "Repeated-line alert").
 *
 * The fields are the sweep's own (`reviewerSweepUpdate`): `reviewer: true`, a
 * reason, the first `reviewer_at`, and the adult toggle off with the flag. The
 * filter is the same guard: an already-flagged or internal account is never
 * touched, whatever a stale request asks for (I1, I4).
 *
 * Only ever called from an admin request. Nothing here runs on its own.
 */
export async function flagReviewers(
  userIds: readonly ObjectId[],
  reason: ReviewerReason,
  by: string,
  now: Date = new Date(),
): Promise<number> {
  if (userIds.length === 0) return 0
  const result = await mongoColl.users().updateMany(
    { _id: { $in: [...userIds] }, reviewer: { $ne: true }, internal: { $ne: true } },
    {
      $set: {
        reviewer: true,
        reviewer_reason: reason,
        reviewer_at: now,
        'preferences.nsfw_enabled': false,
      },
    },
  )
  if (result.modifiedCount > 0) resetReviewerScopeCache()
  return result.modifiedCount
}
