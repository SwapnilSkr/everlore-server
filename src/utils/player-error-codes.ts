/**
 * The server error codes a player acts on, carried as `details.code` on the
 * `HttpError` (and as `reason` on the socket). The app words each one itself in
 * Portuguese and Spanish (`lib/core/errors/error_codes.dart`); every other error
 * falls back to the screen's own line there. Add a code here and there together.
 */
export const PLAYER_ERROR_CODES = [
  'story_busy', 'try_shortly', 'voices_resting', 'painter_resting', 'world_limit', 'group_needs_faces',
  'group_lines_refused', 'names_must_differ', 'world_changed', 'image_invalid', 'report_needs_detail',
  'report_too_long', 'action_length', 'line_quiet', 'moment_unseen', 'purchase_other_account',
  'line_minor', 'line_family', 'picture_minor', 'picture_family',
] as const

export type PlayerErrorCode = typeof PLAYER_ERROR_CODES[number]
