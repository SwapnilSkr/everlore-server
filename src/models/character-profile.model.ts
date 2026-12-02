import type { ObjectId } from 'mongodb'
import type { RelationshipState } from '../utils/relationship-baseline'

/** How the canonical label identifies this person in-world. This is authored
 * identity metadata, never guessed from a hard-coded vocabulary at narration
 * time. */
export type CharacterIdentityKind = 'proper_name' | 'epithet' | 'role_label' | 'kinship_label'
/** Explicit character existence state. Omitted legacy cards are alive. */
export type CharacterLifeState = 'alive' | 'deceased'

/**
 * Structured relationship meters toward the player (0-100). Trust/affection
 * start neutral (50); fear/rivalry start absent (0). Mutated only through
 * clamped per-turn deltas — never set directly by the model.
 */
export interface RelationshipMeters {
  trust: number
  affection: number
  fear: number
  rivalry: number
}

export type RelationshipMeterKey = keyof RelationshipMeters

/** An evidence-backed, replayable reason why one bond meter moved. */
export interface RelationshipMoment {
  meter: RelationshipMeterKey
  delta: number
  /** Exact short wording from the turn; never an invented interpretation. */
  evidence: string
  sequence: number
}

/** An atomic, evidence-backed emotional truth about a character's bond toward
 * the player. These facts are the durable record; the short bond summary is a
 * deterministic projection so later model output cannot flatten history. */
export interface RelationshipFact {
  statement: string
  evidence: string
  tags?: string[]
  sequence: number
  status: 'active' | 'retired'
}

/** A validated, player-facing conversation affordance derived from a character's
 * current state. This is display metadata only; mutable_state remains the
 * canonical continuity record used by prompts and projections. */
export interface CharacterInteractionHint {
  label: string
  draft: string
  source_state: string
}

/**
 * characters — emergent NPC codex entries that become canonical constraints.
 */
export interface CharacterProfileDoc {
  _id: ObjectId
  instance_id: ObjectId
  player_id: ObjectId
  canonical_name: string
  name_normalized: string
  aliases: string[]
  /** Optional for cards created before identity metadata was introduced. */
  identity_kind?: CharacterIdentityKind
  /**
   * Disambiguator for people the story identifies only by a LABEL ("the rider").
   * A proper name is its own identity, so a named card leaves this null and the
   * unique key reduces to exactly what it was before this field existed — which
   * is why no existing row needs migrating.
   *
   * Two different riders get two scopes and therefore two cards, two entities
   * and two bonds. Written by the extractor into the ledgered delta, never
   * inferred at read time, so a rewind replays the same split deterministically.
   */
  identity_scope?: string
  /**
   * Labels this person USED to be known by, kept for display and recall but
   * deliberately NOT resolvable. Once "the rider" is revealed as Aldric, that
   * bare label must stop capturing every later rider in the world.
   */
  former_labels?: string[]
  /** Ledger-projected; deceased cards cannot re-enter normal scene presence. */
  life_state?: CharacterLifeState
  life_state_sequence?: number
  /** The sentence this was decided from, so the player can see the reasoning
   *  and disagree with it. A death that happens invisibly is a death nobody
   *  catches — the last wrong one hid for thirty turns. */
  life_state_evidence?: string
  /** 'player' when the player authored it inside *asterisks* (canon, never
   *  re-litigated), 'narration' when the story established it. */
  life_state_source?: 'player' | 'narration'
  voice?: import('./media.model').CharacterVoice
  voice_traits?: import('./media.model').VoiceTraits
  /** The grammatical gender the story uses for this person, asked once by the archive fill; 'unknown' is re-asked only after more turns. */
  display_gender?: 'male' | 'female' | 'non_binary' | 'unknown'
  /** The card's `last_seen_sequence` when `display_gender` was stored, so 'unknown' is re-asked after five more turns. */
  display_gender_seq?: number
  last_spoken_at?: Date
  role?: string
  appearance?: string
  /** The look the portrait was painted from. A portrait behind this version
   * is out of date: repainted on the next tap that needs the face, never alone. */
  appearance_version?: number
  /** The face itself. Lives on the save's card for play-born characters. */
  portrait?: import('./media.model').PortraitRef
  persona?: string
  immutable_facts: string[]
  mutable_state: string[]
  /** Optional for backwards-compatible existing cards. */
  interaction_hints?: CharacterInteractionHint[]
  disposition_to_player: string
  hidden_thought: string
  /** Gamified relationship ledger; absent until the first meter-moving turn. */
  relationship?: RelationshipMeters
  /** Human-readable, evidence-backed meaning of the bond; deliberately open-ended. */
  relationship_state?: RelationshipState
  /** Append/retire journal behind relationship_state. */
  relationship_facts?: RelationshipFact[]
  /** Recent evidence-backed shifts; makes the displayed bond inspectable. */
  relationship_moments?: RelationshipMoment[]
  /** 1:1 link to this card's entity-graph node (lazily backfilled). */
  entity_id?: ObjectId
  /** True for the world's main sentient persona (the character the player talks
   *  TO in a sentient world). Pins them to the top of the roster and excludes
   *  them from the redundant NPC-codex prompt injection. */
  is_protagonist?: boolean
  first_seen_sequence: number
  last_seen_sequence: number
  mention_count: number
  created_at: Date
  updated_at: Date
}
