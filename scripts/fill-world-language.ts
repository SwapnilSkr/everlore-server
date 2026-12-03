/**
 * Fill every listed world's authored text in each enabled app language, once.
 *
 * Explore and the world page overlay a world's title, description and stat
 * names from the translation cache (`world_derivations`, the group's authored
 * keys) and never call a model. This script is what fills that cache: publishing
 * a world warms it in the background, and this fills the ones already published.
 *
 * Dry run by default: prints how many worlds, how many distinct texts and how
 * many lore texts per language, their characters and an estimated cost. It
 * never calls a model and never writes (not even an index). It also counts the
 * group members with no stored gender: their roles would be rendered in the
 * default form, so give them one before a `--write`. `--write` translates one world at a
 * time (page texts, lore, roles, a group's opening, then the Explore search row), and refuses
 * (exit 2) when a run would exceed `--max-texts N` (default 4000) distinct
 * texts × languages, lore included. Cached texts cost nothing, so a re-run
 * only backfills the search store.
 *
 *   bun --no-env-file run scripts/fill-world-language.ts                 # dry run
 *   bun --no-env-file run scripts/fill-world-language.ts --write --lang pt,es
 *
 * Cost assumption, only for the dry-run figure: 1 token ≈ 4 characters, both
 * directions charged, 2e-6 USD per token (the metadata model's order of
 * magnitude), input/output weighted at 0.6. The provider's real cost is on the
 * generation log; this figure is a ceiling, not a bill.
 */
import { connectMongo, mongoColl } from '../src/config/mongo'
import { enabledReplyLanguages } from '../src/utils/reply-language'
import { openingLineItems, authoredItemKey } from '../src/services/group-chat/authored-language'
import { translateWorld, worldDisplayTexts, worldLongTexts, worldRoleItems } from '../src/services/world-language.service'
import { discoveryReviewFilter } from '../src/utils/world-review'
import type { WorldTemplateDoc } from '../src/models/world-template.model'

const HELP = `Fill every listed world's authored text in each enabled app language.

  --lang pt,es          languages to fill (default: the enabled REPLY_LANGUAGES)
  --write               make the calls and store them (default: dry run)
  --max-texts N         refuse a --write above N distinct texts x languages (default 4000)
  --limit-templates N   read at most N listed worlds
  --help                this text; needs no database`

const DEFAULT_MAX_TEXTS = 4000
const USD_PER_CHAR_LANGUAGE = (1 / 4) * 2 * 1e-6 * 0.6

interface Options {
  langs: string[] | null
  write: boolean
  maxTexts: number
  limitTemplates?: number
  help: boolean
}

