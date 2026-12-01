/**
 * WHAT THE STORY GENERATED IN THE SAVE'S LANGUAGE (§4.0 of
 * `everlore-docs/phases/app-language.md`).
 *
 * Memories, the recap, threads, relationships, card memories and places are
 * written once, in English, and the engine keeps reading them that way. The
 * Archive shows them in the save's language through the same content-keyed
 * cache as world text: a read primes every text it needs with ONE query and
 * NEVER waits — a miss serves the English text, and the translation is written
 * by a background fill. New memories are also warmed right after the memory
 * job writes them.
 *
 * Names are never translated: they are handed to the fill as PEOPLE to spell
 * exactly, and no path below ever names a person.
 *
 * English is untouched: no entry means the caller is English, and the response
 * comes back as it came in — same reference, no read and no copy.
 *
 * A path is a JSON-ish route to a string:
 *   - segments are split on `.`;
 *   - `name` reads/writes that field;
 *   - `name[]` means the field is an array and the rest of the path applies to
 *     each element;
 *   - a leading `[]` means the value itself is an array;
 *   - a path ending in `name[]` means each element of that array is the string.
 * Anything that is not the expected type at any step is skipped silently, so a
 * payload that changes shape serves English rather than failing a read.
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
import { mongoColl } from '../config/mongo'
import { parseObjectId } from '../utils/mongo-id'
import { log } from '../utils/logger'

/** The batch shape every Archive fill uses (chunk 8, shared with world text). */
export const ARCHIVE_TEXT_DEPS = { chunkSize: 8, maxTokens: 6000, budgetMs: 60_000, splitOnFailure: true } as const

/** Most texts one background fill is asked to translate. */
export const ARCHIVE_MISS_CAP = 80

/**
 * The strings each Archive response shows in a language. Story prose, evidence
 * quotes, moment/event previews and names are deliberately absent: the prose is
 * already in the save's language and names are never translated.
 */
export const ARCHIVE_PATHS = {
  memories: ['[].text', '[].location_name'],
  recap: ['open_threads[].text', 'bonds[].disposition', 'where', 'current_place'],
  threads: ['open[].text', 'resolved[].text'],
  relationships: ['characters[].role', 'characters[].disposition', 'characters[].moments[].label'],
  characterMemories: ['character.role', 'memories[].text'],
  locations: ['current_location.name', 'places[].name'],
  locationJournal: ['location.name', 'location.permanent_facts[]', 'location.current_state[]', 'memories[].text'],
} as const

/** One parsed path segment: a field name (absent for a leading `[]`) and whether it is an array. */
interface PathStep {
  name?: string
  array: boolean
}

