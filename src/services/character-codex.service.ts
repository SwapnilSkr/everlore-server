import { ObjectId } from 'mongodb'
import { mongoColl } from '../config/mongo'
import type {
  CharacterInteractionHint,
  CharacterIdentityKind,
  CharacterProfileDoc,
  RelationshipFact,
  RelationshipMoment,
  RelationshipMeters,
} from '../models/character-profile.model'
import type { CharacterLifecycleDeltaDoc } from '../models/world-event.model'
import { idString, parseObjectId } from '../utils/mongo-id'
import { HttpError } from '../utils/http-error'
import type { WorldFactSource } from '../utils/world-authority'
import { isAbstractNonPersonTerm, isLabelLike } from '../utils/person-identity'
import { effectiveReplyLanguage } from '../utils/reply-language'
import { isTurnEvidence } from './media/detection'
import {
  relationshipBaseline,
  type RelationshipInitialization,
  type RelationshipState,
} from '../utils/relationship-baseline'

const characters = () => mongoColl.characters()

export type RelationshipDeltas = Partial<RelationshipMeters>
export type RelationshipEvidence = Partial<Record<keyof RelationshipMeters, string>>
export type RelationshipFactDraft = Pick<RelationshipFact, 'statement' | 'evidence' | 'tags'>

/** Extractor-only shape. The server materializes the character name and action
 * markers, so the client never needs to infer UI wording from mutable_state. */
export type InteractionHintDraft = {
  label_template: string
  question: string
  source_state: string
}

export type CharacterCodexDelta = {
  name: string
  identity_kind?: CharacterIdentityKind
  /** Label disambiguator, decided at extraction time and carried in the ledger so
   *  replay reproduces the same identity split. Null/absent for proper names. */
  identity_scope?: string
  aliases?: string[]
  resolved_name?: string
  role?: string
  appearance?: string
  /** Quoted sentence from this turn evidencing a LASTING look change (face,
   * hair, build, permanent marks). Clothes, dirt and blood are passing and
   * never belong here. Stamped `appearance_evidence_verified` by the live path
   * after the structural check; the extractor must never set the flag. */
  appearance_evidence?: string
  appearance_evidence_verified?: boolean
  persona?: string
  immutable_facts?: string[]
  mutable_state?: string[]
  interaction_hints?: InteractionHintDraft[]
  /** Existing current-state items this turn made false/obsolete; removed on merge. */
  retire_state?: string[]
  disposition_to_player?: string
  hidden_thought?: string
  /** Per-turn meter shifts toward the player (already clamped to ±10 on parse). */
  relationship_deltas?: RelationshipDeltas
  /** Exact evidence from this turn for each proposed meter movement. */
  relationship_evidence?: RelationshipEvidence
  /** Evidence-backed starting profile; accepted only while no meter state exists. */
  relationship_initialization?: RelationshipInitialization
  /** Evidence-backed, open-ended meaning of the player bond. */
  relationship_state?: RelationshipState
  /** Atomic additions and exact retirements for the bond-fact journal. */
  relationship_fact_additions?: RelationshipFactDraft[]
  relationship_fact_retire?: string[]
  is_protagonist?: boolean
  /** Typed kinship/relation ties asserted THIS turn between two people (or the
   *  player). Consumed by the kinship graph (KINSHIP_GRAPH.md), not the codex
   *  fold itself. `from`/`to` are names the extractor already resolves; "player"
   *  / "me" / the protagonist's name anchor to the player's character. */
  relation_assertions?: RelationAssertion[]
}

export type RelationAssertion = {
  /** One endpoint, by name/alias (or "player"/"me" for the player's character). */
  from: string
  /** The other endpoint, by name/alias. */
  to: string
  /** CLOSED structural kind read FROM `from`'s perspective ("from is to's <kind>"). */
  kind: string
  /** World-native term ("twin sister", "clone-brother", "my sire"). */
  label?: string
  /** 'm' | 'f' | 'n' gender hint implied by the label. */
  gender?: string
  /** MODIFIER axis — step/half/adoptive/foster/in_law; absent ⇒ biological. Lets a
   *  step-father be stored as parent_of without satisfying biological inference. */
  modifier?: string
  /** assert (default) | sever (the tie ended this turn — divorce, death). */
  polarity?: 'assert' | 'sever'
  /** WHO established this tie, on the shared authority ladder. The narrow legacy
   *  values ('narrator' | 'character_claim') are still valid; the wider set lets a
   *  player_correction retcon a tie and a deterministic pass mark its provenance.
   *  See world-authority.ts. */
  source?: WorldFactSource
  /** Trust in [0,1]; defaults from `source` via confidenceFor() when absent. */
  confidence?: number
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s'-]+/g, '')
    .replace(/\s+/g, ' ')
}

/** Entity types that may be described in prose but must never become character
 * cards. This guard lives in the shared fold path so live extraction, rewind,
 * replay, and any ledger rebuild enforce the exact same invariant. */
const NON_PERSON_ROLE_LABELS = new Set([
  'location', 'place', 'landmark', 'building', 'city', 'district', 'country',
  'region', 'vehicle', 'object', 'item', 'artifact',
])

export function isNonPersonRole(role: string | null | undefined): boolean {
  return NON_PERSON_ROLE_LABELS.has(normalizeName(role || ''))
}

/** A scene-local description is not a stable identity alias. It can identify a
 * person within one paragraph, but must never resolve/rename a card across the
 * story merely because that card has a similar role or appearance. */
export function isEphemeralPersonDescriptor(value: string | null | undefined): boolean {
  const n = normalizeName(value || '')
  return /^(?:the|a|an)\s+(?:(?:old|young|masked|hooded|tall|short|lean|broad shouldered|dark haired)\s+)?(?:man|woman|figure|stranger|person|boy|girl)(?:\s+(?:in|with|wearing|from|at)\b.*)?$/.test(n)
}

function uniqStrings(values: string[], max: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const v = String(raw || '').trim()
    if (!v) continue
    const k = v.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(v)
    if (out.length >= max) break
  }
  return out
}

/**
 * Dedupe (order-preserving) then keep the MOST RECENT `max` items. Unlike
 * uniqStrings (which keeps the oldest and drops new on overflow), this never
 * silently drops a fact/state the latest turn just added — important over very
 * long playthroughs. An async LLM compaction pass distills the list back down
 * when it grows large, preserving identity/important history.
 */
function uniqKeepRecent(values: string[], max: number): string[] {
  const deduped = uniqStrings(values, Number.MAX_SAFE_INTEGER)
  return deduped.length <= max ? deduped : deduped.slice(deduped.length - max)
}

/** Stored fact ceiling (a safety bound; async compaction keeps it well under this). */
const IMMUTABLE_STORE_MAX = 40
const MUTABLE_STATE_MAX = 12

/** Relationship meter guardrails: LLM noise must not whipsaw the numbers. */
// Unknown is not affection. This is only a fallback when a direct interaction
// shifts an otherwise unprofiled relationship; explicit canon uses a named
// relationship_initialization instead.
const RELATIONSHIP_BASELINES: RelationshipMeters = { trust: 50, affection: 0, fear: 0, rivalry: 0 }
const RELATIONSHIP_DELTA_CAP = 10
const METER_MIN = 0
const METER_MAX = 100
const RELATIONSHIP_MOMENT_MAX = 12
const RELATIONSHIP_FACT_MAX = 24