function positiveInteger(raw: string, flag: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${flag} needs a positive integer`)
  return value
}

function parseOptions(argv: string[]): Options {
  const options: Options = { langs: null, write: false, maxTexts: DEFAULT_MAX_TEXTS, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--write') options.write = true
    else if (arg === '--max-texts') options.maxTexts = positiveInteger(argv[++i], '--max-texts')
    else if (arg === '--limit-templates') options.limitTemplates = positiveInteger(argv[++i], '--limit-templates')
    else if (arg === '--lang') {
      const langs = String(argv[++i] ?? '').split(',').map((code) => code.trim().toLowerCase()).filter(Boolean)
      if (!langs.length) throw new Error('--lang needs at least one code')
      options.langs = langs
    } else throw new Error(`Unknown option: ${arg}`)
  }
  return options
}

/** The distinct texts a page of worlds shows, in payload order. */
function distinctTexts(templates: Partial<WorldTemplateDoc>[]): string[] {
  const seen = new Set<string>()
  const texts: string[] = []
  for (const template of templates) {
    for (const text of worldDisplayTexts(template)) {
      if (seen.has(text)) continue
      seen.add(text)
      texts.push(text)
    }
  }
  return texts
}

/** The distinct lore texts a page of worlds shows, in payload order. */
function distinctLongTexts(templates: Partial<WorldTemplateDoc>[]): string[] {
  const seen = new Set<string>()
  const texts: string[] = []
  for (const template of templates) {
    for (const text of worldLongTexts(template)) {
      if (seen.has(text)) continue
      seen.add(text)
      texts.push(text)
    }
  }
  return texts
}

/** The distinct group roles a page of worlds shows, in payload order. */
function distinctRoleTexts(templates: Partial<WorldTemplateDoc>[]): string[] {
  const seen = new Set<string>()
  const texts: string[] = []
  for (const template of templates) {
    for (const item of worldRoleItems(template)) {
      if (seen.has(item.text)) continue
      seen.add(item.text)
      texts.push(item.text)
    }
  }
  return texts
}

/** The distinct lines every group opens with, each with its speaker's gender. */
function distinctOpeningTexts(templates: Partial<WorldTemplateDoc>[]): string[] {
  const items = templates.flatMap((template) => template.kind === 'group'
    ? openingLineItems(template.opening_lines ?? [], template.seed_cast ?? []).items
    : [])
  return [...new Map(items.map((item) => [authoredItemKey(item), item.text])).values()]
}

async function main() {
  const options = parseOptions(Bun.argv.slice(2))
  if (options.help) {
    console.log(HELP)
    return
  }

  const enabled = enabledReplyLanguages()
  const wanted = options.langs ?? enabled.map((entry) => entry.code)
  const entries = wanted.map((code) => enabled.find((entry) => entry.code === code))
  const unknown = wanted.filter((code, index) => !entries[index])
  if (unknown.length) {
    throw new Error(`Not an enabled language: ${unknown.join(', ')} (enabled: ${enabled.map((entry) => entry.code).join(', ') || 'none'})`)
  }
  const languages = entries.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
  if (!languages.length) {
    console.log('No app language is enabled (REPLY_LANGUAGES is empty). Nothing to fill.')
    return
  }

  // Connecting creates indexes, which is a write: a dry run must not.
  await connectMongo({ readOnly: !options.write })
  const cursor = mongoColl.worldTemplates().find(
    // A player's private world is shown to nobody else, and its owner reads
    // their own words: it never goes to a translator here.
    { is_published: true, retired_at: { $exists: false }, moderation_status: { $ne: 'hidden' }, ...discoveryReviewFilter() },
    { projection: { title: 1, description: 1, global_lore: 1, scene_tags: 1, opening_line: 1, base_stats_template: 1, kind: 1, seed_cast: 1, opening_lines: 1 } },
  )
  if (options.limitTemplates) cursor.limit(options.limitTemplates)
  const templates = await cursor.toArray()
  const texts = distinctTexts(templates)
  const loreTexts = distinctLongTexts(templates)
  const roleTexts = distinctRoleTexts(templates)
  const openingTexts = distinctOpeningTexts(templates)
  const openingChars = openingTexts.reduce((sum, text) => sum + text.length, 0)
  const chars = texts.reduce((sum, text) => sum + text.length, 0)
  const loreChars = loreTexts.reduce((sum, text) => sum + text.length, 0)
  const roleChars = roleTexts.reduce((sum, text) => sum + text.length, 0)
  const allChars = chars + loreChars + roleChars + openingChars
  const perLanguageUsd = allChars * USD_PER_CHAR_LANGUAGE
  const allTexts = texts.length + loreTexts.length + roleTexts.length + openingTexts.length

  console.log(`Listed worlds: ${templates.length}`)
  console.log(`Distinct texts: ${texts.length} (${chars} characters)`)
  console.log(`Long texts (lore, openings): ${loreTexts.length} (${loreChars} characters)`)
  console.log(`Roles: ${roleTexts.length} (${roleChars} characters)`)
  console.log(`Group opening lines: ${openingTexts.length} (${openingChars} characters)`)
  const roleItems = templates.flatMap((template) => worldRoleItems(template))
  console.log(`Group members' roles with a known gender: ${roleItems.filter((item) => item.gender).length} of ${roleItems.length}`)
  for (const entry of languages) {
    console.log(`  ${entry.code}: ${allTexts} texts, ${allChars} characters, ~$${perLanguageUsd.toFixed(4)}`)
  }
  console.log(`Estimated total: ~$${(perLanguageUsd * languages.length).toFixed(4)} for ${languages.length} language${languages.length === 1 ? '' : 's'}`)

  if (!options.write) {
    console.log('Dry run. Re-run with --write to fill the cache.')
    return
  }

  const requested = allTexts * languages.length
  if (requested > options.maxTexts) {
    console.error(`Refusing: ${requested} texts × languages exceeds --max-texts ${options.maxTexts}.`)
    process.exit(2)
  }

  for (const entry of languages) {
    let done = 0
    for (const template of templates) {
      await translateWorld(template, entry)
      done++
      console.log(`  ${entry.code}: ${done}/${templates.length}`)
    }
  }
  console.log('Done.')
}

if (import.meta.main) {
  try {
    await main()
    process.exit(0)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