function parsePath(path: string): PathStep[] {
  const steps: PathStep[] = []
  for (const raw of path.split('.')) {
    const segment = raw.trim()
    if (!segment) continue
    if (segment === '[]') {
      steps.push({ array: true })
    } else if (segment.endsWith('[]')) {
      const name = segment.slice(0, -2)
      if (name) steps.push({ name, array: true })
    } else {
      steps.push({ name: segment, array: false })
    }
  }
  return steps
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Every non-blank string at these paths, in payload order. */
export function collectArchiveTexts(value: unknown, paths: readonly string[]): string[] {
  const texts: string[] = []
  const walk = (node: unknown, steps: PathStep[], index: number): void => {
    if (index >= steps.length) {
      if (typeof node === 'string' && node.trim()) texts.push(node)
      return
    }
    const step = steps[index]
    if (step.name === undefined) {
      if (!Array.isArray(node)) return
      for (const item of node) walk(item, steps, index + 1)
      return
    }
    if (!isRecord(node)) return
    const child = node[step.name]
    if (!step.array) {
      walk(child, steps, index + 1)
      return
    }
    if (!Array.isArray(child)) return
    for (const item of child) walk(item, steps, index + 1)
  }
  for (const path of paths) {
    const steps = parsePath(path)
    if (steps.length) walk(value, steps, 0)
  }
  return texts
}

/**
 * Copy-on-write: a container is copied only when something under it changed, so
 * an all-English or all-missed payload comes back as the SAME reference at every
 * level. Never adds or removes a key or an element.
 */
export function replaceArchiveTexts<T>(value: T, paths: readonly string[], shown: (text: string) => string): T {
  const rewrite = (node: unknown, steps: PathStep[], index: number): unknown => {
    if (index >= steps.length) {
      return typeof node === 'string' ? shown(node) : node
    }
    const step = steps[index]
    if (step.name === undefined) {
      if (!Array.isArray(node)) return node
      let changed = false
      const next = node.map((item) => {
        const rendered = rewrite(item, steps, index + 1)
        if (rendered !== item) changed = true
        return rendered
      })
      return changed ? next : node
    }
    if (!isRecord(node)) return node
    const child = node[step.name]
    let nextChild: unknown = child
    if (step.array) {
      if (!Array.isArray(child)) return node
      let changed = false
      nextChild = child.map((item) => {
        const rendered = rewrite(item, steps, index + 1)
        if (rendered !== item) changed = true
        return rendered
      })
      if (!changed) return node
    } else {
      nextChild = rewrite(child, steps, index + 1)
      if (nextChild === child) return node
    }
    return { ...node, [step.name]: nextChild }
  }

  let next: unknown = value
  for (const path of paths) {
    const steps = parsePath(path)
    if (steps.length) next = rewrite(next, steps, 0)
  }
  return next as T
}

/**
 * The language a save's Archive is shown in: a solo save's effective
 * `reply_language`, undefined for English/unset/off/unknown and for a group save
 * (groups have their own authored-language path). Never throws.
 */
export async function archiveLanguageFor(
  instanceId: string,
  deps: { find?: (id: string) => Promise<{ reply_language?: string; group_state?: unknown } | null> } = {},
): Promise<ReplyLanguageEntry | undefined> {
  try {
    const find = deps.find ?? (async (id: string) => mongoColl.worldInstances().findOne(
      { _id: parseObjectId(id) },
      { projection: { reply_language: 1, group_state: 1 } },
    ))
    const doc = await find(instanceId)
    if (doc?.group_state != null) return undefined
    return effectiveReplyLanguage(doc?.reply_language)
  } catch {
    return undefined
  }
}

export interface ArchiveLanguageDeps {
  language?: typeof archiveLanguageFor
  prime?: typeof primeAuthoredWarm
  fill?: (instanceId: string, entry: ReplyLanguageEntry, texts: string[]) => void
}

/**
 * One Archive response in the save's language. The entry is read first, so an
 * English, group or unknown save returns the value it was given without a cache
 * read. Otherwise ONE prime reads every text the response needs; a hit is shown,
 * the distinct misses (capped) go to a background fill, and an overlay failure
 * serves the English payload. Never waits for a model.
 */
export async function localizeArchive<T>(
  instanceId: string,
  value: T,
  paths: readonly string[],
  deps: ArchiveLanguageDeps = {},
): Promise<T> {
  const entry = await (deps.language ?? archiveLanguageFor)(instanceId)
  if (!entry) return value
  try {
    const texts = collectArchiveTexts(value, paths)
    if (!texts.length) return value

    const warm: AuthoredLanguageWarm = newAuthoredWarm()
    await (deps.prime ?? primeAuthoredWarm)(entry, texts, warm)

    const misses: string[] = []
    const seen = new Set<string>()
    for (const text of texts) {
      const key = cacheInput(entry, text)
      const rendered = warm.values.get(key)
      // The real prime stores the source text on a miss, so an unanswered text
      // and one answered with itself (English) are the same thing here.
      if (rendered !== undefined && rendered !== text) continue
      if (seen.has(key)) continue
      seen.add(key)
      misses.push(text)
    }
    if (misses.length) {
      (deps.fill ?? fillArchiveTexts)(instanceId, entry, misses.slice(0, ARCHIVE_MISS_CAP))
    }

    return replaceArchiveTexts(value, paths, (text) => warm.values.get(cacheInput(entry, text)) ?? text)
  } catch (err) {
    log.warn('archive_language.overlay_failed', { code: entry.code, error: (err as Error).message })
    return value
  }
}

/**
 * Translate the names the save already knows, so the fill spells them exactly.
 * Never throws: a failed read is simply no PEOPLE list.
 */
async function archivePeople(instanceId: string): Promise<string[]> {
  try {
    const rows = await mongoColl.characters()
      .find({ instance_id: parseObjectId(instanceId) }, { projection: { canonical_name: 1, aliases: 1 } })
      .limit(200)
      .toArray()
    const names: string[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      for (const raw of [row.canonical_name, ...(row.aliases ?? [])]) {
        const name = typeof raw === 'string' ? raw.trim() : ''
        if (!name || seen.has(name)) continue
        seen.add(name)
        names.push(name)
      }
    }
    return names
  } catch {
    return []
  }
}

/**
 * Fill these texts in the background, one batch, never awaited by a request.
 * Returns at once; a failure is logged by `runAuthoredBackground`.
 */
export function fillArchiveTexts(
  instanceId: string,
  entry: ReplyLanguageEntry,
  texts: string[],
  deps: { people?: (instanceId: string) => Promise<string[]>; translate?: typeof translateAuthoredItems } = {},
): void {
  runAuthoredBackground((async () => {
    const people = await (deps.people ?? archivePeople)(instanceId)
    await (deps.translate ?? translateAuthoredItems)(
      { entry, items: texts.map((text) => ({ text })), people },
      { ...ARCHIVE_TEXT_DEPS },
    )
  })())
}

/**
 * Warm the memories a turn just wrote, so a new save never shows English on its
 * first open. Never throws and never awaited: the memory job is not held by a
 * translation.
 */
export async function warmArchiveTexts(
  instanceId: string,
  texts: string[],
  deps: { language?: typeof archiveLanguageFor; fill?: typeof fillArchiveTexts } = {},
): Promise<void> {
  try {
    const wanted = texts.filter((text) => typeof text === 'string' && text.trim())
    if (!wanted.length) return
    const entry = await (deps.language ?? archiveLanguageFor)(instanceId)
    if (!entry) return
    ;(deps.fill ?? fillArchiveTexts)(instanceId, entry, wanted.slice(0, ARCHIVE_MISS_CAP))
  } catch (err) {
    log.warn('archive_language.warm_failed', { error: (err as Error).message })
  }
}
