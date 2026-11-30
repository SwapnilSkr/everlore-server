import type { ObjectId } from 'mongodb'
import type { ProseHygieneIssue } from '../utils/prose-hygiene'
import type { CharacterCodexDelta } from '../services/character-codex.service'
import type { ChoiceOption, NarrativeBeatLedger } from '../../worker/lib/structured-output'
import type { ReplayWitness, TurnWitness } from '../utils/witness'
import type { TimeAnchorDoc } from './time.model'
import type { LocationAnchorDoc } from './location.model'
import type { SceneStateDoc } from './scene-state.model'

export type StateMutationOp = 'add' | 'subtract' | 'set'

export interface StateMutationDoc {
  op: StateMutationOp
  value: number
}

export type FlagMutationOp = 'set' | 'increment' | 'decrement'

export interface FlagMutationDoc {
  op: FlagMutationOp
  value?: unknown
}

export interface ReplayVariantProjection {
  /** Hash of everything the reading depended on; any change means read again. */
  key: string
  state_mutations: Record<string, StateMutationDoc>
  flag_mutations: Record<string, FlagMutationDoc>
  scene_tag: string
  location_anchor: WorldEventDoc['location_anchor'] | null
  /** Absent until the version's cards were read. */
  codex_deltas?: EventDataDoc['codex_deltas']
}

export interface ReplayVariantDoc {
  id: string
  narrative: string
  model_used: string
  created_at: Date
  /** System-generated replay, manual edit, imported baseline, etc. */
  source?: 'base' | 'replay' | 'edit' | string
  retrieval_profile?: {
    lore_top_k: number
    memory_top_k: number
    recent_event_window: number
  }
  prose_hygiene_issues?: ProseHygieneIssue[]
  /** Tap-to-play chips + scene presence derived from THIS variant's prose, so
   *  selecting a variant restores its own chips without re-running the extractor. */
  choices?: ChoiceOption[]
  present_characters?: string[]
  /** Non-verbatim continuity snapshot for this specific replay variant. */
  beat_ledger?: NarrativeBeatLedger
  /** The hidden English copy this variant was narrated beside (prose and its
   *  choices only; the player text is the event's own). Selecting the variant
   *  restores it (§7). */
  witness?: ReplayWitness
  /** Set when this variant's copy could not be made: selecting it retries once,
   *  and a second refusal leaves the turn in the same state (§7). */
  witness_status?: 'failed'
  /** What this version did to the story, kept so picking it again restores exactly
   *  that instead of reading the same prose a second time. Server only. */
  projection?: ReplayVariantProjection
  /** Backend-OWNED trackable mentions derived from THIS variant's prose, so
   *  browsing/committing a variant carries its own underline data without
   *  re-running the canon-gap classifier. Same shape as EventDataDoc. */
  trackable_mentions?: Array<{ key: string; display: string; tier: import('../../worker/lib/presence-gap-detector').MentionTier; evidence: string }>
}

/** One ledgered location change this turn — the rebuildable projection of the
 *  place graph, mirroring codex_deltas/relation_assertions. Each carries its
 *  authority source + confidence so a rebuild reconstructs the place exactly and a
 *  player-narrated place-fact can outrank a narrator one. See world-authority.ts. */
export interface LocationDeltaDoc {
  type: 'location_anchor' | 'location_fact' | 'location_state' | 'containment'
  /** The place name (anchor/containment) or the fact/state clause text. */
  name: string
  source: import('../utils/world-authority').WorldFactSource
  confidence: number
  sequence: number
}

/** This turn's time advance as an authority-tagged delta, the time twin of
 *  LocationDeltaDoc: records WHO drove the skip (player narration / narrator prose /
 *  continuation tick) + confidence, so the timeline is a rebuildable projection and a
 *  player-narrated skip can outrank a narrator one. The bare `time_advanced` string is
 *  kept for the existing calendar consumers. See world-authority.ts. */
export interface TimeDeltaDoc {
  /** The advance label fed to `advanceDays` ("three days", "the next morning"). */
  label: string
  source: import('../utils/world-authority').WorldFactSource
  confidence: number
  sequence: number
}

/** A short-lived, evidence-backed reading of how the player's words landed with
 * one present character. It is private narrator context, not a fact the prose
 * should diagnose or announce. Event-ledgered so rewinds remove it naturally. */
export type PlayerInteractionSignalKind =
  | 'warmth'
  | 'repair'
  | 'vulnerability'
  | 'flirtation'
  | 'teasing'
  | 'pointed_deflection'
  | 'hostility'
  | 'withdrawal'
  | 'boundary'
  | 'threat'

