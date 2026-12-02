import { validateGroup } from './group-chat/validation'
import { checkGroupText, groupTextLines } from './group-chat/text-gate'
import { groupPreviewMembers } from './group-chat/public'
import { requireIdentity } from './guest-policy'
import { ObjectId, type UpdateFilter } from 'mongodb'
import { mongoColl } from '../config/mongo'
import type {
  FlagDefinitionDoc,
  StatDefinitionDoc,
  WorldTemplateDoc,
} from '../models/world-template.model'
import { vectorStore } from './vector-store'
import { embed } from '../ai'
import { deriveProtagonist } from '../utils/protagonist'
import { HttpError } from '../utils/http-error'
import { idString, parseObjectId } from '../utils/mongo-id'
import { isDefaultCoverUrl, resolveTemplateImageUrl } from '../constants/default-cover'
import { storageService } from './storage.service'
import { coverWrite, deleteReplacedThumb, makeCoverThumb } from '../utils/cover-thumb'
import { familyExpandedKeys } from '../utils/narrative-styles'
import { extractTemplateCast } from '../../worker/lib/template-cast-extractor'
import { FIELD_LIMITS } from '../schemas/template.schema'
import { moderationService } from './moderation.service'
import { searchTemplateIds } from './world-language.service'
import { escapeRegExp } from '../utils/name-match'
import type { ReplyLanguageEntry } from '../utils/reply-language'
import { log } from '../utils/logger'
import { hasMeaningfulWorldEdit, publishReviewUpdate } from '../utils/world-review'
import {
  deriveGenre,
  forYouOrder,
  forYouComparator,
  GENRES,
  genreFilter,
  resolveGenre,
  type Genre,
} from '../utils/genre'

const worldTemplates = () => mongoColl.worldTemplates()
const users = () => mongoColl.users()
const worldInstances = () => mongoColl.worldInstances()

