/**
 * THE WORLD'S AUTHORED TEXT IN THE APP'S LANGUAGE (§2.1 of
 * `everlore-docs/phases/app-language.md`).
 *
 * A published world's title, description and stat names/descriptions are
 * authored once, in one language. Explore and the world page show them in the
 * app's language, while everything that decides what HAPPENED keeps reading the
 * authored text — the same split as a live group turn.
 *
 * Translations use the solo cache (`world_derivations`, content-hash key), the
 * same keys as the group's authored text. A page primes every text it needs with
 * ONE read and NEVER waits: a miss serves the authored text, and the
 * translation is written by the fill or by a publish, never by a payload.
 *
 * English is untouched: no entry means the caller is English, and the array is
 * returned as it came in, with no read and no copy.
 */
import {
  effectiveReplyLanguage,
  type ReplyLanguageEntry,
} from '../utils/reply-language'
import {
  authoredItemKey,
  cacheInput,
  memberGender,
  newAuthoredWarm,
  openingLineItems,
  primeAuthoredWarm,
  runAuthoredBackground,
  translateAuthoredItems,
  type AuthoredGender,
  type AuthoredItem,
  type AuthoredLanguageDeps,
  type AuthoredLanguageWarm,
} from './group-chat/authored-language'
import { mongoColl } from '../config/mongo'
import { idString } from '../utils/mongo-id'
import { accentBlindPattern } from '../utils/name-match'
import { log } from '../utils/logger'
import type { ObjectId } from 'mongodb'
import type { WorldTextTranslationDoc } from '../models/world-text-translation.model'
import type { StatDefinitionDoc, WorldTemplateDoc } from '../models/world-template.model'

/** A shown member's translatable text. The name is never translated, but it is
 *  how the member is matched to the stored cast that carries its gender. */
interface WorldMemberRef {
  role?: unknown
  name?: unknown
}

/** The overlay keys the contract adds; never part of the stored document. */
interface WorldOverlay {
  title?: string
  description?: string
  global_lore?: string
  opening_line?: string
  scene_tags?: string[]
  members?: WorldMemberRef[]
  base_stats_template?: Record<string, StatDefinitionDoc>
  stat_labels?: Record<string, string>
  display_language?: string
}

/**
 * The app's language, from its one header. Absent, English, off or unknown is
 * English, and `effectiveReplyLanguage` is the only judge of that.
 */
export function appLanguageEntry(
  header: unknown,
  enabledCodes?: readonly string[],
): ReplyLanguageEntry | undefined {
  return typeof header === 'string'
    ? effectiveReplyLanguage(header.trim().toLowerCase(), enabledCodes)
    : undefined
}

/** The name a member's stored cast entry is matched by: trimmed, caseless. */
const castName = (value: unknown): string => String(value ?? '').trim().toLowerCase()

/**
 * The gender of the stored cast entry whose name is the member's, when the
 * caller knows which world the payload came from. The public payload never
 * carries it, and English must stay byte-identical, so it is looked up here.
 */
function sourceGender(
  source: Partial<WorldTemplateDoc> | undefined,
  name: unknown,
): AuthoredGender | undefined {
  const wanted = castName(name)
  if (!wanted || !Array.isArray(source?.seed_cast)) return undefined
  for (const entry of source.seed_cast) {
    if (castName(entry?.name) !== wanted) continue
    const gender = memberGender(entry)
    if (gender) return gender
  }
  return undefined
}

/**
 * The roles a group's cards show, each with its member's gender when known: a
 * public group payload carries them on `members` (and the stored world the
 * payload was built from supplies the genders), a stored group on `seed_cast`.
 * Any other kind shows none — a solo world's cast is never displayed, so it is
 * never translated. Non-blank strings only, in order. Names are never roles and
 * are never collected.
 */
