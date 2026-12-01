import type { ObjectId } from 'mongodb'

export type UserTier = 'free' | 'premium' | 'creator'
export type UserAccountStatus = 'active' | 'banned'

/** The newest app version an account used, as the unreleased-build gate reads it. */
export interface ClientNewest {
  version: string
  build: number
  /** When the server last recorded it; older than 7 days means it may be replaced. */
  at: Date
}

export type PlayerGender = 'male' | 'female' | 'non_binary'

export interface UserPreferences {
  group_notifications?: boolean
  nsfw_enabled: boolean
  preferred_model: string
  theme: string
  narration_length: 'detailed' | string
  auto_memory_curation: boolean
  /** Display name chosen during post-auth onboarding. */
  player_name?: string
  /** Optional gender from onboarding; unset when skipped (neutral avatar). */
  gender?: PlayerGender
  /** Genre taste from onboarding (narrative_style keys); biases discovery. */
  interests?: string[]
  /**
   * Guide arcs this account has already been shown, keyed by flow id.
   *
   * The account is the source of truth: it survives reinstalls, follows the
   * player between devices, and is the only place the onboarding funnel can be
   * measured. Clients keep a device cache but reconcile against this.
   */
  guide_progress?: Record<string, GuideFlowProgress>
  /** Player asked the guide to stay quiet. Honoured on every device. */
  guide_opt_out?: boolean
  /** Last reply language chosen in a save's setting; `'en'` is stored too. */
  reply_language?: string
  /** Last language one of the player's saves settled in by writing (`'en'` too). */
  reply_language_written?: string
}

/** Where a player stands with one guide arc. */
export interface GuideFlowProgress {
  /**
   * Flow version the player actually saw. Bumping a flow's version in the app
   * replays that one arc — once — for everybody.
   */
  version: number
  /** Last beat reached, for resume and for drop-off analysis. */
  step: number
  /**
   * `seen` is written when an arc starts, not when it ends, so a crash or a
   * force-quit mid-arc can never cause it to run again.
   */
  status: 'seen' | 'skipped' | 'done'
  /** ISO timestamp of the last change. */
  at: string
}

/**
 * users — one document per account (password, Google, and/or phone).
 */
export interface UserDoc {
  _id: ObjectId
  guest?: boolean
  guest_started_at?: Date
  signed_up_at?: Date
  install_id?: string
  guest_turns?: number
  guest_merge_target?: ObjectId
  guest_purging?: boolean
  email?: string
  phone?: string
  username: string
  password_hash: string
  tier: UserTier
  /** Administrative override. When present it wins over a Play entitlement. */
  admin_tier_override?: UserTier | null
  /**
   * Per-account billing limits. Any absent key falls through to the
   * administrator's tier default, so one tester can be lifted without moving
   * everyone who shares their tier.
   */
  billing_overrides?: { monthly_ink?: number; daily_story_safety_cap?: number }
  account_status?: UserAccountStatus
  banned_at?: Date
  ban_reason?: string
  providers: string[]
  google_sub?: string
  /**
   * Firebase's account id, recorded from the ID token at sign-in.
   *
   * Identity still keys on [google_sub] — that is what survived the move to
   * Firebase Auth and what existing rows already carry. This is kept alongside
   * it so an account can be found from the Firebase console, and so a future
   * provider (Apple, needed for the App Store once social sign-in ships) has
   * something to hang off.
   */
  firebase_uid?: string
  age_confirmed_at?: Date
  preferences: UserPreferences
  token_balance: number
  /**
   * Creators this account has blocked. Their published worlds disappear from
   * this player's discovery and search results.
   *
   * Blocking is one-directional and private: the blocked creator is never told,
   * and nothing about their account changes. Held on the blocker's document so
   * the check is a single already-loaded array rather than a second query.
   */
  blocked_user_ids?: ObjectId[]
  /** Individual worlds hidden by this player, without blocking the creator. */
  blocked_template_ids?: ObjectId[]
  group_notification_usage?: { day: string; sent: number; calls: number }
  /**
   * Google Play's review and pre-launch test accounts. They keep every feature
   * but are not players, so the console's player numbers leave them out unless
   * an operator asks for them. Absent means a normal player — never `false`.
   *
   * The flag is sticky: nothing in the codebase removes it.
   */
  reviewer?: true
  /**
   * Why the account is a reviewer's. `unreleased_build` and `manual` come from
   * reviewer detection (`everlore-docs/phases/reviewer-detection.md`): an owner-
   * confirmed flag from the approval-time preview or a repeated-line alert.
   */
  reviewer_reason?: 'review_phone' | 'number_name' | 'unreleased_build' | 'manual'
  reviewer_at?: Date
  /**
   * The team's own accounts: the owner's logins, the official account and test
   * phones (`everlore-docs/phases/admin-insights.md`, "Contract, part 2b").
   * They are left out of player numbers exactly as review accounts are, and
   * carry the reason a rule (or an operator) gave. Absent means a player —
   * every key here is omitted when it does not apply, never written as null.
   *
   * `internal_override: 'off'` is the operator's veto: the sweep never tags
   * that account again. Turning it on by hand records `manual` unless a rule
   * already set a reason, which a later sweep keeps.
   */
  internal?: true
  internal_reason?: 'owner' | 'official' | 'test_phone' | 'manual'
  internal_at?: Date
  internal_override?: 'on' | 'off'
  /**
   * A country guessed from a signal other than the connection, for players seen
   * before country capture existed. Never overwrites `country`: the console
   * reads `country ?? country_hint.code`. `phone` is the region of the stored
   * number, `locale` the region of the latest session's device locale.
   */
  country_hint?: { code: string; source: 'locale' | 'phone' }
  /** UTC day the hint pass last looked at this account; keeps it once a day. */
  country_hint_day?: string
  /**
   * The newest app version this account used in the last 7 days
   * (`everlore-docs/phases/reviewer-detection.md`, "Data"). Written only by the
   * server, from the `X-Everlore-Version`/`X-Everlore-Build` request headers and
   * from telemetry batches, and read by the unreleased-build gate. Absent when
   * never seen on a valid version — never written as `null`.
   */
  client_newest?: ClientNewest
  last_active_at?: Date
  /**
   * ISO 3166-1 alpha-2 country the player was last seen from, derived offline
   * from the connection address. Refreshed at most once a UTC day; `country_day`
   * is the day of that write and exists to make the once-a-day check cheap.
   * Absent when no country has ever been known.
   */
  country?: string
  country_day?: string
  /** The first country ever known for this account. Set once, never rewritten. */
  signup_country?: string
  created_at: Date
  updated_at: Date
}

/** Document shape before Mongo assigns `_id` on insert. */
export type UserInsertDoc = Omit<UserDoc, '_id'>