function normalizedRelationshipFact(value: string): string {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function relationshipFactsFromDelta(delta: CharacterCodexDelta, sequence: number): RelationshipFact[] {
  const drafts = [...(delta.relationship_fact_additions || [])]
  // Compatibility bridge: old template/turn deltas carrying only a summary
  // become the journal's first fact on their next fold.
  if (delta.relationship_state?.summary && delta.relationship_state.evidence) {
    drafts.push({
      statement: delta.relationship_state.summary,
      evidence: delta.relationship_state.evidence,
      tags: delta.relationship_state.tags,
    })
  }
  const out: RelationshipFact[] = []
  const seen = new Set<string>()
  for (const draft of drafts) {
    const statement = String(draft.statement || '').replace(/\s+/g, ' ').trim().slice(0, 320)
    const evidence = String(draft.evidence || '').replace(/\s+/g, ' ').trim().slice(0, 180)
    const key = normalizedRelationshipFact(statement)
    if (statement.length < 12 || !evidence || !key || seen.has(key)) continue
    seen.add(key)
    out.push({ statement, evidence, ...(draft.tags?.length ? { tags: draft.tags.slice(0, 5) } : {}), sequence, status: 'active' })
  }
  return out
}

export function mergeRelationshipFacts(
  current: RelationshipFact[] | undefined,
  delta: CharacterCodexDelta,
  sequence: number,
): RelationshipFact[] {
  const facts = [...(current || [])]
  const retire = new Set((delta.relationship_fact_retire || []).map(normalizedRelationshipFact).filter(Boolean))
  for (const fact of facts) {
    if (fact.status === 'active' && retire.has(normalizedRelationshipFact(fact.statement))) fact.status = 'retired'
  }
  const existing = new Set(facts.map((fact) => normalizedRelationshipFact(fact.statement)))
  for (const addition of relationshipFactsFromDelta(delta, sequence)) {
    const key = normalizedRelationshipFact(addition.statement)
    if (existing.has(key)) continue
    existing.add(key)
    facts.push(addition)
  }
  return facts.length <= RELATIONSHIP_FACT_MAX ? facts : facts.slice(facts.length - RELATIONSHIP_FACT_MAX)
}

export function relationshipStateFromFacts(facts: RelationshipFact[] | undefined): RelationshipState | undefined {
  const active = (facts || []).filter((fact) => fact.status === 'active')
  if (!active.length) return undefined
  const latest = active.slice(-3)
  const summary = latest.map((fact) => fact.statement).join(' ').slice(0, 320)
  const tags = [...new Set(latest.flatMap((fact) => fact.tags || []))].slice(0, 5)
  return { summary, evidence: latest[latest.length - 1].evidence, ...(tags.length ? { tags } : {}) }
}

function relationshipMomentsFromDelta(delta: CharacterCodexDelta, sequence: number): RelationshipMoment[] {
  const out: RelationshipMoment[] = []
  for (const meter of ['trust', 'affection', 'fear', 'rivalry'] as const) {
    const amount = delta.relationship_deltas?.[meter]
    const evidence = delta.relationship_evidence?.[meter]?.trim()
    if (typeof amount !== 'number' || !evidence) continue
    out.push({ meter, delta: amount, evidence: evidence.slice(0, 180), sequence })
  }
  return out
}

/**
 * Apply clamped per-turn deltas to a character's relationship meters. Meters
 * initialize from baselines on the first meter-moving turn; each delta is
 * capped at ±RELATIONSHIP_DELTA_CAP and the result bounded to [0, 100].
 */
export function applyRelationshipDeltas(
  current: RelationshipMeters | undefined,
  deltas: RelationshipDeltas,
): RelationshipMeters {
  const base = current ?? { ...RELATIONSHIP_BASELINES }
  const next: RelationshipMeters = { ...base }
  for (const key of ['trust', 'affection', 'fear', 'rivalry'] as const) {
    const raw = deltas[key]
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw === 0) continue
    const capped = Math.max(-RELATIONSHIP_DELTA_CAP, Math.min(RELATIONSHIP_DELTA_CAP, Math.round(raw)))
    next[key] = Math.max(METER_MIN, Math.min(METER_MAX, (base[key] ?? RELATIONSHIP_BASELINES[key]) + capped))
  }
  return next
}

function hasRelationshipDeltas(deltas?: RelationshipDeltas): deltas is RelationshipDeltas {
  if (!deltas) return false
  return (['trust', 'affection', 'fear', 'rivalry'] as const).some(
    (k) => typeof deltas[k] === 'number' && Number.isFinite(deltas[k]) && deltas[k] !== 0,
  )
}

function initializedRelationship(delta: CharacterCodexDelta): RelationshipMeters | undefined {
  return delta.relationship_initialization
    ? relationshipBaseline(delta.relationship_initialization.kind)
    : undefined
}

/** Recency half-life (turns) for codex injection ranking. */
const RANK_HALF_LIFE = 80

/**
 * Recency-weighted importance: a character mentioned often AND recently ranks
 * high; one that was central long ago but dormant for many turns decays out, so
 * the injected top-K tracks the CURRENT cast instead of lifetime frequency.
 */
export function rankCodexForInjection<
  T extends { is_protagonist?: boolean; mention_count: number; last_seen_sequence: number },