export function worldRoleItems(
  t: Partial<WorldTemplateDoc> & { members?: WorldMemberRef[] },
  source?: Partial<WorldTemplateDoc>,
): AuthoredItem[] {
  const items: AuthoredItem[] = []
  if (Array.isArray(t.members)) {
    for (const member of t.members) {
      const role = member?.role
      if (typeof role !== 'string' || !role.trim()) continue
      const gender = sourceGender(source, (member as { name?: unknown })?.name)
      items.push(gender ? { text: role, gender } : { text: role })
    }
    return items
  }
  if (t.kind === 'group') {
    for (const entry of t.seed_cast ?? []) {
      const role = entry?.role
      if (typeof role !== 'string' || !role.trim()) continue
      const gender = memberGender(entry)
      items.push(gender ? { text: role, gender } : { text: role })
    }
    return items
  }
  return []
}

/** Just the role texts, for callers and audits that only need the strings. */
export function worldRoleTexts(
  t: Partial<WorldTemplateDoc> & { members?: WorldMemberRef[] },
): string[] {
  return worldRoleItems(t).map((item) => item.text)
}

/**
 * Every text a world shows in a language, in payload order: its title, its
 * description, each stat's key (the name) and its description, then each scene
 * tag. Member roles are their own pass (`worldRoleItems`), because each one
 * carries its member's gender into the translator. The stat keys are translated
 * as labels only — the engine keeps reading the keys.
 */
export function worldDisplayTexts(
  t: Partial<WorldTemplateDoc> & { members?: WorldMemberRef[] },
): string[] {
  const texts: string[] = []
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) texts.push(value)
  }
  add(t.title)
  add(t.description)
  for (const [key, def] of Object.entries(t.base_stats_template ?? {})) {
    add(key)
    add(def?.description)
  }
  for (const tag of Array.isArray(t.scene_tags) ? t.scene_tags : []) add(tag)
  return texts
}

/** The world page's own texts: small, so chunks carry several of them. */
export const WORLD_TEXT_DEPS = { chunkSize: 4, maxTokens: 6000, budgetMs: 60_000, splitOnFailure: true } as const
/** A group's opening is one short conversation: its lines are translated together. */
export const WORLD_OPENING_DEPS = { chunkSize: 8, maxTokens: 6000, budgetMs: 60_000, splitOnFailure: true } as const
/** A world's lore is one long text: alone it gets the largest cap and budget. */
export const WORLD_LORE_DEPS = { chunkSize: 1, maxTokens: 8000, budgetMs: 90_000, splitOnFailure: false } as const

/**
 * The long texts a world's page shows: its lore, then its opening, each only
 * when it has one. Chunk 1 keeps each on its own call.
 */
export function worldLongTexts(t: Partial<WorldTemplateDoc>): string[] {
  const texts: string[] = []
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) texts.push(value)
  }
  add(t.global_lore)
  add(t.opening_line)
  return texts
}

export interface WorldLanguageDeps {
  /** Injected in audits so the overlay never touches Mongo. */
  prime?: typeof primeAuthoredWarm
}

/**
 * A page of worlds in the app's language, with ONE cache read for all of them.
 *
 * A world the requester created keeps its own words: player-written text is
 * shown as written. Only its stat NAMES are shown in the app's language
 * (`stat_labels`, owner 2026-12-02), because a quick-add stat saves an English
 * key the creator never typed. `statsOnly` applies that to every world, for the
 * owner's authoring read, which must never carry translated text back into an
 * edit form. A world with nothing translated keeps its own object and gains no
 * field, so English is byte-identical and an all-miss page allocates nothing.
 * An overlay failure must never fail Explore: the authored array comes back.
 *
 * `sources[i]` is the stored world `templates[i]` was built from: the public
 * group payload carries no member gender, and a role is rendered in its own
 * member's gender, so it is read from there by name. With no `sources` the
 * roles are looked up by their plain key only, exactly as before.
 */