/** FNV-1a over the seed string; a small, stable hash for the shuffle below. */
function hashSeed(seed: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** mulberry32: one 32-bit seed in, one uniform double out. No dependency. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Fisher-Yates over a copy, so the caller's rows are never mutated. */
function seededShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const shuffled = [...items]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

/**
 * The starter-choice order. One per shelf first, in a seeded shelf order, then
 * the leftovers, so the cards differ from each other whenever the shelves
 * allow it. The starting set is sorted by id, so the answer depends only on the
 * rows, the player and the exclude list — never on the order Mongo returned
 * them in. Genre is authored data; a missing one is its own shelf.
 */
export function orderStarterChoices(
  candidates: readonly WorldTemplateDoc[],
  userId: string,
  excludeIds: readonly string[],
  count: number,
): WorldTemplateDoc[] {
  if (count <= 0 || candidates.length === 0) return []
  const rng = mulberry32(hashSeed(`${userId}|${[...excludeIds].sort().join(',')}`))
  const stable = [...candidates].sort((a, b) => {
    const left = idString(a._id)
    const right = idString(b._id)
    return left < right ? -1 : left > right ? 1 : 0
  })

  const shelves = new Map<string | undefined, WorldTemplateDoc[]>()
  for (const template of stable) {
    const shelf = template.genre
    const group = shelves.get(shelf)
    if (group) group.push(template)
    else shelves.set(shelf, [template])
  }
  const shelfOrder = seededShuffle([...shelves.keys()], rng)
  for (const shelf of shelfOrder) shelves.set(shelf, seededShuffle(shelves.get(shelf)!, rng))

  const picked: WorldTemplateDoc[] = []
  for (const shelf of shelfOrder) {
    if (picked.length >= count) break
    picked.push(shelves.get(shelf)![0])
  }
  if (picked.length < count) {
    const remaining = shelfOrder.flatMap((shelf) => shelves.get(shelf)!.slice(1))
    for (const template of seededShuffle(remaining, rng)) {
      if (picked.length >= count) break
      picked.push(template)
    }
  }
  return picked
}

const compareById = (a: WorldTemplateDoc, b: WorldTemplateDoc): number => {
  const left = idString(a._id)
  const right = idString(b._id)
  return left < right ? -1 : left > right ? 1 : 0
}

/** A card's voice, normalized so a stray space or case still matches a pick. */
const voiceOf = (template: WorldTemplateDoc): string =>
  typeof template.narrative_style === 'string' ? template.narrative_style.trim().toLowerCase() : ''

/** A card's shelf; a missing genre is its own shelf, as in the spread above. */
const shelfOf = (template: WorldTemplateDoc): string | undefined => template.genre

/**
 * The starter-choice order once the player has picked interests: most cards
 * come from the voices they chose, the rest still shows range.
 *
 * `lean = min(3, count - 1)` cards are matching — an exact voice first, a
 * same-family voice after — and prefer a voice, then a shelf, the cards
 * already chosen don't use. The rest keep the one-per-shelf spread above over
 * the pool the matching cards left, preferring shelves the matching cards
 * didn't use. If that pool runs dry, matching cards fill the rest, so the
 * answer never has fewer cards than it would with no interests at all.
 *
 * The seed is the single-starter one (player and sorted exclude list), so the
 * same request answers the same and "show me others" keeps the same mix on
 * what remains. With no interests the plain spread is returned untouched.
 */
export function orderStarterChoicesForInterests(
  candidates: readonly WorldTemplateDoc[],
  userId: string,
  excludeIds: readonly string[],
  count: number,
  interests: readonly string[],
): WorldTemplateDoc[] {
  if (count <= 0 || candidates.length === 0) return []
  const picks = new Set(
    interests.map((key) => key.trim().toLowerCase()).filter(Boolean),
  )
  if (picks.size === 0) return orderStarterChoices(candidates, userId, excludeIds, count)

  const rng = mulberry32(hashSeed(`${userId}|${[...excludeIds].sort().join(',')}|interests`))

  // Mongo never hands back the same id twice, but the pools below must not
  // either: a card can only be taken once.
  const pool: WorldTemplateDoc[] = []
  const seen = new Set<string>()
  for (const template of candidates) {
    const key = idString(template._id)
    if (seen.has(key)) continue
    seen.add(key)
    pool.push(template)
  }

  const familyPicks = new Set(familyExpandedKeys([...picks]).filter((key) => !picks.has(key)))
  const exact = pool.filter((template) => picks.has(voiceOf(template)))
  const family = pool.filter((template) => familyPicks.has(voiceOf(template)))
  const offInterest = pool.filter((template) =>
    !picks.has(voiceOf(template)) && !familyPicks.has(voiceOf(template)))

  const lean = Math.min(3, count - 1)
  const usedVoices = new Set<string>()
  const usedShelves = new Set<string | undefined>()
  const matched: WorldTemplateDoc[] = []

  // Take from one tier at a time: an unused voice first, then an unused shelf,
  // then whatever the seeded order puts next.
  const take = (rows: readonly WorldTemplateDoc[], limit: number) => {
    const queue = seededShuffle([...rows].sort(compareById), rng)
    while (queue.length > 0 && matched.length < limit) {
      let index = queue.findIndex((template) => !usedVoices.has(voiceOf(template)))
      if (index < 0) index = queue.findIndex((template) => !usedShelves.has(shelfOf(template)))
      if (index < 0) index = 0
      const [template] = queue.splice(index, 1)
      matched.push(template)
      usedVoices.add(voiceOf(template))
      usedShelves.add(shelfOf(template))
    }
  }
  take(exact, lean)
  take(family, lean)

  const wanted = count - matched.length
  let off: WorldTemplateDoc[] = []
  if (wanted > 0) {
    const fresh = offInterest.filter((template) => !usedShelves.has(shelfOf(template)))
    const stale = offInterest.filter((template) => usedShelves.has(shelfOf(template)))
    off = orderStarterChoices(fresh, userId, excludeIds, wanted)
    if (off.length < wanted) {
      off = off.concat(orderStarterChoices(stale, userId, excludeIds, wanted - off.length))
    }
  }

  if (matched.length + off.length < count) {
    const taken = new Set([...matched, ...off].map((template) => idString(template._id)))
    const left = pool.filter((template) => !taken.has(idString(template._id)))
    take(left, count - off.length)
  }

  return interleaveStarterChoices(matched, off.slice(0, count - matched.length), rng)
}

/**
 * Put the off-interest cards between the matching ones, seeded: a matching
 * card is always first, and the others take a slot that changes with the seed
 * instead of always landing last.
 */
function interleaveStarterChoices(
  matched: readonly WorldTemplateDoc[],
  off: readonly WorldTemplateDoc[],
  rng: () => number,
): WorldTemplateDoc[] {
  if (matched.length === 0 || off.length === 0) return [...matched, ...off]
  const free: number[] = []
  for (let slot = 1; slot < matched.length + off.length; slot++) free.push(slot)
  const slots = off.map(() => free.splice(Math.floor(rng() * free.length), 1)[0])
  const ordered: WorldTemplateDoc[] = []
  let next = 0
  for (let slot = 0; slot < matched.length + off.length; slot++) {
    const at = slots.indexOf(slot)
    ordered.push(at >= 0 ? off[at] : matched[next++])
  }
  return ordered
}

/** Explore options beyond paging and search; mirrors the query schema. */
export interface TemplateListFilters {
  kind?: 'world' | 'character' | 'group'
  genre?: Genre
  styles?: string[]
  sort?: 'foryou' | 'new'
  /** The app's language, so a search also matches the text it shows. */
  searchLanguage?: ReplyLanguageEntry
}

/** One narration voice's counts inside a shelf, split by kind. */
export interface VoiceCount {
  worlds: number
  characters: number
}

export interface GenreCount {
  key: Genre
  label: string
  worlds: number
  characters: number
  styles: Record<string, VoiceCount>
}

/** Counts are per player only because moderation blocks are; everyone else shares. */
const GENRE_CACHE_TTL_MS = 60_000
const ANONYMOUS_GENRE_CACHE_KEY = 'anonymous'
const genreCountCache = new Map<string, { at: number; genres: GenreCount[] }>()

function cloneGenreCounts(genres: GenreCount[]): GenreCount[] {
  return genres.map((genre) => ({
    ...genre,
    styles: Object.fromEntries(
      Object.entries(genre.styles).map(([voice, counts]) => [voice, { ...counts }]),
    ),
  }))
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

/**
 * A player never sets a face: only the portrait job writes one. Every incoming
 * cast member is stripped of any portrait first, and an edit keeps the faces
 * of the people whose name and look did not change — so a cast sent back as it
 * was read is not counted as an edit.
 */
function castOfGroupEdit(priorCast: WorldTemplateDoc['seed_cast'], incoming: unknown[]): Record<string, unknown>[] {
  const prior = new Map(
    (priorCast || []).map((member) => [member.name.trim().toLowerCase(), member]),
  )
  return incoming.map((entry) => {
    const { portrait: _dropped, ...member } = (entry || {}) as Record<string, unknown>
    const name = typeof member.name === 'string' ? member.name.trim().toLowerCase() : ''
    const before = prior.get(name)
    const appearance = typeof member.appearance === 'string' ? member.appearance.trim() : ''
    if (!before?.portrait || appearance !== (before.appearance || '').trim()) return member
    return { ...member, portrait: before.portrait }
  })
}

function assertValidStats(baseStats: Record<string, unknown> | undefined, field: string) {
  if (!baseStats || Object.keys(baseStats).length === 0) {
    throw new HttpError(400, `At least one stat is required (${field})`)
  }
  const seen = new Set<string>()
  for (const [rawKey, rawDef] of Object.entries(baseStats)) {
    const key = rawKey.trim().toLowerCase().replace(/\s+/g, '_')
    const def = rawDef as Partial<StatDefinitionDoc>
    if (!key || seen.has(key)) throw new HttpError(400, `Stat names must be unique (${field})`)
    seen.add(key)
    if (
      !Number.isFinite(def.min) || !Number.isFinite(def.max) || !Number.isFinite(def.default) ||
      (def.min as number) >= (def.max as number) ||
      (def.default as number) < (def.min as number) ||
      (def.default as number) > (def.max as number)
    ) {
      throw new HttpError(400, `Each stat needs min < max and a default inside that range (${rawKey})`)
    }
    if (typeof def.description !== 'string' || !def.description.trim()) {
      throw new HttpError(400, `Each stat needs a description (${rawKey})`)
    }
  }
}

/**
 * Warm the world's derivations behind the request. Loaded lazily so a write
 * never pulls the derivation stack at module load; the warm is an optimisation,
 * never a dependency, so a failed load is a warn line and nothing more.
 */
function startWorldWarm(templateId: string): void {
  void import('./world-warm.service')
    .then(({ warmWorldDerivations }) => warmWorldDerivations(templateId))
    .catch((error) => {
      log.warn('world_warm.start_failed', { templateId, kind: 'template', error: (error as Error).message })
    })
}

export const templateService = {
  async create(creatorId: string, data: any): Promise<WorldTemplateDoc> {
    await requireIdentity(creatorId)
    const kind: WorldTemplateDoc['kind'] = data.kind === 'group' ? 'group' : data.kind === 'character' ? 'character' : 'world'
    if (kind === 'group' && Array.isArray(data.seed_cast)) {
      data = { ...data, seed_cast: castOfGroupEdit(undefined, data.seed_cast) }
    }
    if (kind === 'group') {
      try { validateGroup(data) } catch (error) { throw new HttpError(400, (error as Error).message) }
      // Before the slug, the image and the insert: a refused group writes nothing.
      const gate = await checkGroupText(groupTextLines(data), { playerId: creatorId })
      if (!gate.ok) {
        throw new HttpError(422, "Some lines in this group can't be saved. Change them and try again.", { code: 'group_lines_refused', paths: gate.paths })
      }
    }
    // Characters may be stat-less; Worlds still require at least one stat.
    if (kind === 'world') {
      assertValidStats(data.base_stats_template, 'base_stats_template')
    }

    const _id = new ObjectId()
    let slug = slugify(data.title)

    const existing = await worldTemplates().findOne({ slug })
    if (existing) {
      slug = `${slug}-${Date.now().toString(36)}`
    }

    const creatorOid = parseObjectId(creatorId)

    // Lock the protagonist for sentient templates. Prefer an explicit one
    // (Character creation supplies it); otherwise derive from the seed prompt so
    // existing fantasy sentient worlds also get an accurate, fixed protagonist.
    let protagonist = data.protagonist as WorldTemplateDoc['protagonist']
    if (!protagonist?.name && data.is_sentient) {
      protagonist = (await deriveProtagonist(data.seed_prompt)) || undefined
    }

    // This runs during authoring, never on a play turn. A failure simply leaves
    // the cast empty; it must not block a creator from saving their template.
    const seedCast = kind === 'group' ? data.seed_cast : await extractTemplateCast({
      title: data.title,
      description: data.description,
      seedPrompt: data.seed_prompt,
      globalLore: data.global_lore,
      openingLine: data.opening_line,
      protagonistName: protagonist?.name,
    })

    // Promote a chosen preview, or assign the universal default when skipped.
    const imageUrl = await resolveTemplateImageUrl(data.image_url)
    // Every kind carries its small cover, so no list card downloads the full
    // one. A failed thumb leaves the cover without it; the save still lands.
    const thumbUrl = await makeCoverThumb(imageUrl)

    const template: WorldTemplateDoc = {
      _id,
      creator_id: creatorOid,
      title: data.title,
      slug,
      description: data.description,
      kind,
      genre: resolveGenre(data.genre, data.narrative_style),
      is_published: false,
      is_sentient: data.is_sentient,
      is_nsfw_capable: data.is_nsfw_capable,
      version: 1,
      seed_prompt: data.seed_prompt,
      global_lore: data.global_lore,
      narrative_style: typeof data.narrative_style === 'string' ? data.narrative_style : '',
      style_notes: typeof data.style_notes === 'string' ? data.style_notes.slice(0, 500) : '',
      image_url: imageUrl,
      ...(thumbUrl ? { image_thumb_url: thumbUrl } : {}),
      image_prompt: typeof data.image_prompt === 'string' ? data.image_prompt.slice(0, FIELD_LIMITS.imagePrompt) : '',
      opening_line: typeof data.opening_line === 'string' ? data.opening_line.trim() : undefined,
      protagonist,
      seed_cast: seedCast,
      ...(kind === 'group' ? { topics: data.topics, opening_lines: data.opening_lines } : {}),
      base_stats_template: (data.base_stats_template || {}) as Record<string, StatDefinitionDoc>,
      flag_definitions: (data.flag_definitions || {}) as Record<string, FlagDefinitionDoc>,
      scene_tags: data.scene_tags || [],
      // Narration models default to env (NARRATION_SFW_MODEL / _NSFW_MODEL) so
      // they can be A/B'd globally without per-template migrations. Leave empty
      // unless a world needs a specific override.
      model_preferences: {},
      max_context_memories: data.max_context_memories || 25,
      max_lore_results: data.max_lore_results || 10,
      created_at: new Date(),
      updated_at: new Date(),
    }

    await worldTemplates().insertOne(template)
    // The first player to open this world should not pay for its calendar and
    // opening place. The write has succeeded; the warm runs behind the request.
    void startWorldWarm(idString(template._id))
    return template
  },

  async update(templateId: string, creatorId: string, data: any): Promise<WorldTemplateDoc> {
    const tid = parseObjectId(templateId)
    const creatorOid = parseObjectId(creatorId)

    const existing = await worldTemplates().findOne({
      _id: tid,
      creator_id: creatorOid,
    })
    if (!existing) throw new Error('Template not found')
    // A retired group is closed, exactly as if it no longer existed.
    if (existing.retired_at) throw new HttpError(404, 'That group could not be found.')

    const effectiveKind = data.kind || existing.kind || 'world'
    if ((existing.kind === 'group' || effectiveKind === 'group') && existing.kind !== effectiveKind) {
      throw new HttpError(400, 'Create a new template to change the group format.')
    }
    // Faces are kept for the people whose name and look did not change, before
    // the cast is judged: an edit that leaves the group as it was is no edit.
    if (effectiveKind === 'group' && Array.isArray(data.seed_cast)) {
      data = { ...data, seed_cast: castOfGroupEdit(existing.seed_cast, data.seed_cast) }
    }
    const merged = { ...existing, ...data }
    if (effectiveKind === 'group') {
      try { validateGroup(merged) } catch (error) { throw new HttpError(400, (error as Error).message) }
      // An edit is judged with everything already on the group, not just the
      // field that changed. A stored line was saved through this gate, so an
      // unchanged one is not asked again. Still before the image and the write.
      const gate = await checkGroupText(groupTextLines(merged), {
        playerId: creatorId,
        alreadyPassed: groupTextLines(existing).map((line) => line.text),
      })
      if (!gate.ok) {
        throw new HttpError(422, "Some lines in this group can't be saved. Change them and try again.", { code: 'group_lines_refused', paths: gate.paths })
      }
    }
    if (effectiveKind === 'world' && data.base_stats_template !== undefined) {
      assertValidStats(data.base_stats_template, 'base_stats_template')
    }

    const updateFields: Record<string, unknown> = { ...data, updated_at: new Date() }
    delete updateFields.creator_id
    delete updateFields._id
    if (effectiveKind !== 'group') delete updateFields.seed_cast
    delete updateFields.starter

    // An authored genre always wins. A world from before the backfill has no
    // stored genre yet, so a new voice re-derives its shelf instead of leaving
    // it homeless.
    if (data.genre === undefined && existing.genre === undefined &&
      data.narrative_style !== undefined && data.narrative_style !== existing.narrative_style) {
      updateFields.genre = deriveGenre(data.narrative_style)
    }

    const castSourceChanged = [
      'title', 'description', 'seed_prompt', 'global_lore', 'opening_line', 'protagonist',
    ].some((key) => Object.prototype.hasOwnProperty.call(data, key) &&
      hasMeaningfulWorldEdit(existing, { [key]: data[key] }))
    if (castSourceChanged && effectiveKind !== 'group') {
      const protagonist = merged.protagonist as WorldTemplateDoc['protagonist'] | undefined
      updateFields.seed_cast = await extractTemplateCast({
        title: String(merged.title || ''),
        description: String(merged.description || ''),
        seedPrompt: String(merged.seed_prompt || ''),
        globalLore: String(merged.global_lore || ''),
        openingLine: typeof merged.opening_line === 'string' ? merged.opening_line : undefined,
        protagonistName: protagonist?.name,
      })
    }

    // If a new image was chosen (or cleared), promote or fall back to default.
    // The small copy always describes the cover beside it, so it is remade in
    // this write, or removed when one could not be made. A thumb never travels
    // in the body: the server owns it.
    delete updateFields.image_thumb_url
    let dropThumb = false
    if (typeof data.image_url === 'string' && data.image_url !== existing.image_url) {
      const imageUrl = await resolveTemplateImageUrl(data.image_url)
      const write = coverWrite(imageUrl, await makeCoverThumb(imageUrl))
      updateFields.image_url = write.set.image_url
      if (write.set.image_thumb_url) updateFields.image_thumb_url = write.set.image_thumb_url
      dropThumb = write.unset.image_thumb_url !== undefined
      deleteReplacedThumb(existing.image_thumb_url, write.set.image_thumb_url)
      if (existing.image_url && !isDefaultCoverUrl(existing.image_url)) {
        const oldKey = storageService.keyFromUrl(existing.image_url)
        if (oldKey) void storageService.delete(oldKey)
      }
    }

    if (existing.visibility === 'public' && existing.review_status === 'approved' &&
      hasMeaningfulWorldEdit(existing, updateFields)) {
      updateFields.review_status = 'pending'
      updateFields.submitted_at = new Date()
      updateFields.ever_approved = true
    }
    // A legacy published world is approved too, even before it has review fields.
    if (existing.is_published && existing.visibility === undefined &&
      hasMeaningfulWorldEdit(existing, updateFields)) {
      updateFields.visibility = 'public'
      updateFields.review_status = 'pending'
      updateFields.submitted_at = new Date()
      updateFields.ever_approved = true
    }

    const result = await worldTemplates().updateOne(
      {
        _id: tid,
        creator_id: creatorOid,
        visibility: existing.visibility ?? { $exists: false },
        review_status: existing.review_status ?? { $exists: false },
      },
      dropThumb
        ? { $set: updateFields, $unset: { image_thumb_url: '' as const } }
        : { $set: updateFields },
    )
    if (result.matchedCount === 0) {
      throw new HttpError(409, 'This world changed while you were editing. Please reopen it.', { code: 'world_changed' })
    }

    // An edit may have changed the text the calendar and opening place derive
    // from. Unchanged text hits the existing keys for two reads, no model call.
    void startWorldWarm(idString(tid))
    return { ...existing, ...updateFields } as WorldTemplateDoc
  },

  async publish(templateId: string, creatorId: string, visibility: 'private' | 'public' = 'private') {
    await requireIdentity(creatorId)
    const tid = parseObjectId(templateId)
    const creatorOid = parseObjectId(creatorId)

    const template = await worldTemplates().findOne({
      _id: tid,
      creator_id: creatorOid,
    })
    if (!template) throw new Error('Template not found')
    // A retired group is closed, exactly as if it no longer existed.
    if (template.retired_at) throw new HttpError(404, 'That group could not be found.')

    // A group goes to Explore only with every person's face on it: the players
    // read those faces before they open the room.
    if (template.kind === 'group' && visibility === 'public') {
      const faced = (template.seed_cast || []).every((member) => !!member.portrait?.asset_key)
      if (!faced) throw new HttpError(422, 'Every person needs a face before this group can be shared.', { code: 'group_needs_faces' })
    }

    const loreKey = idString(template._id)
    await embedLore(loreKey, template.global_lore || '')

    const update = publishReviewUpdate(template, visibility)
    const result = await worldTemplates().updateOne(
      {
        _id: tid,
        creator_id: creatorOid,
        visibility: template.visibility ?? { $exists: false },
        review_status: template.review_status ?? { $exists: false },
      },
      update as UpdateFilter<WorldTemplateDoc>,
    )
    if (result.matchedCount === 0) {
      throw new HttpError(409, 'This world changed while you were sharing it. Please reopen it.', { code: 'world_changed' })
    }
    return {
      success: true,
      visibility,
      ...('review_status' in update.$set ? { review_status: update.$set.review_status } : {}),
    }
  },

  async getById(templateId: string) {
    return worldTemplates().findOne({ _id: parseObjectId(templateId) })
  },

  async starter(userId: string): Promise<WorldTemplateDoc | null> {
    const filter = {
      is_published: true,
      ...(await moderationService.discoveryFilter(userId)),
      starter: true as const,
      kind: { $ne: 'group' as const },
    }
    const interests = await this.interestsFor(userId)
    const rows = await worldTemplates().find(filter).toArray()
    const ranked = rows.map((template) => ({
      id: idString(template._id),
      narrative_style: template.narrative_style,
      created_at: template.created_at,
      template,
    })).sort(forYouComparator(interests))
    return ranked[0]?.template ?? null
  },

  /**
   * The four (or `count`) starters a new player picks from: the same discovery
   * gate as `starter()`, minus anything already shown and anything this player
   * already has a save of, one per shelf where possible, in a stable per-player
   * shuffle — leaning toward the interests the player picked in onboarding.
   * Two extra reads, `template_id` and `preferences.interests` only.
   */
  async starterChoices(
    userId: string,
    count: number,
    excludeIds: readonly string[],
  ): Promise<WorldTemplateDoc[]> {
    const filter: Record<string, unknown> = {
      is_published: true,
      ...(await moderationService.discoveryFilter(userId)),
      starter: true as const,
      kind: { $ne: 'group' as const },
    }
    const excludeOids = excludeIds.map((id) => parseObjectId(id))
    if (excludeOids.length > 0) {
      // The discovery filter already excludes blocked templates with `_id.$nin`;
      // union the two so an exclude never discards a player's blocks.
      const blocked = (filter._id as { $nin?: ObjectId[] } | undefined)?.$nin ?? []
      filter._id = { $nin: [...blocked, ...excludeOids] }
    }

    const [rows, saved, interests] = await Promise.all([
      worldTemplates().find(filter).toArray(),
      worldInstances()
        .find({ player_id: parseObjectId(userId) }, { projection: { template_id: 1 } })
        .toArray(),
      this.interestsFor(userId),
    ])
    const savedIds = new Set(saved.map((instance) => idString(instance.template_id)))
    const candidates = rows.filter((template) => !savedIds.has(idString(template._id)))
    return orderStarterChoicesForInterests(candidates, userId, excludeIds, count, interests)
  },

  async listPublished(
    page: number = 1,
    limit: number = 20,
    search?: string,
    userId?: string,
    filters: TemplateListFilters = {},
  ) {
    // Discovery must never surface admin-hidden worlds, nor anything this
    // player has blocked. Merged in before the search terms so both a plain
    // listing and a search go through the same gate.
    const filter: Record<string, unknown> = {
      is_published: true,
      ...(await moderationService.discoveryFilter(userId)),
    }
    // Everything that narrows the set goes into $and so it composes with the
    // discovery filter's own $or.
    const clauses: Record<string, unknown>[] = []
    if (search) {
      // The player's words are literal: a "(" or "+" is a character, not a
      // pattern, so a stray bracket can never fail the search.
      const literal = escapeRegExp(search)
      const matches: Record<string, unknown>[] = [
        { title: { $regex: literal, $options: 'i' } },
        { description: { $regex: literal, $options: 'i' } },
      ]
      if (filters.searchLanguage) {
        const ids = await searchTemplateIds(filters.searchLanguage, search)
        if (ids.length) matches.push({ _id: { $in: ids } })
      }
      clauses.push({ $or: matches })
    }
    if (filters.kind) {
      // kind is absent on worlds written before characters existed; the model
      // treats those as 'world', so the Worlds filter must too.
      clauses.push(filters.kind === 'world'
        ? { $or: [{ kind: 'world' }, { kind: null }] }
        : { kind: filters.kind })
    }
    if (!filters.kind) clauses.push({ kind: { $ne: 'group' } })
    if (filters.genre) clauses.push(genreFilter(filters.genre))
    if (filters.styles?.length) filter.narrative_style = { $in: filters.styles }
    if (clauses.length > 0) filter.$and = clauses

    // Filters apply before the count, so a tab's badge and its list agree.
    const total = await worldTemplates().countDocuments(filter)
    const skip = (page - 1) * limit

    if ((filters.sort ?? 'foryou') === 'new') {
      const templates = await worldTemplates()
        .find(filter)
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .toArray()
      return { templates, total, page }
    }

    // For You is one mixed feed. Narrowing by kind, shelf or voice switches to
    // the ranked order below instead.
    if (!filters.kind && !filters.genre && !filters.styles?.length) {
      return { ...(await this.forYouPage(filter, total, skip, limit, userId)), page }
    }

    // Personalize ordering by the player's interests when signed in. Pure boost,
    // never a filter: an exact voice match outranks a same-family match, then
    // recency. Falls back to plain recency when there are no interests.
    const interests = userId ? await this.interestsFor(userId) : []
    if (interests.length > 0) {
      const family = familyExpandedKeys(interests)
      const templates = await worldTemplates()
        .aggregate<WorldTemplateDoc>([
          { $match: filter },
          {
            $addFields: {
              _interest_score: {
                $switch: {
                  branches: [
                    { case: { $in: ['$narrative_style', interests] }, then: 2 },
                    { case: { $in: ['$narrative_style', family] }, then: 1 },
                  ],
                  default: 0,
                },
              },
            },
          },
          { $sort: { _interest_score: -1, created_at: -1 } },
          { $skip: skip },
          { $limit: limit },
          { $project: { _interest_score: 0 } },
        ])
        .toArray()
      return { templates, total, page }
    }

    const templates = await worldTemplates()
      .find(filter)
      .sort({ created_at: -1 })
      .skip(skip)
      .limit(limit)
      .toArray()

    return { templates, total, page }
  },

  /**
   * The mixed For You page. Ordering is computed over the whole listed set and
   * then paged (see forYouOrder), so interests weight the feed without ever
   * splitting it into one genre.
   */
  async forYouPage(
    filter: Record<string, unknown>,
    total: number,
    skip: number,
    limit: number,
    userId?: string,
  ) {
    const interests = userId ? await this.interestsFor(userId) : []
    const rows = await worldTemplates()
      .find(filter, { projection: { genre: 1, narrative_style: 1, created_at: 1 } })
      .sort({ created_at: -1 })
      .skip(0)
      .limit(Math.max(total, 1))
      .toArray()
    const ordered = forYouOrder(
      rows.map((row) => ({
        id: idString(row._id),
        genre: row.genre,
        narrative_style: row.narrative_style,
        created_at: row.created_at,
      })),
      interests,
    )
    const pageIds = ordered.slice(skip, skip + limit).map((candidate) => parseObjectId(candidate.id))
    if (pageIds.length === 0) return { templates: [] as WorldTemplateDoc[], total }

    // The page's documents are fetched in one read and restored to the feed's
    // order; a database sort cannot reproduce a round-robin.
    const docs = await worldTemplates().find({ _id: { $in: pageIds } }).toArray()
    const byId = new Map(docs.map((doc) => [idString(doc._id), doc]))
    const templates = pageIds
      .map((id) => byId.get(idString(id)))
      .filter((doc): doc is WorldTemplateDoc => Boolean(doc))
    return { templates, total }
  },

  /**
   * The shelves and their counts, for the app's tab bar and filter sheet. Counts
   * use the same discovery gate as the list; a world written before the backfill
   * counts where its voice derives.
   */
  async listGenres(userId?: string | null, now: number = Date.now()) {
    const cacheKey = userId || ANONYMOUS_GENRE_CACHE_KEY
    const cached = genreCountCache.get(cacheKey)
    if (cached && now - cached.at < GENRE_CACHE_TTL_MS) {
      return { genres: cloneGenreCounts(cached.genres) }
    }

    const filter: Record<string, unknown> = {
      is_published: true,
      kind: { $ne: 'group' as const },
      ...(await moderationService.discoveryFilter(userId)),
    }
    const rows = await worldTemplates()
      .find(filter, { projection: { genre: 1, narrative_style: 1, kind: 1 } })
      .toArray()

    const counts = new Map<Genre, GenreCount>()
    for (const { key, label } of GENRES) {
      counts.set(key, { key, label, worlds: 0, characters: 0, styles: {} })
    }
    for (const row of rows) {
      const bucket = counts.get(resolveGenre(row.genre, row.narrative_style))!
      const isCharacter = row.kind === 'character'
      if (isCharacter) bucket.characters++
      else bucket.worlds++
      // A voice carries its own per-kind counts, so the sheet can offer only the
      // interests that match the Worlds or Characters option on screen.
      const voice = typeof row.narrative_style === 'string' ? row.narrative_style.trim() : ''
      if (voice) {
        const voiceCounts = bucket.styles[voice] ?? { worlds: 0, characters: 0 }
        bucket.styles[voice] = voiceCounts
        if (isCharacter) voiceCounts.characters++
        else voiceCounts.worlds++
      }
    }

    const genres = GENRES.map(({ key }) => counts.get(key)!)
    if (genreCountCache.size > 1000) {
      for (const [key, entry] of genreCountCache) {
        if (now - entry.at >= GENRE_CACHE_TTL_MS) genreCountCache.delete(key)
      }
    }
    genreCountCache.set(cacheKey, { at: now, genres })
    return { genres: cloneGenreCounts(genres) }
  },

  /** The signed-in player's saved interest keys (empty if none / not found). */
  async interestsFor(userId: string): Promise<string[]> {
    const user = await users().findOne(
      { _id: parseObjectId(userId) },
      { projection: { 'preferences.interests': 1 } },
    )
    const interests = user?.preferences?.interests
    return Array.isArray(interests) ? interests : []
  },

  async listByCreator(
    creatorId: string,
    page: number = 1,
    limit: number = 20,
    search?: string,
    kind?: 'group',
  ) {
    const filter: Record<string, unknown> = {
      creator_id: parseObjectId(creatorId),
      // The creator's list is worlds and characters; "Your groups" asks for them.
      // A retired group its owner deleted is gone from both.
      retired_at: { $exists: false },
      kind: kind === 'group' ? 'group' : { $ne: 'group' },
    }
    const term = search?.trim()
    if (term) {
      filter.$or = [
        { title: { $regex: term, $options: 'i' } },
        { description: { $regex: term, $options: 'i' } },
      ]
    }
    const safePage = Math.max(1, page)
    const safeLimit = Math.min(50, Math.max(1, limit))
    const [templates, total] = await Promise.all([
      worldTemplates()
      .find(filter)
      .sort({ updated_at: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .toArray()
      ,
      worldTemplates().countDocuments(filter),
    ])
    return {
      // A world from before kinds existed is a world; say so, so "Your groups"
      // can tell groups from worlds without knowing the model's default.
      // "Your groups" paints its fallback picture from these members, the same
      // preview shape the group's own read sends; no other list carries them.
      templates: templates.map((template) => ({
        ...template,
        kind: template.kind ?? 'world' as const,
        ...(kind === 'group' ? { members: groupPreviewMembers(template) } : {}),
      })),
      total,
      page: safePage,
    }
  },
}

async function embedLore(namespaceKey: string, loreText: string) {
  const chunks = chunkText(loreText, 500)

  const vectors = await Promise.all(
    chunks.map(async (chunk, i) => {
      const embedding = await embed(chunk)
      return {
        id: `lore_${namespaceKey}_${i}`,
        values: embedding,
        metadata: {
          text: chunk,
          type: 'lore',
          importance: 5,
          is_nsfw: false,
          created_at: new Date().toISOString(),
        },
      }
    }),
  )

  await vectorStore.replaceLore({ kind: 'lore', templateId: namespaceKey }, vectors)
}

function chunkText(text: string, maxChars: number): string[] {
  const sentences = text.split(/(?<=[.!?])\s+/)
  const chunks: string[] = []
  let current = ''

  for (const sentence of sentences) {
    if (current.length + sentence.length > maxChars && current.length > 0) {
      chunks.push(current.trim())
      current = ''
    }
    current += sentence + ' '
  }
  if (current.trim()) chunks.push(current.trim())

  return chunks
}