>(chars: T[], currentSequence: number, limit: number): T[] {
  const protagonists = chars.filter((c) => c.is_protagonist)
  const scored = chars
    .filter((c) => !c.is_protagonist)
    .map((c) => {
      const age = Math.max(0, currentSequence - (c.last_seen_sequence || 0))
      const score = (c.mention_count || 1) * Math.pow(0.5, age / RANK_HALF_LIFE)
      return { c, score }
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.c)
  return [...protagonists, ...scored].slice(0, limit)
}

function shouldSetText(value?: string): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function normalizeState(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function materializeInteractionHints(
  drafts: InteractionHintDraft[] | undefined,
  characterName: string,
  states: string[],
  hintFrame?: string,
): CharacterInteractionHint[] | undefined {
  if (drafts == null) return undefined
  const knownStates = new Set(states.map(normalizeState).filter(Boolean))
  const seen = new Set<string>()
  const hints: CharacterInteractionHint[] = []
  for (const draft of drafts) {
    const sourceState = String(draft.source_state || '').trim()
    const sourceKey = normalizeState(sourceState)
    const template = String(draft.label_template || '').trim()
    // One bounded, explicit placeholder keeps the displayed label correct if
    // a card is renamed, while rejecting free-form model markup/commands.
    if (!sourceKey || !knownStates.has(sourceKey) || !template.includes('{name}')) continue
    const label = template.replaceAll('{name}', characterName).replace(/\s+/g, ' ').trim()
    const question = String(draft.question || '')
      .trim()
      .replace(/^["“]|["”]$/g, '')
      .replace(/\s+/g, ' ')
    if (!label || label.length > 140 || !question || question.length > 240) continue
    if (/[*`{}\[\]]/.test(label) || /["“”]/.test(question)) continue
    const key = label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    hints.push({
      label,
      draft: `${hintFrame ? hintFrame.replaceAll('{name}', characterName) : `*I turn to ${characterName}.*`} "${question}" `,
      source_state: sourceState,
    })
    if (hints.length >= 3) break
  }
  return hints
}

function retainCurrentInteractionHints(
  hints: CharacterInteractionHint[] | undefined,
  states: string[],
): CharacterInteractionHint[] {
  if (!hints?.length) return []
  const knownStates = new Set(states.map(normalizeState).filter(Boolean))
  return hints.filter((hint) => knownStates.has(normalizeState(hint.source_state)))
}

/**
 * Reconcile a character's CURRENT status snapshot: drop items the latest turn
 * marked obsolete (`retire`), then add the new ones. This is what stops stale
 * status (e.g. "engaged to Lord X") from lingering after the story moves on —
 * the previous behaviour merely appended, so contradictions coexisted forever.
 */
function reconcileMutableState(
  existing: string[],
  retire: string[],
  add: string[],
  max: number,
): string[] {
  const retireNorm = (retire || [])
    .map(normalizeState)
    .filter((r) => r.length >= 3)
  const kept = (existing || []).filter((item) => {
    const n = normalizeState(item)
    return !retireNorm.some((r) => n === r || n.includes(r) || r.includes(n))
  })
  return uniqKeepRecent([...kept, ...(add || [])], max)
}

/**
 * Strip bare TITLES that a card should never own as an alias.
 *
 * The extractor already refuses to emit them, judging by how the prose spells
 * the word. But foldDelta is also the replay path, and a ledger row written
 * before that guard existed would put "Ser" straight back on the protagonist —
 * the same reason abstract nouns and non-person roles are re-checked here.
 *
 * Replay has no prose, so the evidence is the ROSTER instead: a single word that
 * leads SOMEBODY ELSE's longer name ("Ser" in front of "Ser Edric") is a title,
 * not an identity. Matching against a different card is what makes it safe —
 * "Michael" leading this card's own "Michael Oliver" is just his first name.
 */
function withoutBareTitles(
  aliases: string[],
  state: FoldState,
  self: CharacterProfileDoc | undefined,
): string[] {
  // Every multi-word name this person goes by. A FIRST NAME leads their own full
  // name ("Elara" → "Elara Thornwood") and must never read as a title merely
  // because a relative shares it — a dry run over 85 real cards caught exactly
  // that, and it would have stripped two people's actual names.
  const ownMultiWord = aliases
    .concat(self ? [self.canonical_name, ...(self.aliases || [])] : [])
    .map(normalizeName)
    .filter((n) => n.includes(' '))
  return aliases.filter((alias) => {
    const a = normalizeName(alias)
    if (!a || a.includes(' ')) return true
    if (ownMultiWord.some((n) => n.split(' ').includes(a))) return true
    for (const [key, card] of state.byName) {
      if (card === self || !key.includes(' ')) continue
      if (ownMultiWord.includes(key)) continue
      if (key.split(' ')[0] === a) return false
    }
    return true
  })
}

function buildAliasSet(delta: CharacterCodexDelta): string[] {
  return uniqStrings([
    delta.name,
    ...(delta.aliases || []),
  ].filter((alias) => !isEphemeralPersonDescriptor(alias)), 20)
}

/**
 * In-memory working set for folding codex deltas. Cards are mutated in place;
 * `created` holds brand-new cards (to insert), `dirty` holds existing cards that
 * changed (to update). `byName` maps every name + alias → its card so referents
 * resolve, and `protagonist` enforces the single-protagonist invariant.
 */
export interface FoldState {
  byName: Map<string, CharacterProfileDoc>
  created: Set<CharacterProfileDoc>
  dirty: Set<CharacterProfileDoc>
  protagonist?: CharacterProfileDoc
}

/**
 * The key a card is resolved by. A named person is their name. A person known
 * only by a label is that label WITHIN a scope, so two riders never collide.
 *
 * A card with no scope (every card that existed before this field) keys exactly
 * as it always did, which is what makes this change migration-free.
 */
export function identityKey(name: string, scope?: string | null): string {
  const n = normalizeName(name)
  return scope ? `${n}#${scope}` : n
}

export function newFoldState(existing: CharacterProfileDoc[]): FoldState {
  const byName = new Map<string, CharacterProfileDoc>()
  for (const c of existing) {
    byName.set(identityKey(c.canonical_name, c.identity_scope), c)
    for (const a of c.aliases || []) byName.set(identityKey(a, c.identity_scope), c)
    // A scoped card is ALSO reachable by its bare key, but only as a fallback —
    // an unscoped delta for a label only one person currently holds must still
    // find them. A later scoped delta overwrites nothing, because the scoped key
    // above is distinct. Registered last-wins in first_seen order, so the bare
    // label resolves to the ORIGINAL holder, never to a newcomer.
    if (c.identity_scope) {
      const bare = normalizeName(c.canonical_name)
      if (!byName.has(bare)) byName.set(bare, c)
    }
  }
  return {
    byName,
    created: new Set(),
    dirty: new Set(),
    protagonist: existing.find((c) => c.is_protagonist),
  }
}

/**
 * Fold one codex delta into the working set — the SINGLE source of truth for
 * how a turn shapes a character card. Shared by per-turn application
 * ({@link applyDeltas}) and the exact rewind rebuild
 * ({@link rebuildCodexFromLedger}) so the two can never diverge. Pure (no I/O):
 * mutates the in-memory state only.
 */
export function foldDelta(
  state: FoldState,
  delta: CharacterCodexDelta,
  sequence: number,
  ctx: { iid: ObjectId; pid: ObjectId; now: Date; prose?: string; hintFrame?: string },
): void {
  if (!shouldSetText(delta.name)) return
  // Replay/rewind rebuilds must enforce the same identity boundary as live
  // extraction, so an old bad ledger row can never resurrect "Silence" (or
  // another personified atmosphere noun) as a character card.
  if (isAbstractNonPersonTerm(delta.name)) return
  // A legacy bad ledger row must be no more dangerous than a live malformed
  // extractor response. Without this, rewind/rebuild could resurrect a place
  // that a newer live guard correctly refused to card.
  if (isNonPersonRole(delta.role)) return
  // Never let a generic scene label such as "the man in a dark suit" resolve
  // to an existing character. Explicit identity reveals are handled as their
  // own reviewable claim; descriptors are local prose references, not aliases.
  if (
    shouldSetText(delta.resolved_name) &&
    normalizeName(delta.name) !== normalizeName(delta.resolved_name) &&
    isEphemeralPersonDescriptor(delta.name)
  ) return

  const candidateNames = uniqStrings([
    delta.resolved_name || '',
    delta.name,
    ...(delta.aliases || []),
  ], 10)

  // Scoped lookup first: a delta carrying a scope may ONLY land on that identity.
  // Falling back to the bare key afterwards is what keeps every unscoped delta —
  // i.e. every card that predates this field — resolving exactly as it used to.
  let target: CharacterProfileDoc | undefined
  for (const n of candidateNames) {
    if (!n) continue
    target = state.byName.get(identityKey(n, delta.identity_scope))
    if (target) break
  }
  if (!target) {
    for (const n of candidateNames) {
      if (!n) continue
      const bare = state.byName.get(normalizeName(n))
      if (!bare) continue
      // An UNSCOPED delta may land on anyone holding the label. A SCOPED one may
      // only adopt a card that has no scope yet — a card minted before this
      // field existed. Letting it match a differently-scoped card would re-open
      // the very collision the scope exists to close.
      const legacyLabelCard = !bare.identity_scope && isLabelLike(bare.canonical_name)
      if (!delta.identity_scope || legacyLabelCard) { target = bare; break }
    }
  }

  // A NEW name claiming to be the protagonist is a referent of the protagonist
  // (a role title/epithet — "the neglected son"), never a second person. Merge
  // into the canonical card; the alias merge below makes it permanent.
  if (!target && delta.is_protagonist === true && state.protagonist) {
    target = state.protagonist
  }

  const aliases = withoutBareTitles(buildAliasSet(delta), state, target)
  const name = (delta.resolved_name || delta.name).trim()
  const normalized = normalizeName(name)

  if (!target) {
    // Fresh card captures everything THIS delta carries (mention_count = 1).
    const relationshipFacts = mergeRelationshipFacts(undefined, delta, sequence)
    const doc: CharacterProfileDoc = {
      _id: new ObjectId(),
      instance_id: ctx.iid,
      player_id: ctx.pid,
      canonical_name: name,
      name_normalized: normalized,
      aliases,
      identity_kind: delta.identity_kind,
      ...(delta.identity_scope ? { identity_scope: delta.identity_scope } : {}),
      role: shouldSetText(delta.role) ? delta.role.trim() : undefined,
      appearance: shouldSetText(delta.appearance) ? delta.appearance.trim() : undefined,
      persona: shouldSetText(delta.persona) ? delta.persona.trim() : undefined,
      immutable_facts: uniqKeepRecent(delta.immutable_facts || [], IMMUTABLE_STORE_MAX),
      mutable_state: uniqKeepRecent(delta.mutable_state || [], MUTABLE_STATE_MAX),
      interaction_hints: materializeInteractionHints(
        delta.interaction_hints,
        name,
        delta.mutable_state || [],
        ctx.hintFrame,
      ),
      disposition_to_player: shouldSetText(delta.disposition_to_player) ? delta.disposition_to_player.trim() : '',
      hidden_thought: shouldSetText(delta.hidden_thought) ? delta.hidden_thought.trim() : '',
      relationship: hasRelationshipDeltas(delta.relationship_deltas)
        ? applyRelationshipDeltas(initializedRelationship(delta), delta.relationship_deltas)
        : initializedRelationship(delta),
      relationship_moments: relationshipMomentsFromDelta(delta, sequence),
      relationship_state: relationshipStateFromFacts(relationshipFacts),
      relationship_facts: relationshipFacts,
      // Only ever the FIRST protagonist claim can mint the canonical card.
      is_protagonist: delta.is_protagonist === true && !state.protagonist,
      first_seen_sequence: sequence,
      last_seen_sequence: sequence,
      mention_count: 1,
      created_at: ctx.now,
      updated_at: ctx.now,
    }
    state.created.add(doc)
    state.byName.set(doc.name_normalized, doc)
    for (const a of doc.aliases) state.byName.set(normalizeName(a), doc)
    if (doc.is_protagonist) state.protagonist = doc
    return
  }

  // Merge into the existing card (mutate in place).
  target.aliases = withoutBareTitles(uniqStrings([...(target.aliases || []), ...aliases], 20), state, target)
  target.immutable_facts = uniqKeepRecent(
    [...(target.immutable_facts || []), ...(delta.immutable_facts || [])],
    IMMUTABLE_STORE_MAX,
  )
  target.mutable_state = reconcileMutableState(
    target.mutable_state || [],
    delta.retire_state || [],
    delta.mutable_state || [],
    MUTABLE_STATE_MAX,
  )
  target.last_seen_sequence = sequence
  target.updated_at = ctx.now
  // Lazy adoption: a card minted before identity scoping existed takes the first
  // scope that resolves to it. That is the entire migration — it happens on the
  // user's next turn, in place, and costs nothing.
  if (!target.identity_scope && delta.identity_scope && !target.is_protagonist) {
    target.identity_scope = delta.identity_scope
  }
  if (!target.role && shouldSetText(delta.role)) target.role = delta.role.trim()
  // Identity labels can only become more specific. A proper name or fixed
  // epithet learned later promotes a seed role/kinship placeholder, while an
  // ordinary later mention can never demote a known name back to a label.
  if (
    delta.identity_kind &&
    (!target.identity_kind ||
      ((target.identity_kind === 'role_label' || target.identity_kind === 'kinship_label') &&
        (delta.identity_kind === 'proper_name' || delta.identity_kind === 'epithet')))
  ) {
    target.identity_kind = delta.identity_kind
  }
  if (!target.appearance && shouldSetText(delta.appearance)) target.appearance = delta.appearance.trim()
  // A lasting change counts only with a quoted sentence as evidence, never a
  // model's guess. The live path verifies against the turn prose and stamps
  // the delta, so the ledgered flag replays identically without prose.
  if (target.appearance && shouldSetText(delta.appearance) && delta.appearance.trim() !== target.appearance) {
    const evidenced = delta.appearance_evidence_verified === true
      || (ctx.prose !== undefined && isTurnEvidence(ctx.prose, delta.appearance_evidence))
    if (evidenced) {
      target.appearance = delta.appearance.trim()
      target.appearance_version = (target.appearance_version ?? 1) + 1
      // The portrait painted from the old look is out of date from here: it
      // repaints on the next tap that needs the face, never on its own.
      delta.appearance_evidence_verified = true
    }
  }
  if (!target.persona && shouldSetText(delta.persona)) target.persona = delta.persona.trim()
  if (shouldSetText(delta.disposition_to_player)) target.disposition_to_player = delta.disposition_to_player.trim()
  if (shouldSetText(delta.hidden_thought)) target.hidden_thought = delta.hidden_thought.trim()
  if (!target.relationship && delta.relationship_initialization) {
    target.relationship = initializedRelationship(delta)
  }
  if (delta.relationship_state || delta.relationship_fact_additions?.length || delta.relationship_fact_retire?.length) {
    const legacyFact = !target.relationship_facts?.length && target.relationship_state?.summary && target.relationship_state.evidence
      ? [{
          statement: target.relationship_state.summary,
          evidence: target.relationship_state.evidence,
          tags: target.relationship_state.tags,
          sequence: target.first_seen_sequence,
          status: 'active' as const,
        }]
      : target.relationship_facts
    target.relationship_facts = mergeRelationshipFacts(legacyFact, delta, sequence)
    target.relationship_state = relationshipStateFromFacts(target.relationship_facts)
  }
  if (hasRelationshipDeltas(delta.relationship_deltas)) {
    target.relationship = applyRelationshipDeltas(target.relationship, delta.relationship_deltas)
    target.relationship_moments = [
      ...(target.relationship_moments || []),
      ...relationshipMomentsFromDelta(delta, sequence),
    ].slice(-RELATIONSHIP_MOMENT_MAX)
  }
  // Explicit rename/correction: the extractor may resolve a newly supplied name
  // to an existing card ("Mira" resolved to old "Mara"). Promote the new proper
  // name to canonical while retaining the old canonical as an alias, so rewind's
  // ledger replay does not re-mint the stale name.
  if (
    !target.is_protagonist &&
    shouldSetText(delta.resolved_name) &&
    shouldSetText(delta.name) &&
    normalizeName(delta.resolved_name) === normalizeName(target.canonical_name) &&
    normalizeName(delta.name) !== normalizeName(target.canonical_name)
  ) {
    const oldName = target.canonical_name
    const priorScope = target.identity_scope
    const wasLabel = isLabelLike(oldName)
    target.canonical_name = delta.name.trim().slice(0, 120)
    target.name_normalized = normalizeName(target.canonical_name)
    target.aliases = withoutBareTitles(uniqStrings([oldName, ...(target.aliases || []), ...aliases], 20), state, target)
    target.identity_kind = delta.identity_kind === 'epithet' ? 'epithet' : 'proper_name'
    if (wasLabel) {
      // He has a name now, so he stops OWNING the label he used to go by. Left in
      // aliases it would capture every later rider in the world; moved here it is
      // still shown and still recalled, but it can no longer resolve to him.
      const released = [oldName, ...(target.aliases || [])].filter((a) => isLabelLike(a))
      target.former_labels = uniqStrings([...(target.former_labels || []), ...released], 20)
      target.aliases = (target.aliases || []).filter((a) => !isLabelLike(a))
      for (const label of released) {
        state.byName.delete(normalizeName(label))
        state.byName.delete(identityKey(label, priorScope))
      }
      // A proper name is its own identity; the disambiguator has done its job.
      target.identity_scope = undefined
    }
  }
  // Materialize after a possible rename so the complete draft and label always
  // use the canonical name that the player sees.
  const nextHints = materializeInteractionHints(
    delta.interaction_hints,
    target.canonical_name,
    target.mutable_state,
    ctx.hintFrame,
  )
  if (nextHints != null) {
    target.interaction_hints = nextHints
  } else if ((delta.mutable_state?.length ?? 0) > 0 ||
      (delta.retire_state?.length ?? 0) > 0) {
    // The extractor may legitimately omit fresh display copy. Retain only
    // hints whose source state still exists; a retired "irritated" state can
    // never leave its old question behind.
    target.interaction_hints = retainCurrentInteractionHints(
      target.interaction_hints,
      target.mutable_state,
    )
  }
  // Sticky protagonist promote — only while NO canonical protagonist exists
  // (promoting a second card would split one person into two).
  if (delta.is_protagonist === true && !target.is_protagonist && !state.protagonist) {
    target.is_protagonist = true
    state.protagonist = target
  }
  target.mention_count = (target.mention_count || 0) + 1
  // Newly-learned referents resolve to this card for the rest of the fold.
  state.byName.set(identityKey(target.canonical_name, target.identity_scope), target)
  for (const a of target.aliases) state.byName.set(identityKey(a, target.identity_scope), target)
  if (target.identity_scope && !state.byName.has(target.name_normalized)) {
    state.byName.set(target.name_normalized, target)
  }
  if (!state.created.has(target)) state.dirty.add(target)
}

/**
 * Fold a sequence of delta batches into `existing`, then persist: insert the
 * new cards (one bulk write) and update only the changed existing ones. One DB
 * read of the existing cards + one insertMany + a handful of updates, no matter
 * how many turns are folded — so a deep rewind costs the same as a shallow one.
 */
async function foldAndPersist(
  iid: ObjectId,
  pid: ObjectId,
  existing: CharacterProfileDoc[],
  batches: Array<{ sequence: number; deltas: CharacterCodexDelta[]; prose?: string }>,
): Promise<void> {
  const now = new Date()
  // One read decides the hint frame for every card in this fold. A group save
  // has no solo language, and English has no entry, so both fall back to the
  // authored English opening in `materializeInteractionHints`. The read is
  // chained so its `.catch` covers the lookup itself: a failed read is English.
  const lang = await Promise.resolve()
    .then(() => mongoColl.worldInstances().findOne({ _id: iid }, { projection: { reply_language: 1, group_state: 1 } }))
    .catch(() => null)
  const hintFrame = lang && lang.group_state == null ? effectiveReplyLanguage(lang.reply_language)?.hintFrame : undefined
  const state = newFoldState(existing)
  for (const batch of batches) {
    for (const delta of batch.deltas) foldDelta(state, delta, batch.sequence, { iid, pid, now, ...(batch.prose !== undefined ? { prose: batch.prose } : {}), ...(hintFrame ? { hintFrame } : {}) })
  }
  if (state.created.size > 0) {
    try {
      await characters().insertMany([...state.created], { ordered: false })
    } catch {
      // Concurrent duplicate on the (instance_id, name_normalized) unique index:
      // the existing row wins. The codex extractor re-emits active characters
      // every turn, so a dropped first-mention self-heals on the next turn.
    }
  }
  for (const card of state.dirty) {
    const { _id, ...rest } = card
    await characters().updateOne({ _id }, { $set: rest })
  }
}

/** Preserve an established survivor's media; a carried face keeps its look. */
function identityMergeMedia(source: CharacterProfileDoc, target: CharacterProfileDoc): Partial<CharacterProfileDoc> {
  return {
    ...(!target.voice && source.voice ? { voice: source.voice } : {}),
    ...(!target.voice_traits && source.voice_traits ? { voice_traits: source.voice_traits } : {}),
    ...((source.last_spoken_at?.getTime() || 0) > (target.last_spoken_at?.getTime() || 0)
      ? { last_spoken_at: source.last_spoken_at } : {}),
    ...(!target.portrait && source.portrait ? {
      portrait: source.portrait,
      ...(source.appearance ? { appearance: source.appearance } : {}),
      appearance_version: source.appearance_version ?? source.portrait.appearance_version,
    } : !target.appearance && source.appearance ? {
      appearance: source.appearance, appearance_version: source.appearance_version ?? 1,
    } : {}),
  }
}

export const characterCodexService = {
  async listForInstance(instanceId: string, limit: number = 30): Promise<CharacterProfileDoc[]> {
    return characters()
      .find({ instance_id: parseObjectId(instanceId) })
      .sort({ is_protagonist: -1, mention_count: -1, updated_at: -1 })
      .limit(limit)
      .toArray()
  },

  /**
   * Characters DIRECTLY NAMED in `text` (the player's turn) that aren't already
   * in `excludeIds`. The codex prompt is recency-ranked, so a long-dormant
   * character decays out of the injected set — yet the player can still ask
   * about them by name. Pinning their canonical card back in means asking about
   * an old character surfaces their structured canon (facts, current state,
   * relationship meters), not just loose retrieved memories. Whole-word match on
   * normalized names/aliases (≥3 chars) so "Vex" hits but "vexed" doesn't.
   */
  async findMentionedCharacters(
    instanceId: string,
    text: string,
    excludeIds: string[],
    limit = 5,
  ): Promise<CharacterProfileDoc[]> {
    const clean = (text || '').trim()
    if (clean.length < 3) return []
    const iid = parseObjectId(instanceId)
    const exclude = new Set(excludeIds.map(String))

    // Identity-only projection of the whole cast (cheap) to scan for mentions;
    // full cards are fetched only for the handful that actually match.
    const roster = await characters()
      .find(
        { instance_id: iid, is_protagonist: { $ne: true } },
        { projection: { canonical_name: 1, name_normalized: 1, aliases: 1 } },
      )
      .toArray()
    if (roster.length === 0) return []

    const haystack = ` ${normalizeName(clean)} `
    const matchedIds: ObjectId[] = []
    for (const c of roster) {
      if (exclude.has(idString(c._id))) continue
      const names = uniqStrings([c.canonical_name, ...(c.aliases || [])], 20)
        .map(normalizeName)
        .filter((n) => n.length >= 3)
      if (names.some((n) => haystack.includes(` ${n} `))) {
        matchedIds.push(c._id)
        if (matchedIds.length >= limit) break
      }
    }
    if (matchedIds.length === 0) return []
    return characters().find({ _id: { $in: matchedIds } }).toArray()
  },

  /**
   * Deterministically create the locked protagonist card for an instance if one
   * doesn't already exist. Used for sentient worlds (the AI persona, from the
   * template) and GM worlds (the player's own character, from onboarding).
   * `isPlayer` distinguishes the GM player-protagonist for roster rendering.
   */
  async seedProtagonist(params: {
    instanceId: string
    playerId: string
    name: string
    persona?: string
    appearance?: string
    isPlayer?: boolean
    sequence?: number
    /** Restore known referents (e.g. role epithets) so identity resolution
     *  survives a rewind — see the protagonist/player drift guard. */
    aliases?: string[]
  }): Promise<CharacterProfileDoc | null> {
    const { instanceId, playerId, name, persona, appearance, isPlayer, sequence = 0, aliases } = params
    const trimmed = (name || '').trim()
    if (!trimmed) return null

    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)

    const existing = await characters().findOne({ instance_id: iid, is_protagonist: true })
    if (existing) return existing

    const now = new Date()
    const doc: CharacterProfileDoc = {
      _id: new ObjectId(),
      instance_id: iid,
      player_id: pid,
      canonical_name: trimmed.slice(0, 120),
      name_normalized: normalizeName(trimmed),
      // Drop any alias equal to the canonical name; keep the rest as referents.
      aliases: uniqStrings(aliases || [], 20).filter(
        (a) => normalizeName(a) !== normalizeName(trimmed),
      ),
      role: isPlayer ? 'protagonist (the player)' : 'protagonist',
      appearance: shouldSetText(appearance) ? appearance.trim() : undefined,
      persona: shouldSetText(persona) ? persona.trim() : undefined,
      immutable_facts: [],
      mutable_state: [],
      disposition_to_player: '',
      hidden_thought: '',
      is_protagonist: true,
      first_seen_sequence: sequence,
      last_seen_sequence: sequence,
      mention_count: 1,
      created_at: now,
      updated_at: now,
    }
    try {
      await characters().insertOne(doc)
      return doc
    } catch {
      return characters().findOne({ instance_id: iid, name_normalized: doc.name_normalized })
    }
  },

  async applyDeltas(params: {
    instanceId: string
    playerId: string
    sequence: number
    deltas: CharacterCodexDelta[]
    /** Turn prose for the lasting-look evidence check. Absent on prose-free
     * repair paths: unevidenced changes stay ignored there too. */
    prose?: string
  }): Promise<CharacterProfileDoc[]> {
    const { instanceId, playerId, sequence, deltas } = params
    if (!deltas.length) {
      return this.listForInstance(instanceId, 30)
    }

    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)

    const existing = await characters().find({ instance_id: iid }).toArray()
    await foldAndPersist(iid, pid, existing, [{ sequence, deltas, ...(params.prose !== undefined ? { prose: params.prose } : {}) }])
    return this.listForInstance(instanceId, 30)
  },

  /**
   * Rebuild the entire emergent codex as an exact projection of the ledger by
   * folding the supplied per-turn deltas (oldest first) over the current cards.
   * Used by rewind: after the codex is cleared and the protagonist re-seeded,
   * the surviving turns' stored `codex_deltas` are replayed deterministically —
   * the whole replay folds in memory and persists with a single bulk insert
   * (+ a couple of updates), so cost is independent of how deep the rewind is.
   */
  async rebuildCodexFromLedger(params: {
    instanceId: string
    playerId: string
    batches: Array<{ sequence: number; deltas: CharacterCodexDelta[]; lifecycleDeltas?: CharacterLifecycleDeltaDoc[] }>
  }): Promise<void> {
    const { instanceId, playerId, batches } = params
    if (!batches.length) return
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)
    // Existing = the just-reseeded protagonist, so protagonist deltas merge into
    // it (and rebuild its facts/state) rather than minting a duplicate.
    const existing = await characters().find({ instance_id: iid }).toArray()
    await foldAndPersist(iid, pid, existing, batches)
    await this.applyLifecycleDeltas({
      instanceId,
      deltas: batches.flatMap((batch) => batch.lifecycleDeltas || []),
    })
  },

  /**
   * Materialize explicit event-ledgered changes to who is alive.
   *
   * BOTH DIRECTIONS. A death is not a tombstone, it is a state the story can
   * revise: the body was someone else's, the wound was survivable, the player
   * wrote *Marn coughs and sits up*. Applied in sequence order so the LAST word
   * on a character wins — replaying a rebuild must land on the same answer as
   * living through it, and a revival at turn 40 must not be undone by re-reading
   * the death at turn 12.
   *
   * Still a narrow projection: only an explicit ledgered transition moves this,
   * never an ordinary codex extraction or a passing mention in narration.
   */
  async applyLifecycleDeltas(params: { instanceId: string; deltas: CharacterLifecycleDeltaDoc[] }): Promise<void> {
    if (!params.deltas.length) return
    const iid = parseObjectId(params.instanceId)
    const ordered = [...params.deltas].sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
    for (const delta of ordered) {
      if (!delta.name_normalized) continue
      if (delta.state !== 'deceased' && delta.state !== 'alive') continue
      await characters().updateMany(
        { instance_id: iid, name_normalized: delta.name_normalized, is_protagonist: { $ne: true } },
        {
          $set: {
            life_state: delta.state,
            life_state_sequence: delta.sequence,
            life_state_evidence: delta.evidence,
            life_state_source: delta.source || 'narration',
            updated_at: new Date(),
          },
        },
      )
    }
  },

  /** Overwrite a character's immutable_facts (used by async compaction to
   *  distill an overgrown list back down without losing identity/history). */
  async setImmutableFacts(characterId: string, facts: string[]): Promise<void> {
    await characters().updateOne(
      { _id: parseObjectId(characterId) },
      { $set: { immutable_facts: facts, updated_at: new Date() } },
    )
  },

  /** Confirm a narrator-suggested proper-name reveal without risking a card collision. */
  async confirmIdentityRename(params: {
    playerId: string
    characterEntityId: string
    proposedName: string
  }): Promise<CharacterProfileDoc> {
    const target = await characters().findOne({
      player_id: parseObjectId(params.playerId),
      entity_id: parseObjectId(params.characterEntityId),
    })
    if (!target) throw new HttpError(404, 'Character for this identity reveal was not found')
    if (target.is_protagonist) throw new HttpError(409, 'The protagonist cannot be renamed by a story reveal')
    const newName = String(params.proposedName || '').trim().slice(0, 120)
    const newNormalized = normalizeName(newName)
    if (!shouldSetText(newName) || newNormalized.length < 2) throw new HttpError(400, 'Invalid revealed name')
    const collision = await characters().findOne({
      instance_id: target.instance_id,
      name_normalized: newNormalized,
      _id: { $ne: target._id },
    }, { projection: { _id: 1 } })
    if (collision) throw new HttpError(409, 'That name already belongs to another character; confirm a merge instead.')
    if (newNormalized === target.name_normalized) return target
    await characters().updateOne(
      { _id: target._id },
      {
        $set: {
          canonical_name: newName,
          name_normalized: newNormalized,
          aliases: uniqStrings([target.canonical_name, ...(target.aliases || [])], 20)
            .filter((alias) => normalizeName(alias) !== newNormalized),
          interaction_hints: [],
          updated_at: new Date(),
        },
      },
    )
    return (await characters().findOne({ _id: target._id }))!
  },

  /**
   * Fold a confirmed duplicate into the card with the revealed proper name.
   * Meter values are not added (that would double-count one person); the
   * newest ledger wins while factual journals and aliases are preserved.
   * Entity/memory/edge rewiring is deliberately handled by entityGraphService
   * immediately after this card-level fold.
   */
  async confirmIdentityMerge(params: {
    playerId: string
    sourceEntityId: string
    targetEntityId: string
  }): Promise<{ source: CharacterProfileDoc; target: CharacterProfileDoc }> {
    const pid = parseObjectId(params.playerId)
    const source = await characters().findOne({ player_id: pid, entity_id: parseObjectId(params.sourceEntityId) })
    const target = await characters().findOne({ player_id: pid, entity_id: parseObjectId(params.targetEntityId) })
    if (!source || !target) throw new HttpError(404, 'One of the identities no longer exists')
    if (source._id.equals(target._id)) throw new HttpError(409, 'These labels already resolve to one character')
    if (idString(source.instance_id) !== idString(target.instance_id)) throw new HttpError(409, 'Cannot merge characters from different worlds')
    if (source.is_protagonist || target.is_protagonist) throw new HttpError(409, 'The protagonist cannot be merged by a story reveal')

    const targetIsNewer = (target.last_seen_sequence || 0) >= (source.last_seen_sequence || 0)
    const facts = [...(target.relationship_facts || []), ...(source.relationship_facts || [])]
      .filter((fact, index, all) => all.findIndex((other) =>
        normalizedRelationshipFact(other.statement) === normalizedRelationshipFact(fact.statement) &&
        normalizedRelationshipFact(other.evidence) === normalizedRelationshipFact(fact.evidence),
      ) === index)
      .slice(-RELATIONSHIP_FACT_MAX)
    const moments = [...(target.relationship_moments || []), ...(source.relationship_moments || [])]
      .sort((a, b) => a.sequence - b.sequence)
      .slice(-RELATIONSHIP_MOMENT_MAX)
    await characters().updateOne(
      { _id: target._id },
      {
        $set: {
          aliases: uniqStrings([
            ...(target.aliases || []), target.canonical_name,
            ...(source.aliases || []), source.canonical_name,
          ], 20).filter((alias) => normalizeName(alias) !== target.name_normalized),
          immutable_facts: uniqKeepRecent([...(target.immutable_facts || []), ...(source.immutable_facts || [])], IMMUTABLE_STORE_MAX),
          mutable_state: uniqKeepRecent([...(target.mutable_state || []), ...(source.mutable_state || [])], MUTABLE_STATE_MAX),
          relationship: targetIsNewer ? target.relationship : source.relationship,
          relationship_moments: moments,
          relationship_facts: facts,
          relationship_state: relationshipStateFromFacts(facts),
          ...identityMergeMedia(source, target),
          mention_count: (target.mention_count || 0) + (source.mention_count || 0),
          first_seen_sequence: Math.min(target.first_seen_sequence || 0, source.first_seen_sequence || 0),
          last_seen_sequence: Math.max(target.last_seen_sequence || 0, source.last_seen_sequence || 0),
          updated_at: new Date(),
        },
      },
    )
    await mongoColl.mediaAssets().updateMany(
      { instance_id: target.instance_id, player_id: pid, character_id: source._id },
      { $set: { character_id: target._id } },
    )
    const merged = (await characters().findOne({ _id: target._id }))!
    return { source, target: merged }
  },

  /** Final delete happens only after graph references have been moved safely. */
  async finalizeIdentityMerge(params: { playerId: string; sourceCharacterId: string }): Promise<void> {
    const source = await characters().findOne({
      _id: parseObjectId(params.sourceCharacterId),
      player_id: parseObjectId(params.playerId),
    })
    if (!source) return
    if (source.is_protagonist) throw new HttpError(409, 'The protagonist cannot be merged by a story reveal')
    await characters().deleteOne({ _id: source._id })
  },

  /** Replay player-confirmed identity canon after an event-ledger rebuild. */
  async applyManualIdentityRevisions(params: { instanceId: string; playerId: string }): Promise<void> {
    const instance = await mongoColl.worldInstances().findOne(
      { _id: parseObjectId(params.instanceId), player_id: parseObjectId(params.playerId) },
      { projection: { manual_identity_revisions: 1 } },
    ) as { manual_identity_revisions?: Array<{ kind: 'identity_rename' | 'identity_merge'; source_name: string; target_name: string }> } | null
    for (const revision of instance?.manual_identity_revisions || []) {
      const cards = await characters().find({ instance_id: parseObjectId(params.instanceId) }).toArray()
      const source = cards.find((card) => [card.canonical_name, ...(card.aliases || [])]
        .some((name) => normalizeName(name) === normalizeName(revision.source_name)))
      if (!source || source.is_protagonist) continue
      const target = cards.find((card) => card._id.toString() !== source._id.toString() &&
        [card.canonical_name, ...(card.aliases || [])]
          .some((name) => normalizeName(name) === normalizeName(revision.target_name)))
      if (revision.kind === 'identity_rename' && !target) {
        const name = revision.target_name.trim().slice(0, 120)
        await characters().updateOne({ _id: source._id }, {
          $set: {
            canonical_name: name,
            name_normalized: normalizeName(name),
            aliases: uniqStrings([source.canonical_name, ...(source.aliases || [])], 20)
              .filter((alias) => normalizeName(alias) !== normalizeName(name)),
            updated_at: new Date(),
          },
        })
      } else if (revision.kind === 'identity_merge' && target && !target.is_protagonist) {
        const facts = [...(target.relationship_facts || []), ...(source.relationship_facts || [])]
          .filter((fact, index, all) => all.findIndex((other) =>
            normalizedRelationshipFact(other.statement) === normalizedRelationshipFact(fact.statement) &&
            normalizedRelationshipFact(other.evidence) === normalizedRelationshipFact(fact.evidence),
          ) === index)
          .slice(-RELATIONSHIP_FACT_MAX)
        await characters().updateOne({ _id: target._id }, {
          $set: {
            aliases: uniqStrings([target.canonical_name, ...(target.aliases || []), source.canonical_name, ...(source.aliases || [])], 20)
              .filter((alias) => normalizeName(alias) !== target.name_normalized),
            immutable_facts: uniqKeepRecent([...(target.immutable_facts || []), ...(source.immutable_facts || [])], IMMUTABLE_STORE_MAX),
            mutable_state: uniqKeepRecent([...(target.mutable_state || []), ...(source.mutable_state || [])], MUTABLE_STATE_MAX),
            relationship_facts: facts,
            relationship_state: relationshipStateFromFacts(facts),
            ...identityMergeMedia(source, target),
            mention_count: (target.mention_count || 0) + (source.mention_count || 0),
            first_seen_sequence: Math.min(target.first_seen_sequence || 0, source.first_seen_sequence || 0),
            last_seen_sequence: Math.max(target.last_seen_sequence || 0, source.last_seen_sequence || 0),
            updated_at: new Date(),
          },
        })
        await mongoColl.mediaAssets().updateMany(
          { instance_id: target.instance_id, player_id: target.player_id, character_id: source._id },
          { $set: { character_id: target._id } },
        )
        await characters().deleteOne({ _id: source._id })
      }
    }
  },

  /**
   * Player-driven edit of a character/protagonist card. Returns the updated doc
   * plus the facts the edit REMOVED — those are handed to memory supersession so
   * stale memories about the old facts can't resurface and fight the edit.
   */
  async editCharacter(params: {
    playerId: string
    characterId: string
    updates: {
      canonical_name?: string
      role?: string
      appearance?: string
      persona?: string
      immutable_facts?: string[]
      mutable_state?: string[]
      disposition_to_player?: string
      hidden_thought?: string
      /** Alive or dead is the player's to set, like everything else on this
       *  card. It was the ONE field they could not touch, which is why a wrong
       *  death could only be undone by someone with database access. */
      life_state?: 'alive' | 'deceased'
    }
  }): Promise<{ character: CharacterProfileDoc; instanceId: string; retiredFacts: string[] }> {
    const { playerId, characterId, updates } = params
    const cid = parseObjectId(characterId)
    const pid = parseObjectId(playerId)

    const target = await characters().findOne({ _id: cid, player_id: pid })
    if (!target) throw new HttpError(404, 'Character not found')

    // Protagonist edit policy: in a SENTIENT world (incl. character worlds, which
    // are sentient) the protagonist is the creator's main character — an authored
    // creative choice players must not rewrite. In a GM (non-sentient) world the
    // protagonist IS the player's own character, so editing is allowed. Side
    // characters are always editable.
    if (target.is_protagonist) {
      const instance = await mongoColl.worldInstances().findOne({ _id: target.instance_id })
      const template = instance
        ? await mongoColl.worldTemplates().findOne({ _id: instance.template_id })
        : null
      if (template?.is_sentient) {
        throw new HttpError(
          403,
          'The main character is set by the creator and cannot be edited.',
        )
      }
    }

    const setFields: Record<string, unknown> = { updated_at: new Date() }
    const retiredFacts: string[] = []

    if (shouldSetText(updates.canonical_name) && updates.canonical_name.trim() !== target.canonical_name) {
      const newName = updates.canonical_name.trim().slice(0, 120)
      const normalizedNewName = normalizeName(newName)
      const nameCollision = await characters().findOne({
        instance_id: target.instance_id,
        name_normalized: normalizedNewName,
        _id: { $ne: target._id },
      }, { projection: { _id: 1 } })
      if (nameCollision) {
        throw new HttpError(
          409,
          'Another character already uses that name. Rename or merge that character separately.',
        )
      }
      setFields.canonical_name = newName
      setFields.name_normalized = normalizedNewName
      // A player-entered rename is an explicit identity reveal/correction, not
      // a narrator guess. Treat it as a real name so a former role/kinship
      // placeholder immediately stops receiving placeholder-address rules.
      setFields.identity_kind = 'proper_name'
      // Preserve the old name as an alias so existing references still resolve.
      setFields.aliases = uniqStrings([target.canonical_name, ...(target.aliases || [])], 20)
      // Existing drafts name this card explicitly; never leave a renamed card
      // with a stale composer action.
      setFields.interaction_hints = []
    }
    if (updates.role !== undefined) setFields.role = updates.role.trim() || undefined
    if (updates.appearance !== undefined) setFields.appearance = updates.appearance.trim() || undefined
    if (updates.persona !== undefined) setFields.persona = updates.persona.trim() || undefined
    if (updates.disposition_to_player !== undefined) {
      setFields.disposition_to_player = updates.disposition_to_player.trim()
    }
    if (updates.life_state === 'alive' || updates.life_state === 'deceased') {
      setFields.life_state = updates.life_state
      setFields.life_state_source = 'player'
      setFields.life_state_evidence =
        updates.life_state === 'alive' ? 'The player brought them back.' : 'The player marked them dead.'
    }
    if (updates.hidden_thought !== undefined) {
      setFields.hidden_thought = updates.hidden_thought.trim()
    }

    if (Array.isArray(updates.immutable_facts)) {
      const next = uniqKeepRecent(
        updates.immutable_facts.map((s) => String(s).trim()).filter(Boolean),
        IMMUTABLE_STORE_MAX,
      )
      const keep = new Set(next.map((f) => f.toLowerCase()))
      for (const old of target.immutable_facts || []) {
        if (!keep.has(old.toLowerCase())) retiredFacts.push(old)
      }
      setFields.immutable_facts = next
    }
    if (Array.isArray(updates.mutable_state)) {
      const next = uniqKeepRecent(
        updates.mutable_state.map((s) => String(s).trim()).filter(Boolean),
        MUTABLE_STATE_MAX,
      )
      const keep = new Set(next.map((f) => f.toLowerCase()))
      for (const old of target.mutable_state || []) {
        if (!keep.has(old.toLowerCase())) retiredFacts.push(old)
      }
      setFields.mutable_state = next
      // Manual state is canonical but has no matching server-authored copy yet.
      // Clear old hints; the neutral client fallback remains available until a
      // later codex extraction publishes fresh, grounded hints.
      setFields.interaction_hints = []
    }

    await characters().updateOne({ _id: cid }, { $set: setFields })
    const character = (await characters().findOne({ _id: cid }))!
    return { character, instanceId: idString(target.instance_id), retiredFacts }
  },

  /**
   * Relationship Ledger (Phase 10 product surface): every non-protagonist in
   * the cast, their standing toward the player (meters + disposition), and the
   * narrative moments that shifted the bond (free-text `relationship` edges
   * between the player/protagonist entity and the character). Read-only.
   * `hidden_thought` is intentionally NOT surfaced — it stays the model's
   * private knowledge so the ledger reflects what the player can observe.
   */
  async listRelationships(instanceId: string, playerId: string) {
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)
    const instance = await mongoColl.worldInstances().findOne({ _id: iid, player_id: pid })
    if (!instance) throw new HttpError(404, 'Instance not found')

    const template = await mongoColl.worldTemplates().findOne(
      { _id: instance.template_id },
      { projection: { kind: 1, is_sentient: 1 } },
    )
    const includeProtagonistBond = template?.kind === 'character' || template?.is_sentient === true
    const cardFilter = includeProtagonistBond
      ? { instance_id: iid }
      : { instance_id: iid, is_protagonist: { $ne: true } }

    const cards = await characters()
      .find(cardFilter)
      .sort({ mention_count: -1, updated_at: -1 })
      .limit(40)
      .toArray()

    // The "you" side of the bond. In sentient/character worlds the protagonist
    // card is the companion, so do not also treat the protagonist entity as
    // "self" or its moments can collapse onto itself. GM worlds keep the old
    // protagonist fallback because the player is the protagonist there.
    const selfTypes: Array<'player' | 'protagonist'> = includeProtagonistBond
      ? ['player']
      : ['player', 'protagonist']
    const selfEntities = await mongoColl
      .entities()
      .find({ instance_id: iid, type: { $in: selfTypes } })
      .project({ _id: 1 })
      .toArray()
    const selfIds = selfEntities.map((e) => e._id as ObjectId)

    const charEntityIds = cards
      .map((c) => c.entity_id)
      .filter((id): id is ObjectId => !!id)

    // Narrative bond moments — relationship-type edges between the player and
    // each character, newest first.
    const edges =
      charEntityIds.length && selfIds.length
        ? await mongoColl
            .entityEdges()
            .find({
              instance_id: iid,
              type: 'relationship',
              status: 'active',
              $or: [
                { source_entity_id: { $in: charEntityIds }, target_entity_id: { $in: selfIds } },
                { source_entity_id: { $in: selfIds }, target_entity_id: { $in: charEntityIds } },
              ],
            })
            .sort({ last_event_sequence: -1 })
            .toArray()
        : []

    const momentsByChar = new Map<string, { label: string; sequence: number }[]>()
    const charIdSet = new Set(charEntityIds.map((id) => idString(id)))
    for (const edge of edges) {
      if (!edge.label) continue
      const srcKey = idString(edge.source_entity_id)
      const tgtKey = idString(edge.target_entity_id)
      const charKey = charIdSet.has(srcKey) ? srcKey : tgtKey
      const list = momentsByChar.get(charKey) || []
      if (list.length < 5) {
        list.push({ label: edge.label, sequence: edge.last_event_sequence })
        momentsByChar.set(charKey, list)
      }
    }

    return {
      characters: cards.map((c) => {
        const m = c.relationship as RelationshipMeters | undefined
        return {
          id: idString(c._id),
          name: c.canonical_name,
          role: c.role || null,
          disposition: c.disposition_to_player || null,
          meters: m
            ? { trust: m.trust, affection: m.affection, fear: m.fear, rivalry: m.rivalry }
            : null,
          state: c.relationship_state || null,
          observations: (c.relationship_moments || []).slice(-5),
          mention_count: c.mention_count,
          moments: c.entity_id ? momentsByChar.get(idString(c.entity_id)) || [] : [],
        }
      }),
    }
  },

  /**
   * "What this character remembers about you" (Phase 10): the memories this
   * character is part of, found via the entity subject/object links from
   * Phase 3. Falls back to matching the canonical name against the string
   * `subjects`/`objects` for pre-graph rows that were never entity-resolved.
   * Read-only; ranked by importance then recency.
   */
  async characterMemories(instanceId: string, playerId: string, characterId: string) {
    const iid = parseObjectId(instanceId)
    const pid = parseObjectId(playerId)
    const card = await characters().findOne({
      _id: parseObjectId(characterId),
      instance_id: iid,
    })
    if (!card) throw new HttpError(404, 'Character not found')

    const ownsInstance = await mongoColl
      .worldInstances()
      .findOne({ _id: iid, player_id: pid }, { projection: { _id: 1 } })
    if (!ownsInstance) throw new HttpError(404, 'Instance not found')

    const or: Record<string, unknown>[] = []
    if (card.entity_id) {
      or.push({ subject_entity_ids: card.entity_id })
      or.push({ object_entity_ids: card.entity_id })
    }
    // Back-compat for memories that predate entity resolution.
    or.push({ subjects: card.canonical_name })
    or.push({ objects: card.canonical_name })

    const mems = await mongoColl
      .memories()
      .find({ instance_id: iid, is_archived: false, $or: or })
      .sort({ importance: -1, updated_at: -1 })
      .limit(50)
      .toArray()

    return {
      character: {
        id: idString(card._id),
        name: card.canonical_name,
        role: card.role || null,
      },
      memories: mems.map((m) => ({
        id: idString(m._id),
        text: m.text,
        type: m.type,
        importance: m.importance,
        emotional_valence: m.emotional_valence || null,
        relationship_delta: m.relationship_delta || null,
        unresolved_thread: m.unresolved_thread === true,
        time_anchor: m.time_anchor || null,
      })),
    }
  },
}