export async function localizeWorldTemplates<T extends Partial<WorldTemplateDoc> & { members?: WorldMemberRef[] }>(
  templates: T[],
  params: {
    entry?: ReplyLanguageEntry
    requesterId?: string | null
    statsOnly?: boolean
    sources?: ReadonlyArray<Partial<WorldTemplateDoc> | null | undefined>
  },
  deps: WorldLanguageDeps = {},
): Promise<T[]> {
  if (!params.entry) return templates
  try {
    const entry = params.entry
    const ownedByRequester = (t: T) => Boolean(params.requesterId && idString(t.creator_id) === params.requesterId)
    const statsOnly = (t: T) => Boolean(params.statsOnly) || ownedByRequester(t)
    const shownTexts = templates.flatMap((t) => statsOnly(t)
      ? Object.keys(t.base_stats_template ?? {})
      : [...worldDisplayTexts(t), ...worldLongTexts(t)])
    const roleItems = templates.flatMap((t, index) => statsOnly(t) ? [] : worldRoleItems(t, params.sources?.[index] ?? undefined))
    if (!shownTexts.length && !roleItems.length) return templates

    const warm: AuthoredLanguageWarm = newAuthoredWarm()
    // The roles as items (their gender is part of the key) AND as plain texts, so
    // the plain-key fallback is warm too and still costs this one read.
    await (deps.prime ?? primeAuthoredWarm)(entry, [...shownTexts, ...roleItems, ...roleItems.map((item) => item.text)], warm)

    return templates.map((template, index) => {
      const onlyStats = statsOnly(template)
      const source = params.sources?.[index] ?? undefined
      let changed = false
      const shown = (text: string): string => {
        const rendered = warm.values.get(cacheInput(entry, text)) ?? text
        if (rendered !== text) changed = true
        return rendered
      }
      // A member's role is rendered in that member's gender when the stored cast
      // knows it; a plain key stays the fallback, and a miss stays as written.
      const shownRole = (role: string, gender?: AuthoredGender): string => {
        const rendered = (gender ? warm.values.get(cacheInput(entry, role, gender)) : undefined)
          ?? warm.values.get(cacheInput(entry, role))
          ?? role
        if (rendered !== role) changed = true
        return rendered
      }

      const next = { ...template } as T & WorldOverlay
      if (!onlyStats) {
        if (typeof template.title === 'string') next.title = shown(template.title)
        if (typeof template.description === 'string') next.description = shown(template.description)
        if (typeof template.global_lore === 'string') next.global_lore = shown(template.global_lore)
        if (typeof template.opening_line === 'string') next.opening_line = shown(template.opening_line)
        if (Array.isArray(template.scene_tags)) next.scene_tags = template.scene_tags.map((tag) => typeof tag === 'string' ? shown(tag) : tag)
        // Only a group's roles travel on the payload; a member's name and face
        // are never translated, so they ride through untouched.
        if (Array.isArray(template.members)) {
          next.members = template.members.map((m) => {
            if (!m || typeof m.role !== 'string') return m
            const gender = sourceGender(source, m.name)
            return { ...m, role: shownRole(m.role, gender) }
          })
        }
        const stats: Record<string, StatDefinitionDoc> = {}
        for (const [key, def] of Object.entries(template.base_stats_template ?? {})) {
          stats[key] = typeof def.description === 'string' ? { ...def, description: shown(def.description) } : def
        }
        if (template.base_stats_template) next.base_stats_template = stats
      }
      const statKeys = Object.keys(template.base_stats_template ?? {})
      if (statKeys.length) {
        const labels: Record<string, string> = {}
        for (const key of statKeys) labels[key] = shown(key)
        next.stat_labels = labels
      }
      if (!changed) return template
      // Stats-only: the world's own text is unchanged, so it isn't "in" the language.
      if (!onlyStats) next.display_language = entry.code
      return next
    })
  } catch {
    return templates
  }
}

