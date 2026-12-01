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
  cacheInput,
  newAuthoredWarm,
  primeAuthoredWarm,
  runAuthoredBackground,
  translateAuthoredItems,
  type AuthoredLanguageWarm,
} from './group-chat/authored-language'
import { idString } from '../utils/mongo-id'
import type { StatDefinitionDoc, WorldTemplateDoc } from '../models/world-template.model'

/** The overlay keys the contract adds; never part of the stored document. */
interface WorldOverlay {
  title?: string
  description?: string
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

/**
 * Every text a world shows in a language, in payload order: its title, its
 * description, then each stat's key (the name) and its description. The stat
 * keys are translated as labels only — the engine keeps reading the keys.
 */
export function worldDisplayTexts(t: Partial<WorldTemplateDoc>): string[] {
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
 */
export async function localizeWorldTemplates<T extends Partial<WorldTemplateDoc>>(
  templates: T[],
  params: { entry?: ReplyLanguageEntry; requesterId?: string | null; statsOnly?: boolean },
  deps: WorldLanguageDeps = {},
): Promise<T[]> {
  if (!params.entry) return templates
  try {
    const entry = params.entry
    const ownedByRequester = (t: T) => Boolean(params.requesterId && idString(t.creator_id) === params.requesterId)
    const statsOnly = (t: T) => Boolean(params.statsOnly) || ownedByRequester(t)
    const texts = templates.flatMap((t) => statsOnly(t) ? Object.keys(t.base_stats_template ?? {}) : worldDisplayTexts(t))
    if (!texts.length) return templates

    const warm: AuthoredLanguageWarm = newAuthoredWarm()
    await (deps.prime ?? primeAuthoredWarm)(entry, texts, warm)

    return templates.map((template) => {
      const onlyStats = statsOnly(template)
      let changed = false
      const shown = (text: string): string => {
        const rendered = warm.values.get(cacheInput(entry, text)) ?? text
        if (rendered !== text) changed = true
        return rendered
      }

      const next = { ...template } as T & WorldOverlay
      if (!onlyStats) {
        if (typeof template.title === 'string') next.title = shown(template.title)
        if (typeof template.description === 'string') next.description = shown(template.description)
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
 * Fill a world's translations in the background, one batch per language. Never
 * awaited by a request: a publish answers at once, and a read that arrives
 * before a text is filled serves English.
 */
export function warmWorldLanguage(
  template: Partial<WorldTemplateDoc>,
  entries: ReplyLanguageEntry[],
  deps: { translate?: typeof translateAuthoredItems } = {},
): void {
  const items = worldDisplayTexts(template).map((text) => ({ text }))
  for (const entry of entries) {
    runAuthoredBackground((deps.translate ?? translateAuthoredItems)({ entry, items }))
  }
}