export interface PlayerInteractionSignalDoc {
  source: 'player'
  target_character_id: string
  target_name: string
  kind: PlayerInteractionSignalKind
  /** Exact contiguous excerpt from the player's submitted turn. */
  evidence: string
  confidence: number
  /** Inclusive sequence through which this cue may shape behavior. */
  expires_after_sequence: number
}

/** Explicit, witnessed change to an NPC's existence state. Names are ledgered
 * alongside ids because codex rebuilds mint fresh ids.
 *
 * `state` runs BOTH WAYS. It used to be the literal 'deceased', which meant the
 * ledger had no way to write down that someone came back — and stories bring
 * people back constantly. A body turns out to be someone else's, a wound was
 * survivable, the player writes *Marn coughs and sits up*. Because the record
 * could only say "died", a mistake was permanent, and because a mistake was
 * permanent the detector had to be so cautious it caught almost nothing. The
 * one-way door and the missed deaths were the same defect.
 *
 * `source` says who established it, because they do not carry equal weight:
 *
 *   'player'    the player authored it inside *asterisks*. Canon. Never
 *               second-guessed — it is their story and their pen.
 *   'narration' the narrator wrote it. Must survive the citation checks.
 */
export interface CharacterLifecycleDeltaDoc {
  name: string
  name_normalized: string
  state: 'deceased' | 'alive'
  evidence: string
  sequence: number
  source?: 'player' | 'narration'
}