/**
 * Worlds whose title alone is shown beside something else (a chat row, a
 * keepsake, a blocked world), with that title in the app's language. Only the
 * title is looked up, never the lore a stored world also carries. The
 * requester's own worlds keep their words; an unchanged row keeps its object.
 */
export async function localizeWorldTitles<T extends { title?: string; creator_id?: WorldTemplateDoc['creator_id'] }>(
  worlds: T[],
  params: { entry?: ReplyLanguageEntry; requesterId?: string | null },
  deps: WorldLanguageDeps = {},
): Promise<T[]> {
  if (!params.entry || !worlds.length) return worlds
  const thin: Array<Partial<WorldTemplateDoc>> = worlds.map((world) => ({ title: world.title, creator_id: world.creator_id }))
  const shown = await localizeWorldTemplates(thin, params, deps)
  return worlds.map((world, index) => shown[index] === thin[index] ? world : { ...world, title: shown[index].title })
}

/**
 * The rows of a list that carry a world's template summary ("Tus Reinos", the
 * realm's stories, a world's play status), with each summary shown in the app's
 * language. The summary is the same projection the world page uses, so the same
 * overlay applies — but the requester's own worlds stay as written and the
 * stats-only rule does not apply: a row is a card, not an edit form.
 *
 * One overlay call for the whole page, and every row that came back unchanged
 * keeps its own object, so English and an all-miss page allocate nothing. A
 * group row is skipped: a group follows its chat's language, never the app's.
 * Never throws — a failed overlay leaves the list as it came in.
 */
export async function localizeTemplateRows<R extends { template?: unknown }>(
  rows: R[],
  params: { entry?: ReplyLanguageEntry; requesterId?: string | null },
  deps: WorldLanguageDeps = {},
): Promise<R[]> {
  if (!params.entry) return rows
  try {
    const indexes: number[] = []
    const templates: Array<Partial<WorldTemplateDoc>> = []
    rows.forEach((row, index) => {
      const template = row?.template
      if (!template || typeof template !== 'object' || (template as { kind?: unknown }).kind === 'group') return
      indexes.push(index)
      templates.push(template as Partial<WorldTemplateDoc>)
    })
    if (!templates.length) return rows

    const shown = await localizeWorldTemplates(templates, { entry: params.entry, requesterId: params.requesterId }, deps)
    let changed = false
    const out = rows.slice()
    indexes.forEach((rowIndex, i) => {
      if (shown[i] === templates[i]) return
      changed = true
      out[rowIndex] = { ...rows[rowIndex], template: shown[i] }
    })
    return changed ? out : rows
  } catch (err) {
    log.warn('world_language.rows_failed', { error: (err as Error).message })
    return rows
  }
}

interface WorldTranslateDeps extends AuthoredLanguageDeps {
  /** The batch translator, injectable so an audit never touches the network. */
  translate?: typeof translateAuthoredItems
}

/**
 * Fill every text a world shows in one language: the page's texts, its lore,
 * its member roles (each in its own member's gender), a group's opening lines,
 * then the search document Explore reads. Cached texts cost nothing, so a re-run only backfills the
 * search store. Never awaited by a request.
 */
export async function translateWorld(
  template: Partial<WorldTemplateDoc>,
  entry: ReplyLanguageEntry,
  deps: WorldTranslateDeps = {},
): Promise<void> {
  const { translate, ...modelDeps } = deps
  const translateItems = translate ?? translateAuthoredItems
  const shown = await translateItems(
    { entry, items: worldDisplayTexts(template).map((text) => ({ text })) },
    { ...WORLD_TEXT_DEPS, ...modelDeps },
  )
  await translateItems(
    { entry, items: worldLongTexts(template).map((text) => ({ text })) },
    { ...WORLD_LORE_DEPS, ...modelDeps },
  )
  // Roles are their own pass: a stored world's cast carries each member's
  // gender, so a woman's role is rendered in her own form.
  const roles = worldRoleItems(template)
  if (roles.length) await translateItems({ entry, items: roles }, { ...WORLD_TEXT_DEPS, ...modelDeps })
  // A group's first messages are read by create from this same cache: filled
  // here, a player who writes in this language never waits for them.
  if (template.kind === 'group' && template.opening_lines?.length) {
    const opening = openingLineItems(template.opening_lines, template.seed_cast ?? [])
    await translateItems({ entry, ...opening }, { ...WORLD_OPENING_DEPS, ...modelDeps })
  }
  await storeWorldSearchText(template, entry, shown)
}