export interface EventDataDoc {
  /** Group direct thread. Internal; absent means the group thread. */
  dm_with?: string
  origin?: import('../services/group-chat/types').GroupOrigin
  /** Internal line-keyed state; public projection attaches only the contracted fields. */
  group_selfies?: Record<string, import('../services/group-chat/types').GroupSelfie>
  lines?: import('../services/group-chat/types').GroupLine[]
  /** Old rows only (before 2026-11-29): the retired check found an adult reply wasn't explicit. Never sent to the player. */
  tame?: boolean
  /** Group adult turn: how many lines the after-reply check removed for naming anatomy. Never sent to the player. */
  crossed_lines?: number
  /** Up to three things the player could say next, in their own voice. Only the newest event of a thread sends them. */
  reply_ideas?: string[]
  scene_members?: string[]
  /** Old rows only, as `tame`. */
  tame_members?: string[]
  player_action?: true
  group_state_after?: import('../services/group-chat/types').GroupState
  player_input: string
  /** Spoken dialogue outside narration markers. */
  player_spoken_input?: string
  /** Canonical narration/action facts authored inside *...* or **...**. */
  player_narration_facts?: string[]
  /** The hidden English copy of a non-English turn (§4). `ai_response` and
   *  `player_input` above stay native; readers that decide what happened use
   *  `witnessOf(event)` on a story turn, `groupWitnessOf(event)` on a group one.
   *  A group turn carries `{ lang, player_input, lines }` instead of prose
   *  (`group-reply-language.md` §7). */
  witness?: TurnWitness | import('../utils/witness').GroupWitness
  /** Set when the witness could not be made: extractors read native, as before. */
  witness_status?: 'failed'
  /** Private, temporary behavioral residue from the player's input. */
  interaction_signals?: PlayerInteractionSignalDoc[]
  character_lifecycle_deltas?: CharacterLifecycleDeltaDoc[]
  /** Structured, player-confirmed command that drove this turn, when any. */
  world_action?: import('../utils/world-action').PlayerWorldAction
  spoken_lines?: import('./media.model').SpokenLine[]
  media_revision?: string
  voice_attribution?: { status: 'processing' | 'done'; claimed_at: Date }
  ai_response: string
  /** Compact semantic record of the prior beat; safe for the next-turn prompt. */
  beat_ledger?: NarrativeBeatLedger
  /** Suggested next moves (tap-to-play chips) derived in the metadata pass.
   *  `send` is the formatted player input dispatched on tap (act = *narration*,
   *  say = spoken aloud); `label` is the chip caption shown to the player. */
  choices?: Array<{ label: string; kind: 'act' | 'say'; send: string }>
  /** Story landmark crossed this turn (brass-seal moment), when one occurred. */
  milestone?: string | null
  /** In-story time that passed this turn (e.g. "several days") — set on an
   *  explicit calendar_tick AND on any turn whose prose narrates a time skip
   *  (travel, "weeks later"). Advances the day-level calendar. */
  time_advanced?: string
  /** Present on `type: 'travel'` turns — where the protagonist moved between
   *  two concrete places this turn (denormalized names for cheap rendering). */
  travel?: { from: string; to: string }
  /** Open-thread text that seeded this turn's beat, when fate came knocking. */
  fate_thread?: string
  /** Characters present in the scene at the end of this turn (scene-aware bond
   *  actions: approach vs. seek out). Empty/absent when the viewpoint is alone. */
  present_characters?: string[]
  /** Backend-OWNED trackable mentions: people the prose surfaced this turn that
   *  weren't already present/carded, each with a confidence tier. The frontend
   *  renders these instead of running its own canon-gap detection. Confirmed +
   *  probable are auto-added to present_characters and stubbed; mentioned_only are
   *  surfaced for the player to optionally track. */
  trackable_mentions?: Array<{ key: string; display: string; tier: import('../../worker/lib/presence-gap-detector').MentionTier; evidence: string }>
  /** Character-codex deltas applied THIS turn (post-guard). Ledgered like
   *  state_mutations so the codex is an exact rebuildable projection: on rewind
   *  the surviving deltas are replayed deterministically, so no fact or meter
   *  from a removed turn can ever linger. Absent on pre-ledger (legacy) turns. */
  codex_deltas?: CharacterCodexDelta[]
  /** SCENE STATE at the END of this turn — the authoritative present moment
   *  (who is physically here, what physical configuration holds). Stored per
   *  event so it is a rebuildable, rewind-safe projection like the others. */
  scene_state?: SceneStateDoc
  /** Durable projection lifecycle for post-stream codex/relationship work. */
  codex_projection_status?: 'pending' | 'processing' | 'completed' | 'failed'
  codex_projection_claimed_at?: Date
  codex_projection_completed_at?: Date
  /** Per-step ms plus total. Batched turns also carry numeric batch_size and
   * batch_leader_sequence; those two metadata values are not elapsed times. */
  codex_projection_ms?: Record<string, number>
  /** Internal ready-to-project inputs; retained per turn for cross-worker tails. */
  codex_projection_context?: {
    player_input: string
    player_self_name?: string
    anomalies: Pick<import('../../worker/lib/projection-anomaly-detector').AnomalyInput,
      'stubNames' | 'droppedChoices' | 'locationAnchorName' | 'witnessLocationName' | 'excludeNames'>
    signals: Omit<import('../../worker/lib/signal-ledger').SignalLedgerInput, 'kinship' | 'missCandidates'>
  }
  /** Number dropped by this turn's batch, repeated on its members for diagnosis. */
  codex_projection_dropped_unattributable?: number
  codex_projection_error?: string
  /** Failed repair attempts. At CHARACTER_PROJECTION_MAX_ATTEMPTS the status
   *  becomes 'failed' so a deterministic error stops being retried forever. */
  codex_projection_attempts?: number
  /** A replay replaced this turn's prose and its old card effects are not taken
   *  out yet. Cleared by the refold; a repair that finds it refolds first. */
  codex_refold?: true
  /** This turn's location changes, ledgered with authority for an exact rebuild of
   *  the place graph (anchor + containment + state + enduring facts). */
  location_deltas?: LocationDeltaDoc[]
  /** This turn's time advance, authority-tagged for a rebuildable timeline (parallel
   *  to location_deltas). Present only when time actually advanced. */
  time_delta?: TimeDeltaDoc
  replay_variants?: ReplayVariantDoc[]
  selected_replay_index?: number
  state_mutations: Record<string, StateMutationDoc>
  flag_mutations: Record<string, FlagMutationDoc>
  model_used: string
  tokens_in: number
  tokens_out: number
  prose_hygiene_issues?: ProseHygieneIssue[]
}

export interface EventEditHistoryEntry {
  previous_data: EventDataDoc
  edited_at: Date
}

/**
 * events — chronological narration turns (events collection).
 */
export interface WorldEventDoc {
  _id: ObjectId
  instance_id: ObjectId
  player_id: ObjectId
  sequence: number
  type: 'intimate' | 'narration' | 'calendar_tick' | 'travel' | string
  data: EventDataDoc
  is_user_edited: boolean
  edit_history: EventEditHistoryEntry[]
  scene_tag: string
  /** Set only for a verified current-turn sexual-intent signal. Read by
   *  scoreScene momentum to route the NEXT turn explicit. */
  nsfw_intent?: boolean
  /** Provenance for nsfw_intent. Rows written before this field are deliberately
   *  not trusted as routing momentum, because legacy routing could mark profanity
   *  as sexual intent. */
  nsfw_intent_source?: 'direct_explicit' | 'intent_judge'
  /** Story-time anchor: sequence time, real time, calendar date, and timeline branch. */
  time_anchor?: TimeAnchorDoc
  /** End-of-turn place anchor, when known. */
  location_anchor?: LocationAnchorDoc | null
  created_at: Date
  updated_at?: Date
}