/**
 * A world's shown title and description, stored per language so Explore can
 * search them. Never throws: this row is an index, not a source of truth.
 */
export async function storeWorldSearchText(
  template: Partial<WorldTemplateDoc>,
  entry: ReplyLanguageEntry,
  shown: Map<string, string>,
  deps: { upsert?: (doc: WorldTextTranslationDoc) => Promise<void> } = {},
): Promise<void> {
  try {
    const title = shown.get(authoredItemKey({ text: String(template.title ?? '') })) ?? template.title
    const description = shown.get(authoredItemKey({ text: String(template.description ?? '') })) ?? template.description
    if (title === template.title && description === template.description) return
    const id = template._id
    if (!id) return
    const doc: WorldTextTranslationDoc = {
      _id: `${idString(id)}:${entry.code}`,
      template_id: id,
      lang: entry.code,
      title: typeof title === 'string' ? title : '',
      description: typeof description === 'string' ? description : '',
      updated_at: new Date(),
    }
    await (deps.upsert ?? (async (row: WorldTextTranslationDoc) => {
      await mongoColl.worldTextTranslations().replaceOne({ _id: row._id }, row, { upsert: true })
    }))(doc)
  } catch (err) {
    log.warn('world_text_translations.store_failed', { code: entry.code, error: (err as Error).message })
  }
}

/** A finder seam, so an audit reads the query without Mongo. */
export type WorldSearchFinder = (
  filter: { lang: string; $or: Array<Record<string, RegExp>> },
  options: { projection: Record<string, number> },
) => Promise<Array<{ template_id: ObjectId }>>

/**
 * The worlds whose shown title or description matches, in one language. The
 * term is literal (a "+" is a plus, not a regex), caseless and accent-blind; an empty term or a
 * failed read matches nothing, so a search never fails Explore.
 */
export async function searchTemplateIds(
  entry: ReplyLanguageEntry,
  term: string,
  deps: { find?: WorldSearchFinder } = {},
): Promise<ObjectId[]> {
  const trimmed = String(term ?? '').trim()
  if (!trimmed) return []
  try {
    const re = new RegExp(accentBlindPattern(trimmed), 'i')
    const find: WorldSearchFinder = deps.find ?? (async (filter, options) => {
      const rows = await mongoColl.worldTextTranslations().find(filter, { projection: options.projection }).limit(200).toArray()
      return rows.map((row) => ({ template_id: row.template_id }))
    })
    const rows = await find({ lang: entry.code, $or: [{ title: re }, { description: re }] }, { projection: { template_id: 1 } })
    return rows.map((row) => row.template_id)
  } catch (err) {
    log.warn('world_text_translations.search_failed', { code: entry.code, error: (err as Error).message })
    return []
  }
}

/**
 * Fill a world's translations in the background, one batch per language. Never
 * awaited by a request: a publish answers at once, and a read that arrives
 * before a text is filled serves English.
 */
export function warmWorldLanguage(
  template: Partial<WorldTemplateDoc>,
  entries: ReplyLanguageEntry[],
  deps: { translate?: typeof translateAuthoredItems } = {},
): void {
  for (const entry of entries) {
    runAuthoredBackground(translateWorld(template, entry, { translate: deps.translate }))
  }
}
