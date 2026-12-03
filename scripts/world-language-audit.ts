/**
 * WORLD TEXT IN THE APP'S LANGUAGE (§2.1 of `everlore-docs/phases/app-language.md`).
 *
 * Explore and the world page overlay a published world's authored text from the
 * translation cache and never call a model, while everything that decides what
 * happened keeps reading the authored text. This audit pins:
 *   (a) the app's language comes from one header, and only an enabled code counts;
 *   (b) an English read returns the SAME array and makes no cache read;
 *   (c) a pt page with every text cached overlays title, description and stat
 *       descriptions, adds `stat_labels`, and keeps every stat key;
 *   (d) a page with nothing cached returns the SAME objects and adds no field;
 *   (e) the requester's own world keeps its words and gains only stat names,
 *       another's is translated; `statsOnly` does the same for any world;
 *   (f) a page of three worlds makes ONE cache read;
 *   (g) a cache read that throws leaves the authored array untouched;
 *   (h) the controller reads the header in Explore and in the detail route, the
 *       authoring read still comes first, and the publish warm is never awaited.
 *   (s) the roles: a stored group's cast carries the genders, a members payload
 *       takes them from its source, and no source means no gender at all;
 *   (t) a group's roles are overlaid, its names and faces are not;
 *   (u) an all-miss group is the SAME object;
 *   (v) a role is rendered in its member's gender when that key is cached, the
 *       plain key is the fallback, and a miss stays English — ONE prime call;
 *   (w) the fill's role pass is its own call, with the items' cast genders;
 *   (x) a list whose rows carry template summaries is overlaid once, in place,
 *       never a group row and never a null template;
 *   (y) the instance routes and both template public calls pass what they must.
 *   (z) a solo save's opening frame shows its world in the save's language.
 *
 * --bites mutates in-memory copies of the same source, one rule at a time, and
 * requires each mutant to make its check fail.
 *
 *   bun --no-env-file run scripts/world-language-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ObjectId } from 'mongodb'
import {
  appLanguageEntry,
  localizeTemplateRows,
  localizeWorldTitles,
  localizeWorldTemplates,
  searchTemplateIds,
  storeWorldSearchText,
  translateWorld,
  WORLD_TEXT_DEPS,
  worldDisplayTexts,
  worldLongTexts,
  worldRoleItems,
  worldRoleTexts,
  type WorldLanguageDeps,
  type WorldSearchFinder,
} from '../src/services/world-language.service'
import {
  authoredItemKey,
  cacheInput,
  translateAuthoredItems,
  type AuthoredItem,
  type AuthoredLanguageWarm,
  type GroupAuthoredRequest,
} from '../src/services/group-chat/authored-language'
import { draftImagePrompt } from '../src/services/autofill.service'
import { decorateImagePrompt, finishImagePrompt } from '../src/services/image.service'
import { draftLanguageRule, enabledReplyLanguages, type ReplyLanguageEntry } from '../src/utils/reply-language'
import type { WorldTemplateDoc } from '../src/models/world-template.model'
import type { WorldTextTranslationDoc } from '../src/models/world-text-translation.model'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const ENABLED = ['pt', 'es']

let failures = 0
/** Checks are registered in order and run at the end, so an async one is awaited. */
const pendingChecks: Array<[string, () => void | Promise<void>]> = []
function check(name: string, fn: () => void | Promise<void>) {
  pendingChecks.push([name, fn])
}
async function runChecks() {
  for (const [name, fn] of pendingChecks) {
    try {
      await fn()
      console.log(`PASS ${name}`)
    } catch (err) {
      failures++
      console.log(`FAIL ${name}: ${(err as Error).message}`)
    }
  }
}

const entry = (code: string): ReplyLanguageEntry => {
  const found = enabledReplyLanguages(ENABLED).find((candidate) => candidate.code === code)
  assert.ok(found, `no registry entry for ${code}`)
  return found
}

/** A cache that answers from an in-memory map and counts how many reads it made. */
function mapCache(map: Map<string, string>) {
  const reads: string[][] = []
  const deps: WorldLanguageDeps = {
    prime: async (lang, texts, warm: AuthoredLanguageWarm) => {
      const seen = [...texts].map((raw) => (typeof raw === 'string' ? raw : String(raw?.text ?? '')))
      reads.push(seen)
      for (const text of seen) warm.values.set(cacheInput(lang, text), map.get(cacheInput(lang, text)) ?? text)
    },
  }
  return { deps, reads }
}

/** A cache that already holds every entry in `map`, whether or not this page
 *  asked for it. `shown` can then answer for a text the overlay should never
 *  ask about — a member's name — so the guard that keeps names out is what a
 *  mutant has to break. */
function fullMapCache(map: Map<string, string>) {
  const deps: WorldLanguageDeps = {
    prime: async (_lang, _texts, warm: AuthoredLanguageWarm) => {
      for (const [key, value] of map) warm.values.set(key, value)
    },
  }
  return { deps }
}

/** A cache that keeps a text's subject gender, resolved the way
 *  `primeAuthoredWarm` resolves it: the gendered key, else the plain key, else
 *  the authored text — all from ONE read. */
function genderedMapCache(map: Map<string, string>) {
  const reads: Array<Array<{ text: string; gender?: string }>> = []
  const deps: WorldLanguageDeps = {
    prime: async (lang, texts, warm: AuthoredLanguageWarm) => {
      const items = [...texts].map((raw) => (typeof raw === 'string'
        ? { text: String(raw ?? '') }
        : { text: String(raw?.text ?? ''), gender: raw.gender }))
      reads.push(items)
      for (const item of items) {
        const input = cacheInput(lang, item.text, item.gender as AuthoredGender)
        if (warm.values.has(input)) continue
        const gendered = item.gender ? map.get(input) : undefined
        warm.values.set(input, gendered ?? map.get(cacheInput(lang, item.text)) ?? item.text)
      }
    },
  }
  return { deps, reads }
}

const creatorA = new ObjectId('00000000000000000000000a')
const creatorB = new ObjectId('00000000000000000000000b')

function world(params: {
  id: string
  creator?: ObjectId
  title: string
  description: string
}): Partial<WorldTemplateDoc> {
  return {
    _id: new ObjectId(params.id),
    creator_id: params.creator ?? creatorB,
    title: params.title,
    description: params.description,
    kind: 'world',
    base_stats_template: {
      health: { default: 5, min: 0, max: 10, description: 'Vitality' },
      resolve: { default: 5, min: 0, max: 10, description: 'Willpower' },
    },
  }
}

const alpha = world({
  id: '000000000000000000000001',
  title: 'The Lantern Coast',
  description: 'A foggy coast where every lamp remembers.',
})
const beta = world({
  id: '000000000000000000000002',
  title: 'The Salt Archive',
  description: 'A library built of tide tables.',
})
const gamma = world({
  id: '000000000000000000000003',
  title: 'The Quiet Forge',
  description: 'An anvil that rings at night.',
})

/** One pt rendering per authored text in the fixtures. */
function ptMap(): Map<string, string> {
  const map = new Map<string, string>()
  const add = (text: string, rendered: string) => map.set(cacheInput(entry('pt'), text), rendered)
  add('The Lantern Coast', 'A Costa da Lanterna')
  add('A foggy coast where every lamp remembers.', 'Uma costa nebulosa onde toda lâmpada lembra.')
  add('health', 'Vitalidade')
  add('Vitality', 'Vitalidade')
  add('resolve', 'Vontade')
  add('Willpower', 'Força de vontade')
  return map
}

/** A world with the two fields the scene tags and the opening add to a page. */
function taggedWorld(params: { id: string; creator?: ObjectId; title?: string; description?: string }): Partial<WorldTemplateDoc> {
  const fixture = world({
    id: params.id,
    creator: params.creator,
    title: params.title ?? 'The Tagged Coast',
    description: params.description ?? 'A coast with two moods.',
  })
  fixture.scene_tags = ['Retired hero', 'Comedy']
  fixture.opening_line = 'What awaits is a lamp on the water.'
  fixture.global_lore = 'Long lore about the tagged coast.'
  return fixture
}

/** One pt rendering per authored text of a tagged world. */
function taggedPtMap(): Map<string, string> {
  const map = ptMap()
  const add = (text: string, rendered: string) => map.set(cacheInput(entry('pt'), text), rendered)
  add('The Tagged Coast', 'A Costa Marcada')
  add('A coast with two moods.', 'Uma costa com dois humores.')
  add('Retired hero', 'Herói aposentado')
  add('Comedy', 'Comédia')
  add('Long lore about the tagged coast.', 'Longa lore sobre a costa marcada.')
  add('What awaits is a lamp on the water.', 'O que aguarda é uma lâmpada na água.')
  return map
}

/** A group payload as `publicGroupTemplate` builds it: its members carry a
 *  name, a role and a face, and it has a scene tag and a stat to overlay. */
function groupWorld(params: {
  id: string
  creator?: ObjectId
  members?: Array<Record<string, unknown>>
}): Partial<WorldTemplateDoc> & { members: Array<Record<string, unknown>> } {
  return {
    _id: new ObjectId(params.id),
    creator_id: params.creator ?? creatorB,
    title: 'The Lamplit Inn',
    description: 'An inn where every guest is someone.',
    kind: 'group',
    scene_tags: ['Cozy'],
    base_stats_template: {
      mood: { default: 5, min: 0, max: 10, description: 'Mood' },
    },
    members: params.members ?? [
      { name: 'Mara Vell', role: 'Innkeeper', portrait_url: 'https://cdn/mara.png' },
      { name: 'Ivo Brand', role: 'Bard', portrait_url: 'https://cdn/ivo.png' },
    ],
  }
}

/** One pt rendering per authored text of a group, its members' names included
 *  so a translated name would show up in the diff rather than hide as a miss. */
function groupPtMap(): Map<string, string> {
  const map = new Map<string, string>()
  const add = (text: string, rendered: string) => map.set(cacheInput(entry('pt'), text), rendered)
  add('The Lamplit Inn', 'A Estalagem da Lâmpada')
  add('An inn where every guest is someone.', 'Uma estalagem onde cada hóspede é alguém.')
  add('Cozy', 'Aconchegante')
  add('mood', 'Humor')
  add('Mood', 'Ânimo')
  add('Innkeeper', 'Estalajadeira')
  add('Bard', 'Bardo')
  add('Mara Vell', 'Mara Vell PT')
  add('Ivo Brand', 'Ivo Brand PT')
  return map
}

// ── (a) the app's language comes from one header ────────────────────────────
check('(a) only an enabled code in the header means a language', () => {
  for (const value of [undefined, '', 'en', 'fr', 'de', 7, null, {}]) {
    assert.equal(appLanguageEntry(value, ENABLED), undefined, `${JSON.stringify(value)} must be English`)
  }
  assert.equal(appLanguageEntry('pt', ENABLED)?.code, 'pt')
  assert.equal(appLanguageEntry('PT', ENABLED)?.code, 'pt')
  assert.equal(appLanguageEntry('ES ', ENABLED)?.code, 'es')
  assert.equal(appLanguageEntry('pt', [])?.code, undefined, 'a disabled language is English')
})

check('(a) a world payload lists title, description, stat keys and stat descriptions', () => {
  assert.deepEqual(worldDisplayTexts(alpha), [
    'The Lantern Coast',
    'A foggy coast where every lamp remembers.',
    'health', 'Vitality', 'resolve', 'Willpower',
  ])
  assert.deepEqual(worldDisplayTexts({ title: 'Only a title' }), ['Only a title'])
})

// ── (b) English is the same array, no read ─────────────────────────────────
check('(b) English returns the same array and reads nothing', async () => {
  const { deps, reads } = mapCache(ptMap())
  const list = [alpha, beta, gamma]
  const out = await localizeWorldTemplates(list, { entry: undefined, requesterId: creatorA.toHexString() }, deps)
  assert.equal(out, list, 'an English read must return the array it was given')
  assert.equal(reads.length, 0, 'an English read must make no cache read')
})

// ── (c) a full page is overlaid ───────────────────────────────────────────
check('(c) a pt page with every text cached is fully overlaid', async () => {
  const { deps } = mapCache(ptMap())
  const [shown] = await localizeWorldTemplates([alpha], { entry: entry('pt'), requesterId: null }, deps)
  assert.notEqual(shown, alpha)
  assert.equal(shown.title, 'A Costa da Lanterna')
  assert.equal(shown.description, 'Uma costa nebulosa onde toda lâmpada lembra.')
  const stats = shown.base_stats_template as Record<string, { description: string; default: number }>
  assert.equal(stats.health.description, 'Vitalidade')
  assert.equal(stats.resolve.description, 'Força de vontade')
  assert.deepEqual(Object.keys(stats), ['health', 'resolve'], 'stat keys are never renamed')
  assert.equal(stats.health.default, 5)
  assert.deepEqual(shown.stat_labels, { health: 'Vitalidade', resolve: 'Vontade' })
  assert.equal(shown.display_language, 'pt')
})

// ── (d) nothing cached is the same objects, no new field ───────────────────
check('(d) a pt page with nothing cached returns the SAME objects', async () => {
  const { deps } = mapCache(new Map())
  const list = [alpha, beta, gamma]
  const out = await localizeWorldTemplates(list, { entry: entry('pt'), requesterId: null }, deps)
  assert.equal(out.length, list.length)
  out.forEach((shown, index) => {
    assert.equal(shown, list[index], 'an untranslated world must keep its own object')
    assert.equal('display_language' in shown, false, 'no field may appear on an untranslated world')
    assert.equal('stat_labels' in shown, false, 'no stat_labels may appear on an untranslated world')
  })
})

// ── (e) the creator's own world: stat names only ──────────────────────────────────────────────────
check("(e) the requester's own world keeps its words and gains only stat names; another's is translated", async () => {
  const mine = world({
    id: '000000000000000000000004', creator: creatorA,
    title: 'My Own Coast', description: 'Written by me.',
  })
  const map = ptMap()
  map.set(cacheInput(entry('pt'), 'My Own Coast'), 'A Minha Costa')
  const { deps } = mapCache(map)
  const [shownMine, shownOther] = await localizeWorldTemplates(
    [mine, alpha],
    { entry: entry('pt'), requesterId: creatorA.toHexString() },
    deps,
  )
  assert.equal(shownMine.title, 'My Own Coast', "the creator's own title must stay as written")
  assert.equal(shownMine.description, 'Written by me.')
  assert.equal(shownMine.base_stats_template?.health.description, 'Vitality', "the creator's stat description stays")
  assert.deepEqual((shownMine as { stat_labels?: unknown }).stat_labels, { health: 'Vitalidade', resolve: 'Vontade' })
  assert.equal('display_language' in shownMine, false)
  assert.equal(mine.title, 'My Own Coast', 'the stored world must not be mutated')
  assert.notEqual(shownOther, alpha, "another creator's world must still be translated")
  assert.equal(shownOther.title, 'A Costa da Lanterna')

  const [authoring] = await localizeWorldTemplates([alpha], { entry: entry('pt'), requesterId: null, statsOnly: true }, deps)
  assert.equal(authoring.title, 'The Lantern Coast', 'statsOnly must leave the title as written')
  assert.equal(authoring.base_stats_template?.health.description, 'Vitality')
  assert.deepEqual((authoring as { stat_labels?: unknown }).stat_labels, { health: 'Vitalidade', resolve: 'Vontade' })
  assert.equal('display_language' in authoring, false)
})

// ── (f) one read for the whole page ───────────────────────────────────────
check('(f) a page of three worlds makes ONE cache read', async () => {
  const { deps, reads } = mapCache(ptMap())
  await localizeWorldTemplates([alpha, beta, gamma], { entry: entry('pt'), requesterId: null }, deps)
  assert.equal(reads.length, 1, 'a page must prime once, not once per world')
  assert.deepEqual(
    reads[0].filter((text) => text === 'The Lantern Coast' || text === 'The Salt Archive' || text === 'The Quiet Forge'),
    ['The Lantern Coast', 'The Salt Archive', 'The Quiet Forge'],
    'the one read must carry every world on the page',
  )
})

// ── (g) an overlay failure never fails Explore ────────────────────────────
check('(g) a cache read that throws leaves the authored array untouched', async () => {
  const deps: WorldLanguageDeps = { prime: async () => { throw new Error('cache down') } }
  const list = [alpha, beta]
  const out = await localizeWorldTemplates(list, { entry: entry('pt'), requesterId: null }, deps)
  assert.equal(out, list, 'an overlay failure must return the array it was given')
  out.forEach((shown, index) => assert.equal(shown, list[index]))
})

// ── (h) the controller wires it in the right order ─────────────────────────
const controller = readFileSync(`${root}/src/controllers/template.controller.ts`, 'utf8')

function section(source: string, anchor: string, until?: string): string {
  const start = source.indexOf(anchor)
  assert.ok(start >= 0, `anchor not found: ${anchor}`)
  const body = source.slice(start)
  if (!until) return body
  const end = body.indexOf(until)
  assert.ok(end > 0, `end anchor not found: ${until}`)
  return body.slice(0, end)
}

const controllerCheck = (source: string) => {
  const listPublished = section(source, 'listPublished: async (', 'listGenres: async')
  assert.ok(listPublished.includes("headers?.['x-app-language']"), 'listPublished does not read x-app-language')
  assert.ok(listPublished.includes('localizeWorldTemplates('), 'listPublished does not overlay the page')

  const getById = section(source, 'getById: async (', 'groupAuthoring: async')
  const authoring = getById.indexOf('canReadTemplateAuthoring(template, user)) {')
  const authoringOverlay = getById.indexOf('statsOnly: true')
  const publicOverlay = getById.indexOf('localizeWorldTemplates([shown]')
  assert.ok(authoring >= 0, 'getById no longer answers the authoring read first')
  assert.ok(authoringOverlay > authoring && authoringOverlay < publicOverlay, 'the authoring read must be stats-only')
  assert.ok(publicOverlay > authoring, 'getById overlays the public world before the authoring read')
  assert.ok(getById.includes("headers?.['x-app-language']"), 'getById does not read x-app-language')

  const publish = section(source, 'publish: async (', 'listMine: async')
  assert.ok(publish.includes('warmWorldLanguage('), 'publish warms no translation')
  assert.equal(publish.includes('await warmWorldLanguage('), false, 'publish must not await the warm')
  assert.equal(publish.includes("kind"), false, 'publish skips a kind of world: a group keeps its first messages in English')
}

check('(h) the controller reads the header, keeps the authoring read first and warms unawaited', () => {
  controllerCheck(controller)
})

// ── (i) a truncated chunk: the world retries item by item, the group does not ──
/** The texts one request's data block carries, in order. */
function authoredItemsOf(request: GroupAuthoredRequest): string[] {
  const content = String(request.messages[1]?.content ?? '')
  const match = content.match(/<authored>\n([\s\S]*)\n<\/authored>/)
  assert.ok(match, 'the request must carry a readable data block')
  const parsed = JSON.parse(match[1]) as Array<string | { text: string }>
  return parsed.map((item) => (typeof item === 'string' ? item : item.text))
}

/**
 * A fake model. `truncateMultiple` makes every multi-text call answer with the
 * wrong shape (a `finish_reason: 'length'` truncation); a single text is always
 * accepted. The texts are long enough that the copy checks do not reject them.
 */
function fakeAuthoredCall(truncateMultiple: boolean) {
  const requests: GroupAuthoredRequest[] = []
  const call = async (request: GroupAuthoredRequest) => {
    requests.push(request)
    const texts = authoredItemsOf(request)
    if (truncateMultiple && texts.length > 1) {
      return { content: JSON.stringify({ items: texts.map(() => ({ written_in: 'other', text: 'cut' })) }), finishReason: 'length' }
    }
    return {
      content: JSON.stringify({ items: texts.map((text) => ({ written_in: 'other', text: `PT ${text}` })) }),
      finishReason: 'stop',
    }
  }
  return { call, requests }
}

const SPLIT_ITEMS = [{ text: 'Alpha line' }, { text: 'Beta line' }, { text: 'Gamma line' }]

check('(i) splitOnFailure retries a failed chunk item by item; the group default does not', async () => {
  const split = fakeAuthoredCall(true)
  const shown = await translateAuthoredItems(
    { entry: entry('pt'), items: SPLIT_ITEMS },
    { call: split.call, splitOnFailure: true },
  )
  for (const item of SPLIT_ITEMS) {
    assert.equal(shown.get(authoredItemKey(item)), `PT ${item.text}`, 'each item alone must be accepted')
  }
  assert.equal(split.requests.length, 5, 'two chunk calls, then one per item')

  const group = fakeAuthoredCall(true)
  const unsplit = await translateAuthoredItems({ entry: entry('pt'), items: SPLIT_ITEMS }, { call: group.call })
  for (const item of SPLIT_ITEMS) {
    assert.equal(unsplit.get(authoredItemKey(item)), item.text, 'the group default leaves a failed chunk authored')
  }
  assert.equal(group.requests.length, 2, 'the group default makes exactly the calls it made before')
})

// ── (j) the world's cap and chunk size reach the request ───────────────────
check('(j) maxTokens and chunkSize deps reach the request', async () => {
  const accept = fakeAuthoredCall(false)
  const texts = ['First text', 'Second text', 'Third text', 'Fourth text', 'Fifth text']
  const shown = await translateAuthoredItems(
    { entry: entry('pt'), items: texts.map((text) => ({ text })) },
    { call: accept.call, maxTokens: 6000, chunkSize: 2, countTokens: () => 10_000 },
  )
  assert.equal(accept.requests.length, 3, 'chunkSize 2 over five texts is three calls')
  for (const request of accept.requests) assert.equal(request.maxTokens, 6000, 'the cap must reach every request')
  assert.deepEqual(accept.requests.map((request) => authoredItemsOf(request).length).sort(), [1, 2, 2], 'chunks keep the requested size')
  for (const text of texts) assert.equal(shown.get(authoredItemKey({ text })), `PT ${text}`)
})

// ── (k) the world page's lore is overlaid, the authoring read's is not ─────
check('(k) global_lore is overlaid for a listed world and never for stats-only', async () => {
  const loreWorld = world({
    id: '000000000000000000000006',
    title: 'Lore World',
    description: 'A short one.',
  })
  loreWorld.global_lore = 'Long lore about the coast.'
  const map = ptMap()
  map.set(cacheInput(entry('pt'), 'Lore World'), 'Mundo do Saber')
  map.set(cacheInput(entry('pt'), 'A short one.'), 'Um curto.')
  map.set(cacheInput(entry('pt'), 'Long lore about the coast.'), 'Longa lore sobre a costa.')

  const { deps, reads } = mapCache(map)
  const [shown] = await localizeWorldTemplates([loreWorld], { entry: entry('pt'), requesterId: null }, deps)
  assert.equal(shown.global_lore, 'Longa lore sobre a costa.')
  assert.ok(reads[0].includes('Long lore about the coast.'), 'the page read must carry the lore')

  const { deps: statsDeps, reads: statsReads } = mapCache(map)
  const [authoring] = await localizeWorldTemplates([loreWorld], { entry: entry('pt'), requesterId: null, statsOnly: true }, statsDeps)
  assert.equal(authoring.global_lore, 'Long lore about the coast.', 'stats-only must never touch the lore')
  assert.equal(statsReads[0].includes('Long lore about the coast.'), false, 'stats-only must not even read the lore')

  assert.deepEqual(worldLongTexts({ global_lore: '  ' }), [])
  assert.deepEqual(worldLongTexts({}), [])
  assert.deepEqual(worldLongTexts({ global_lore: 'Lore' }), ['Lore'])
})

// ── (p) the scene tags and the opening join the page's texts ───────────────
check('(p) the page texts carry every scene tag after the stats; the long texts are lore then opening', () => {
  assert.deepEqual(worldDisplayTexts(taggedWorld({ id: '000000000000000000000021' })), [
    'The Tagged Coast',
    'A coast with two moods.',
    'health', 'Vitality', 'resolve', 'Willpower',
    'Retired hero', 'Comedy',
  ])
  assert.deepEqual(worldDisplayTexts({ title: 'No tags', scene_tags: [] }), ['No tags'])
  assert.deepEqual(worldDisplayTexts({ title: 'Bad tags', scene_tags: 'not an array' as unknown as string[] }), ['Bad tags'])

  assert.deepEqual(worldLongTexts({ global_lore: 'Lore', opening_line: 'Opening' }), ['Lore', 'Opening'])
  assert.deepEqual(worldLongTexts({ opening_line: 'Only an opening' }), ['Only an opening'])
  assert.deepEqual(worldLongTexts({ global_lore: 'Lore' }), ['Lore'])
  assert.deepEqual(worldLongTexts({ global_lore: '  ', opening_line: '   ' }), [], 'blank long texts are skipped')
  assert.deepEqual(worldLongTexts({ opening_line: 7 as unknown as string }), [], 'a non-string long text is skipped')
})

// ── (q) the page shows the tags and the opening in the app's language ──────
check("(q) pt overlays scene_tags and opening_line, keeps order, and never touches the creator's or a stats-only read", async () => {
  const tagged = taggedWorld({ id: '000000000000000000000022' })
  const { deps, reads } = mapCache(taggedPtMap())
  const [shown] = await localizeWorldTemplates([tagged], { entry: entry('pt'), requesterId: null }, deps)
  assert.notEqual(shown, tagged)
  assert.deepEqual(shown.scene_tags, ['Herói aposentado', 'Comédia'], 'each tag is translated, in order')
  assert.equal(shown.opening_line, 'O que aguarda é uma lâmpada na água.')
  assert.equal(shown.display_language, 'pt')
  assert.ok(reads[0].includes('Retired hero') && reads[0].includes('What awaits is a lamp on the water.'), 'the page read carries both fields')
  assert.deepEqual(tagged.scene_tags, ['Retired hero', 'Comedy'], 'the stored world must not be mutated')

  const { deps: statsDeps } = mapCache(taggedPtMap())
  const [authoring] = await localizeWorldTemplates([tagged], { entry: entry('pt'), requesterId: null, statsOnly: true }, statsDeps)
  assert.equal(authoring.scene_tags, tagged.scene_tags, 'stats-only keeps the tags array as written')
  assert.equal(authoring.opening_line, tagged.opening_line, 'stats-only keeps the opening as written')

  const mine = taggedWorld({ id: '000000000000000000000023', creator: creatorA, title: 'My Own Tags', description: 'Written by me.' })
  const map = taggedPtMap()
  map.set(cacheInput(entry('pt'), 'My Own Tags'), 'A Minha Marca')
  map.set(cacheInput(entry('pt'), 'Written by me.'), 'Escrito por mim.')
  const { deps: ownDeps } = mapCache(map)
  // The other world primes the same tag text, so a leak past the guard would show.
  const [shownMine] = await localizeWorldTemplates([mine, tagged], { entry: entry('pt'), requesterId: creatorA.toHexString() }, ownDeps)
  assert.equal(shownMine.title, 'My Own Tags', "the creator's own title must stay as written")
  assert.equal(shownMine.scene_tags, mine.scene_tags, "the creator's tags array stays as written")
  assert.equal(shownMine.opening_line, mine.opening_line, "the creator's opening stays as written")
})

// ── (r) an all-miss page with tags and an opening is the SAME object ────────
check('(r) a pt page with nothing cached returns the SAME object for a world with tags and an opening', async () => {
  const tagged = taggedWorld({ id: '000000000000000000000024' })
  const { deps } = mapCache(new Map())
  const [shown] = await localizeWorldTemplates([tagged], { entry: entry('pt'), requesterId: null }, deps)
  assert.equal(shown, tagged, 'an untranslated world with tags and an opening must keep its own object')
})

// ── (s) the roles come from members, else a stored group's seed_cast ───────
check('(s) worldRoleItems reads members (gender from its source), seed_cast for a stored group, nothing for a solo world', () => {
  assert.deepEqual(
    worldRoleItems({ members: [{ name: 'Mara', role: 'Innkeeper' }, { name: 'Ivo', role: 'Bard' }] }),
    [{ text: 'Innkeeper' }, { text: 'Bard' }],
    'a public group payload carries the roles on its members, and no gender is invented',
  )
  assert.deepEqual(
    worldRoleItems(
      { members: [{ name: 'Mara', role: 'Innkeeper' }, { name: 'Ivo', role: 'Bard' }] },
      { seed_cast: [{ name: 'mara ', group: { gender: 'female' } }, { name: 'Ivo', group: { gender: 'male' } }] },
    ),
    [{ text: 'Innkeeper', gender: 'female' }, { text: 'Bard', gender: 'male' }],
    'a members payload takes each gender from its source, matched by trimmed caseless name',
  )
  assert.deepEqual(
    worldRoleItems({ members: [{ name: 'Una', role: 'Guard' }] }, { seed_cast: [{ name: 'Someone', group: { gender: 'male' } }] }),
    [{ text: 'Guard' }],
    'a name with no cast entry keeps no gender key',
  )
  assert.deepEqual(
    worldRoleItems({
      kind: 'group',
      seed_cast: [
        { name: 'Mara', role: 'Innkeeper', group: { gender: 'female' } },
        { name: 'Ivo', role: 'Bard', group: { gender: 'male' } },
        { name: 'Nino', role: 'Guard' },
      ],
    }),
    [{ text: 'Innkeeper', gender: 'female' }, { text: 'Bard', gender: 'male' }, { text: 'Guard' }],
    'a stored group carries the roles and the genders on its seed_cast',
  )
  assert.deepEqual(
    worldRoleItems({ kind: 'world', seed_cast: [{ name: 'Guide', role: 'Guide', group: { gender: 'female' } }] }),
    [],
    'a solo world\'s cast is never shown, so it is never translated',
  )
  assert.deepEqual(
    worldRoleItems({ members: [{ role: '  ' }, { role: 7 }, {}, { role: 'Guard' }] }),
    [{ text: 'Guard' }],
    'blanks and non-strings are dropped, order kept',
  )
  assert.deepEqual(worldRoleItems({}), [], 'no members and not a group is nothing')
  assert.deepEqual(worldRoleTexts({ members: [{ role: 'Innkeeper' }, { role: 'Bard' }] }), ['Innkeeper', 'Bard'], 'the text wrapper still answers the callers')

  const groupTexts = worldDisplayTexts(groupWorld({ id: '000000000000000000000034' }))
  assert.equal(groupTexts.includes('Innkeeper'), false, 'roles are their own pass, never part of the display texts')
  assert.equal(groupTexts.includes('Bard'), false, 'roles are their own pass, never part of the display texts')
})

// ── (t) a group's roles are overlaid, its names and faces are not ──────────
check('(t) pt translates each role, keeps names byte-identical and portraits, and leaves stats-only members untouched', async () => {
  const group = groupWorld({ id: '000000000000000000000031' })
  const { deps } = fullMapCache(groupPtMap())
  const [shown] = await localizeWorldTemplates([group], { entry: entry('pt'), requesterId: null }, deps)
  assert.notEqual(shown, group)
  const members = shown.members as Array<Record<string, unknown>>
  assert.deepEqual(members.map((m) => m.role), ['Estalajadeira', 'Bardo'], 'each role is translated, in order')
  // The cache holds a rendering for each name too: a name touched by the overlay would show here.
  assert.deepEqual(members.map((m) => m.name), ['Mara Vell', 'Ivo Brand'], 'each name is byte-identical')
  assert.deepEqual(
    members.map((m) => m.portrait_url),
    ['https://cdn/mara.png', 'https://cdn/ivo.png'],
    'each portrait is kept',
  )
  assert.equal(shown.display_language, 'pt')
  assert.deepEqual((group.members as Array<Record<string, unknown>>).map((m) => m.role), ['Innkeeper', 'Bard'], 'the stored world is not mutated')

  const { deps: statsDeps } = fullMapCache(groupPtMap())
  const [authoring] = await localizeWorldTemplates([group], { entry: entry('pt'), requesterId: null, statsOnly: true }, statsDeps)
  assert.equal(authoring.members, group.members, 'a stats-only read leaves members untouched')
  assert.deepEqual((authoring.members as Array<Record<string, unknown>>).map((m) => m.role), ['Innkeeper', 'Bard'], 'stats-only roles stay as written')
})

// ── (u) an all-miss group is the SAME object ───────────────────────────────
check('(u) a pt group with nothing cached returns the SAME object', async () => {
  const group = groupWorld({ id: '000000000000000000000032' })
  const { deps } = mapCache(new Map())
  const [shown] = await localizeWorldTemplates([group], { entry: entry('pt'), requesterId: null }, deps)
  assert.equal(shown, group, 'an untranslated group must keep its own object')
  assert.equal('display_language' in shown, false, 'no field may appear on an untranslated group')
})

// ── (v) a role is rendered in its member's gender ──────────────────────────
check("(v) es renders a role in its member's gender, falls back to the plain key, and leaves a miss English — ONE read", async () => {
  const group = groupWorld({
    id: '000000000000000000000041',
    members: [
      { name: 'Mara Vell', role: 'Innkeeper', portrait_url: 'https://cdn/mara.png' },
      { name: 'Ivo Brand', role: 'Bard', portrait_url: 'https://cdn/ivo.png' },
      { name: 'Nino', role: 'Guard' },
    ],
  })
  const source: Partial<WorldTemplateDoc> = {
    _id: new ObjectId('000000000000000000000041'),
    seed_cast: [
      { name: 'Mara Vell', group: { gender: 'female' } },
      { name: 'Ivo Brand', group: { gender: 'male' } },
      { name: 'Nino' },
    ],
  }
  const map = new Map<string, string>()
  map.set(cacheInput(entry('es'), 'Innkeeper', 'female'), 'Estalajadeira')
  map.set(cacheInput(entry('es'), 'Bard'), 'Bardo') // the plain key only
  // The cache holds renderings for the names too: a name touched by the overlay shows here.
  map.set(cacheInput(entry('es'), 'Mara Vell'), 'Mara Vell ES')
  map.set(cacheInput(entry('es'), 'Ivo Brand'), 'Ivo Brand ES')
  const { deps, reads } = genderedMapCache(map)
  const [shown] = await localizeWorldTemplates([group], { entry: entry('es'), requesterId: null, sources: [source] }, deps)
  assert.equal(reads.length, 1, 'ONE prime call carries the roles and every page text')
  const members = shown.members as Array<Record<string, unknown>>
  assert.deepEqual(
    members.map((m) => m.role),
    ['Estalajadeira', 'Bardo', 'Guard'],
    'gendered key first, then the plain key, then the authored role',
  )
  assert.deepEqual(members.map((m) => m.name), ['Mara Vell', 'Ivo Brand', 'Nino'], 'each name is byte-identical')
  assert.deepEqual(
    members.map((m) => m.portrait_url),
    ['https://cdn/mara.png', 'https://cdn/ivo.png', undefined],
    'each portrait is kept',
  )
  assert.equal(shown.display_language, 'es')

  // No source: the same payload is looked up by its plain keys only, as before.
  const plain = new Map<string, string>()
  plain.set(cacheInput(entry('es'), 'Innkeeper'), 'Estalajadeira (plain)')
  const { deps: plainDeps } = mapCache(plain)
  const [noSource] = await localizeWorldTemplates([group], { entry: entry('es'), requesterId: null }, plainDeps)
  assert.deepEqual(
    (noSource.members as Array<Record<string, unknown>>).map((m) => m.role),
    ['Estalajadeira (plain)', 'Bard', 'Guard'],
    'with no sources only the plain key counts',
  )
})

// ── (w) the fill's role pass is its own call, carrying the cast genders ─────
check('(w) translateWorld sends the roles as their own call, with each stored member\'s gender', async () => {
  // The fill reads stored worlds, so the roles and their genders live on seed_cast.
  const stored: Partial<WorldTemplateDoc> = {
    _id: new ObjectId('000000000000000000000042'),
    kind: 'group',
    title: 'The Lamplit Inn',
    description: 'An inn where every guest is someone.',
    seed_cast: [
      { name: 'Mara Vell', role: 'Innkeeper', group: { gender: 'female' } },
      { name: 'Ivo Brand', role: 'Bard', group: { gender: 'male' } },
    ],
  }
  const calls: Array<{ texts: string[]; genders: Array<string | undefined>; chunkSize?: number }> = []
  const translate: typeof translateAuthoredItems = async (request, deps = {}) => {
    const shown = new Map<string, string>()
    for (const item of request.items) shown.set(authoredItemKey(item), `PT ${item.text}`)
    calls.push({ texts: request.items.map((item) => item.text), genders: request.items.map((item) => item.gender), chunkSize: deps.chunkSize })
    return shown
  }
  await translateWorld(stored, entry('pt'), { translate })

  assert.equal(calls.length, 3, 'page texts, lore, then roles: one call each')
  assert.deepEqual(calls[2].texts, ['Innkeeper', 'Bard'], 'the role pass carries the roles, in order')
  assert.deepEqual(calls[2].genders, ['female', 'male'], 'each role carries its stored member\'s gender')
  assert.equal(calls[2].chunkSize, WORLD_TEXT_DEPS.chunkSize, 'the role pass uses the page-text budget, not the lore\'s')
  assert.deepEqual(
    worldRoleItems(stored),
    [{ text: 'Innkeeper', gender: 'female' }, { text: 'Bard', gender: 'male' }],
    'the stored cast supplies the genders',
  )

  // A world with no roles makes no role call at all.
  calls.length = 0
  await translateWorld(world({ id: '000000000000000000000043', title: 'A', description: 'B' }), entry('pt'), { translate })
  assert.equal(calls.length, 2, 'a solo world has no role pass')
})

/** The items a group's chat looks its opening up by, against the ones the fill stores. */
const groupOpeningFill = async (service: Pick<ServiceModule, 'translateWorld'>) => {
  const cast = [
    { name: 'Mara Vell', role: 'Innkeeper', group: { gender: 'female' } },
    { name: 'Ivo Brand', role: 'Bard', group: { gender: 'male' } },
  ]
  // The same words from a woman and a man are two renderings; a template may
  // spell a name in another case, and the chat shows the cast's own spelling.
  const lines = [{ name: 'mara vell ', text: 'I am tired.' }, { name: 'Ivo Brand', text: 'I am tired.' }]
  const asked: Array<Parameters<typeof translateAuthoredItems>[0]> = []
  const translate: typeof translateAuthoredItems = async (request) => { asked.push(request); return new Map() }
  const stored = { kind: 'group', title: 'The Inn', seed_cast: cast, opening_lines: lines } as unknown as Partial<WorldTemplateDoc>
  await service.translateWorld(stored, entry('pt'), { translate })
  assert.equal(asked.length, 4, 'page texts, lore, roles, then the opening: one call each')
  assert.deepEqual(asked[3].items, [{ text: 'I am tired.', gender: 'female' }, { text: 'I am tired.', gender: 'male' }], 'each line carries its speaker\'s gender')
  assert.deepEqual(asked[3].people, ['Mara Vell', 'Ivo Brand'], 'the names to keep are the cast\'s own')
}

check('(w2) a group\'s opening lines are filled under the keys its chat reads', async () => {
  await groupOpeningFill({ translateWorld })
  const chat = readFileSync(`${root}/src/services/group-chat/instance.ts`, 'utf8')
  assert.ok(section(chat, 'export async function groupOpeningShown(', 'export async function seedGroupOpening(').includes('openingLineItems(authored, members)'), 'the chat builds its opening keys its own way')
  const fill = readFileSync(`${root}/scripts/fill-world-language.ts`, 'utf8')
  assert.ok(fill.includes('opening_lines: 1'), 'the fill does not read the opening lines')
})

// ── (x) a list of rows that carry a template summary ───────────────────────
check('(x) localizeTemplateRows overlays the summaries in place, once, skipping groups and nulls', async () => {
  const row = (template: unknown) => ({ template, extra: 'kept' })
  const list = [row(alpha), row(beta), row(gamma)]

  const english = await localizeTemplateRows(list, { entry: undefined, requesterId: null })
  assert.equal(english, list, 'no entry must return the same array')

  const misses = await localizeTemplateRows(list, { entry: entry('pt'), requesterId: null }, { prime: async () => undefined })
  assert.equal(misses, list, 'an all-miss page must return the same array')

  // Only alpha's own texts are cached: one hit, two misses.
  const oneHit = new Map<string, string>()
  oneHit.set(cacheInput(entry('pt'), 'The Lantern Coast'), 'A Costa da Lanterna')
  oneHit.set(cacheInput(entry('pt'), 'A foggy coast where every lamp remembers.'), 'Uma costa nebulosa onde toda lâmpada lembra.')
  const { deps } = mapCache(oneHit)
  const out = await localizeTemplateRows(list, { entry: entry('pt'), requesterId: null }, deps)
  assert.notEqual(out, list, 'a hit must be a new array')
  assert.notEqual(out[0].template, list[0].template, 'the translated world gets a new template object')
  assert.equal((out[0].template as { title?: string }).title, 'A Costa da Lanterna')
  assert.equal(out[0].extra, 'kept', 'the rest of the row is untouched')
  assert.equal(out[1].template, list[1].template, 'a world that stayed English keeps the same template object')
  assert.equal(out[1], list[1], 'and the same row object')
  assert.equal(out[2], list[2], 'the third row is untouched too')
  assert.equal(alpha.title, 'The Lantern Coast', 'the stored world is not mutated')

  // A group row is never passed to the overlay.
  const group = groupWorld({ id: '000000000000000000000051' })
  const groupRows = [row(group), row(null), row(alpha)]
  const seen: string[] = []
  const spy: WorldLanguageDeps = {
    prime: async (_lang, texts, warm) => {
      for (const raw of texts) seen.push(typeof raw === 'string' ? raw : raw.text)
      for (const raw of texts) {
        const text = typeof raw === 'string' ? raw : raw.text
        const gender = typeof raw === 'string' ? undefined : raw.gender
        warm.values.set(cacheInput(entry('pt'), text, gender), `PT ${text}`)
      }
    },
  }
  const mixed = await localizeTemplateRows(groupRows, { entry: entry('pt'), requesterId: null }, spy)
  assert.equal(seen.includes('Innkeeper'), false, 'a group row is never overlaid')
  assert.equal(mixed[0], groupRows[0], 'the group row keeps its own object')
  assert.equal(mixed[1], groupRows[1], 'a null template is skipped, its row untouched')
  assert.notEqual(mixed[2].template, groupRows[2].template, 'the world row is still overlaid')

  // ONE overlay call for many rows.
  let calls = 0
  const oneCall: WorldLanguageDeps = {
    prime: async (_lang, _texts, warm) => {
      calls++
      for (const text of ['A Costa da Lanterna', 'Uma costa nebulosa onde toda lâmpada lembra.', 'Vitalidade', 'Força de vontade', 'Vontade']) {
        warm.values.set(cacheInput(entry('pt'), text), text)
      }
    },
  }
  await localizeTemplateRows([row(alpha), row(beta), row(gamma)], { entry: entry('pt'), requesterId: null }, oneCall)
  assert.equal(calls, 1, 'a page must make ONE overlay call')

  const throwing = await localizeTemplateRows([row(alpha)], { entry: entry('pt'), requesterId: null }, { prime: async () => { throw new Error('cache down') } })
  assert.equal(throwing.length, 1, 'a failed overlay never throws')
})

// ── (y) the controllers wrap the four reads and pass the sources ───────────
const instanceControllerSource = readFileSync(`${root}/src/controllers/instance.controller.ts`, 'utf8')

check('(y) the instance handlers overlay their rows, and both template public calls pass their sources', () => {
  const list = section(instanceControllerSource, 'list: async (', 'listRealms: async')
  assert.ok(list.includes("headers?.['x-app-language']"), 'list does not read x-app-language')
  assert.ok(list.includes('localizeTemplateRows('), 'list does not overlay its rows')

  const realms = section(instanceControllerSource, 'listRealms: async (', 'playStatus: async')
  assert.ok(realms.includes('localizeTemplateRows(out.realms'), 'listRealms does not overlay its realms')
  assert.ok(realms.includes('if (!entry) return out'), 'listRealms must return the result itself without an entry')

  assert.match(realms, /query\.search,\s*entry,/, 'listRealms does not search in the app language')
  const realmSearch = section(readFileSync(`${root}/src/services/instance.service.ts`, 'utf8'), 'async listRealms(', '$facet')
  assert.ok(realmSearch.includes('searchTemplateIds(searchLanguage, term)') && realmSearch.includes('{ _id: { $in: translated } }'), 'a realm is not found by its translated title')
  assert.ok(!realmSearch.includes('$regex: term'), 'the words typed in realm search run as a pattern')

  for (const [anchor, until] of [['playStatus: async (', 'listByTemplate: async'], ['listByTemplate: async (', 'getById: async']] as const) {
    const handler = section(instanceControllerSource, anchor, until)
    assert.ok(handler.includes("headers?.['x-app-language']"), `${anchor} does not read x-app-language`)
    assert.ok(handler.includes('localizeTemplateRows([row]'), `${anchor} does not overlay its template summary`)
  }

  const listPublished = section(controller, 'listPublished: async (', 'listGenres: async')
  assert.ok(listPublished.includes('sources: result.templates'), 'the Explore list does not pass its sources')
  const getById = section(controller, 'getById: async (', 'groupAuthoring: async')
  assert.ok(getById.includes('sources: [template]'), 'the world detail does not pass its source')
})

check('(y2) a private world is never sent to the translator: not by the fill, not on publish', () => {
  const fill = readFileSync(`${root}/scripts/fill-world-language.ts`, 'utf8')
  assert.ok(section(fill, 'mongoColl.worldTemplates().find(', 'options.limitTemplates').includes('...discoveryReviewFilter()'), 'the fill reads private worlds')
  assert.ok(section(controller, '  publish: async (', 'warmWorldLanguage(stored').includes("stored.visibility !== 'private'"), 'publishing privately translates the world')
})

// ── (y3) the other places a world's title is shown ─────────────────────────
const read = (path: string) => readFileSync(`${root}/${path}`, 'utf8')
const titleSources = {
  routes: read('src/routes/template.routes.ts'),
  chats: read('src/services/group-chat/chats.ts'),
  keepsakes: read('src/services/media/keepsakes.ts'),
  blocks: read('src/services/moderation.service.ts'),
}
function titleWiring(s: typeof titleSources) {
  for (const [anchor, until] of [["'/starter',", "'/starter-choices',"], ["'/starter-choices',", "'/mine/list',"]] as const) {
    const route = section(s.routes, anchor, until)
    assert.ok(route.includes('localizeWorldTemplates(') && route.includes("appLanguageEntry(headers['x-app-language'])"), `${anchor} a first story card stays English`)
  }
  assert.ok(section(s.chats, 'async function listGroupChats(', 'const chats:').includes('localizeWorldTitles(storedTemplates, { entry, requesterId: playerId })'), 'the Chats list titles stay English')
  assert.ok(section(s.chats, 'async function listGroupChats(', 'const chats:').includes('creator_id: 1'), 'the Chats list cannot tell the player\'s own group')
  assert.ok(section(s.keepsakes, 'async function listKeepsakes(', 'const templateById').includes('localizeWorldTitles('), 'a keepsake\'s world stays English')
  assert.ok(section(s.blocks, 'async listBlocks(', 'return {').includes('localizeWorldTitles('), 'a blocked world stays English')
}
check('(y3) starter cards, chat rows, keepsakes and blocked worlds carry the translated title', async () => {
  titleWiring(titleSources)
  const asked: string[] = []
  const deps: WorldLanguageDeps = { prime: async (_lang, texts, warm) => {
    for (const raw of texts) {
      const text = typeof raw === 'string' ? raw : raw.text
      asked.push(text)
      if (text === 'The Lantern Coast') warm.values.set(cacheInput(entry('pt'), text), 'A Costa da Lanterna')
    }
  } }
  const rows = [alpha, beta]
  assert.equal(await localizeWorldTitles(rows, { entry: undefined }, deps), rows, 'English must return the same array')
  const out = await localizeWorldTitles(rows, { entry: entry('pt'), requesterId: null }, deps)
  assert.deepEqual(asked, [alpha.title, beta.title], 'only the titles are looked up')
  assert.deepEqual(out[0], { ...alpha, title: 'A Costa da Lanterna' }, 'only the title changes')
  assert.equal(out[1], beta, 'a miss keeps its object')
  const own = await localizeWorldTitles([alpha], { entry: entry('pt'), requesterId: String(alpha.creator_id) }, deps)
  assert.equal(own[0], alpha, "the player's own world keeps its words")
})

// ── (y4) a draft is written in the creator's app language ──────────────────
function draftWiring(autofill: string, group: string, control: string) {
  assert.equal(autofill.split("...draftLanguageRule(input.language, ['narrative_style'])").length - 1, 2, 'a world or character draft ignores the app language')
  assert.equal(group.split('...draftLanguageRule(form.language)').length - 1, 3, 'a group draft call ignores the app language')
  assert.equal(control.split("language: appLanguageEntry(headers['x-app-language'])").length - 1, 2, 'a draft route does not read the app language')
}
const autofillSource = read('src/services/autofill.service.ts')
const groupDraftSource = read('src/services/group-chat/draft.ts')
check("(y4) every draft call is told the creator's language; English prompts gain nothing", () => {
  draftWiring(autofillSource, groupDraftSource, controller)
  assert.deepEqual(draftLanguageRule(undefined, ['visual']), [])
  const [rule] = draftLanguageRule(entry('es'), ['narrative_style', 'visual'])
  assert.ok(rule.includes('in Spanish') && rule.includes('Keep "narrative_style" and "visual" in English.'))
})

check('(y5) a drafted picture description carries no English instructions, and gains them when the picture is made', () => {
  const core = 'Um portal de pedra coberto de musgo'
  const shown = draftImagePrompt(core, 'noir', entry('pt'))
  assert.equal(shown, core)
  assert.equal(draftImagePrompt(`Uma torre. ${'névoa '.repeat(99)}`.slice(0, 500), 'noir', entry('pt')), 'Uma torre.')
  assert.ok(draftImagePrompt('névoa '.repeat(99).slice(0, 500), 'noir', entry('pt')).endsWith('névoa'))
  assert.equal(draftImagePrompt(core, 'noir'), decorateImagePrompt(core, 'noir'))
  assert.equal(finishImagePrompt(shown, 'noir'), decorateImagePrompt(core, 'noir'))
  const done = decorateImagePrompt(core, 'noir')
  assert.equal(finishImagePrompt(done, 'noir'), done)
  assert.ok(controller.includes("appLanguageEntry(headers['x-app-language']) ? finishImagePrompt(body.prompt, body.narrative_style) : body.prompt"), 'the picture route sends a bare description')
})

// ── (z) a solo save's opening frame shows its world in the save's language ─
const playWsSource = readFileSync(`${root}/src/services/play-ws.service.ts`, 'utf8')
function soloFrameWiring(source: string) {
  const load = section(source, "case 'load_instance': {", 'ws.send(JSON.stringify({ type: \'instance_loaded\'')
  assert.ok(load.includes('!isGroup && responseState.template ? effectiveReplyLanguage(state.instance?.reply_language)'), 'a solo frame does not read the save\'s language')
  assert.ok(load.includes('localizeWorldTemplates([responseState.template], { entry: soloEntry'), 'a solo frame does not overlay its world')
  // The prose links' shown names: read only for a pt/es solo save, from the
  // tagged names, and sent only when there is a pair.
  assert.match(load, /const entityNames = soloEntry && instanceId\s*\? await placeNameGlossary\(instanceId, soloEntry, responseState\.memories\.flatMap/, 'the tagged names are not read under the solo language alone')
  assert.ok(load.includes('if (entityNames.length) responseState = { ...responseState, ...{ entity_names:'), 'an empty entity_names reaches the frame')
}
check('(z) a solo save\'s instance_loaded overlays its world summary in the save\'s language; a group never', () => {
  soloFrameWiring(playWsSource)
})

// ── (l) the search row is written only when the shown text changed ─────────
check('(l) storeWorldSearchText writes a changed row, skips English, keys on id:lang', async () => {
  const targetId = new ObjectId('000000000000000000000009')
  const target: Partial<WorldTemplateDoc> = {
    _id: targetId,
    title: 'The Lantern Coast',
    description: 'A foggy coast where every lamp remembers.',
  }
  const docs: WorldTextTranslationDoc[] = []
  const upsert = async (doc: WorldTextTranslationDoc) => { docs.push(doc) }
  const shownOf = (pairs: Record<string, string>) => new Map(
    Object.entries(pairs).map(([text, rendered]) => [authoredItemKey({ text }), rendered]),
  )

  await storeWorldSearchText(target, entry('pt'), shownOf({}), { upsert })
  await storeWorldSearchText(target, entry('pt'), shownOf({ 'The Lantern Coast': 'The Lantern Coast' }), { upsert })
  assert.equal(docs.length, 0, 'an all-English row must not be written')

  await storeWorldSearchText(target, entry('pt'), shownOf({ 'The Lantern Coast': 'A Costa da Lanterna' }), { upsert })
  assert.equal(docs.length, 1, 'a changed title must be written')
  assert.equal(docs[0]._id, `${targetId.toHexString()}:pt`)
  assert.equal(docs[0].lang, 'pt')
  assert.equal(docs[0].template_id, targetId)
  assert.equal(docs[0].title, 'A Costa da Lanterna')
  assert.equal(docs[0].description, 'A foggy coast where every lamp remembers.')
  assert.ok(docs[0].updated_at instanceof Date)

  await storeWorldSearchText(target, entry('pt'), shownOf({ 'A foggy coast where every lamp remembers.': 'Uma costa nebulosa.' }), { upsert })
  assert.equal(docs.length, 2, 'a changed description must be written')
  assert.equal(docs[1].description, 'Uma costa nebulosa.')
})

// ── (m) the search term is literal and the language is the header's ────────
check('(m) searchTemplateIds escapes the term, filters by language, ignores an empty term', async () => {
  const pt = entry('pt')
  const plain = new ObjectId('000000000000000000000011')
  const lookalike = new ObjectId('000000000000000000000012')
  const rows = [
    { template_id: plain, lang: 'pt', title: 'a+b guide', description: '' },
    { template_id: lookalike, lang: 'pt', title: 'aaab', description: '' },
  ]
  const filters: Array<Record<string, unknown>> = []
  const find: WorldSearchFinder = async (filter) => {
    filters.push(filter)
    const re = filter.$or[0].title as RegExp
    return rows
      .filter((row) => filter.lang === row.lang && (re.test(row.title) || re.test(row.description)))
      .map((row) => ({ template_id: row.template_id }))
  }

  const ids = await searchTemplateIds(pt, 'a+b', { find })
  assert.deepEqual(ids.map((id) => id.toHexString()), [plain.toHexString()], 'a "+" is a plus, not a repetition')
  assert.equal(filters.length, 1)
  assert.equal(filters[0].lang, 'pt')

  rows.push({ template_id: lookalike, lang: 'pt', title: 'O Café', description: 'Uma canção.' })
  for (const term of ['cafe', 'CAFÉ', 'cancao', 'canção']) {
    assert.deepEqual((await searchTemplateIds(pt, term, { find })).map((id) => id.toHexString()), [lookalike.toHexString()], `"${term}" must match whatever its accents`)
  }
  assert.deepEqual(await searchTemplateIds(pt, 'cafo', { find }), [], 'another letter is not an accent')
  filters.length = 1

  assert.deepEqual(await searchTemplateIds(pt, '   ', { find }), [], 'an empty term matches nothing')
  assert.equal(filters.length, 1, 'an empty term must not read the store')
})

// ── (n) the service only widens behind a searchLanguage guard ──────────────
const templateServiceSource = readFileSync(`${root}/src/services/template.service.ts`, 'utf8')

/** Reads the source's shape; a mutant source must fail it (see the bite). */
function searchLanguageWiring(serviceSource: string, controllerSource: string) {
  const listPublished = section(serviceSource, 'async listPublished(', 'async forYouPage(')
  const searchBlock = section(listPublished, 'if (search) {', 'if (filters.kind)')
  assert.ok(searchBlock.includes('if (filters.searchLanguage) {'), 'the translated search must be behind a searchLanguage guard')
  assert.ok(searchBlock.includes('searchTemplateIds('), 'the service must query the translated store')
  const guard = searchBlock.indexOf('if (filters.searchLanguage) {')
  assert.ok(searchBlock.indexOf('_id: { $in:') > guard, 'the $in clause must sit inside the searchLanguage branch')

  const listController = section(controllerSource, 'listPublished: async (', 'listGenres: async')
  assert.ok(listController.includes('searchLanguage: entry'), 'the controller must pass the app language to the list')
  assert.ok(
    listController.indexOf('const entry =') < listController.indexOf('templateService.listPublished('),
    'the entry must be computed before the service call',
  )
}

check('(n) the search widens only inside a searchLanguage guard, and the controller passes it', () => {
  searchLanguageWiring(templateServiceSource, controller)
})

// ── (o) the English search treats the player's words literally ─────────────
/** The search block must build its $regex from the escaped term only. */
function literalSearch(serviceSource: string) {
  const listPublished = section(serviceSource, 'async listPublished(', 'async forYouPage(')
  const searchBlock = section(listPublished, 'if (search) {', 'if (filters.kind)')
  assert.ok(searchBlock.includes('const literal = escapeRegExp(search)'), 'the term must be escaped')
  assert.ok(!searchBlock.includes('$regex: search'), 'no $regex may take the raw term')
  assert.equal((searchBlock.match(/\$regex: literal/g) ?? []).length, 2, 'title and description use the escaped term')
}

check('(o) a bracket or plus in a search is literal, never a pattern (no 500 on "(")', () => {
  literalSearch(templateServiceSource)
})

// ── bites: each rule, removed, must make its check fail ────────────────────
function replaceOnce(source: string, from: string, to: string, label: string): string {
  const parts = source.split(from)
  assert.equal(parts.length, 2, `anchor for "${label}" not found exactly once; update this audit`)
  return parts.join(to)
}

type ServiceModule = typeof import('../src/services/world-language.service')

/** Import a mutated in-memory copy of the service, so a bite runs the real code. */
async function mutatedService(source: string): Promise<ServiceModule> {
  const dir = mkdtempSync(join(tmpdir(), 'world-language-'))
  const file = join(dir, 'service.ts')
  // The copy sits outside `src/services/`, so its relative imports are rewritten
  // to absolute ones; nothing else about it changes.
  const rewritten = source
    .replaceAll("'../utils/reply-language'", `'${root}/src/utils/reply-language'`)
    .replaceAll("'./group-chat/authored-language'", `'${root}/src/services/group-chat/authored-language'`)
    .replaceAll("'../utils/mongo-id'", `'${root}/src/utils/mongo-id'`)
    .replaceAll("'../config/mongo'", `'${root}/src/config/mongo'`)
    .replaceAll("'../utils/name-match'", `'${root}/src/utils/name-match'`)
    .replaceAll("'../utils/logger'", `'${root}/src/utils/logger'`)
    .replaceAll("'../models/world-text-translation.model'", `'${root}/src/models/world-text-translation.model'`)
    .replaceAll("'../models/world-template.model'", `'${root}/src/models/world-template.model'`)
  writeFileSync(file, rewritten)
  return (await import(file)) as ServiceModule
}

async function bitePrimeCalls(source: string): Promise<number> {
  const { localizeWorldTemplates: localize } = await mutatedService(source)
  let calls = 0
  const deps: WorldLanguageDeps = { prime: async () => { calls++ } }
  await localize([alpha], { entry: undefined, requesterId: null }, deps)
  return calls
}

async function biteOverlaysOwn(source: string): Promise<boolean> {
  const { localizeWorldTemplates: localize } = await mutatedService(source)
  const mine = world({
    id: '000000000000000000000005', creator: creatorA,
    title: 'My Own Coast', description: 'Written by me.',
  })
  const map = ptMap()
  map.set(cacheInput(entry('pt'), 'My Own Coast'), 'A Minha Costa')
  const { deps } = mapCache(map)
  const [shown] = await localize([mine], { entry: entry('pt'), requesterId: creatorA.toHexString() }, deps)
  return shown.title !== 'My Own Coast'
}

async function biteCopiesUnchanged(source: string): Promise<boolean> {
  const { localizeWorldTemplates: localize } = await mutatedService(source)
  const { deps } = mapCache(new Map())
  const [shown] = await localize([alpha], { entry: entry('pt'), requesterId: null }, deps)
  return shown !== alpha
}

/** True when the creator's own tags come back translated, which is the leak. */
async function biteTranslatesOwnTags(source: string): Promise<boolean> {
  const { localizeWorldTemplates: localize } = await mutatedService(source)
  const mine = taggedWorld({ id: '000000000000000000000025', creator: creatorA, title: 'My Own Tags', description: 'Written by me.' })
  const tagged = taggedWorld({ id: '000000000000000000000026' })
  const map = taggedPtMap()
  map.set(cacheInput(entry('pt'), 'My Own Tags'), 'A Minha Marca')
  map.set(cacheInput(entry('pt'), 'Written by me.'), 'Escrito por mim.')
  const { deps } = mapCache(map)
  const [shown] = await localize([mine, tagged], { entry: entry('pt'), requesterId: creatorA.toHexString() }, deps)
  return shown.scene_tags !== mine.scene_tags
}

/** True when a member's name comes back translated, which is the leak. */
async function biteTranslatesMemberName(source: string): Promise<boolean> {
  const { localizeWorldTemplates: localize } = await mutatedService(source)
  const group = groupWorld({ id: '000000000000000000000033' })
  const { deps } = fullMapCache(groupPtMap())
  const [shown] = await localize([group], { entry: entry('pt'), requesterId: null }, deps)
  const members = (shown.members ?? []) as Array<Record<string, unknown>>
  return members.some((m) => m.name === 'Mara Vell PT' || m.name === 'Ivo Brand PT')
}

/** True when a woman's role comes back in the plain form, which is the leak. */
async function biteGenderedRole(source: string): Promise<boolean> {
  const { localizeWorldTemplates: localize } = await mutatedService(source)
  const group = groupWorld({ id: '000000000000000000000044', members: [{ name: 'Mara Vell', role: 'Innkeeper' }] })
  const origin = { _id: new ObjectId('000000000000000000000044'), seed_cast: [{ name: 'Mara Vell', group: { gender: 'female' as const } }] }
  const map = new Map<string, string>()
  map.set(cacheInput(entry('es'), 'Innkeeper', 'female'), 'Estalajadeira')
  map.set(cacheInput(entry('es'), 'Innkeeper'), 'Estalajadeiro')
  const { deps } = genderedMapCache(map)
  const [shown] = await localize([group], { entry: entry('es'), requesterId: null, sources: [origin] }, deps)
  const role = (shown.members as Array<Record<string, unknown>>)[0].role
  return role !== 'Estalajadeira'
}

/** True when a group row is overlaid, which is the leak. */
async function biteGroupRowSkip(source: string): Promise<boolean> {
  const { localizeTemplateRows: localizeRows } = await mutatedService(source)
  const group = groupWorld({ id: '000000000000000000000045' })
  const deps: WorldLanguageDeps = {
    prime: async (_lang, texts, warm) => {
      for (const raw of texts) {
        const text = typeof raw === 'string' ? raw : raw.text
        warm.values.set(cacheInput(entry('pt'), text), `PT ${text}`)
      }
    },
  }
  const rows = [{ template: group }]
  const out = await localizeRows(rows, { entry: entry('pt'), requesterId: null }, deps)
  return out[0].template !== rows[0].template
}

type AuthoredModule = typeof import('../src/services/group-chat/authored-language')

/** Import a mutated in-memory copy of the translator, so a bite runs the real code. */
async function mutatedAuthored(source: string): Promise<AuthoredModule> {
  const dir = mkdtempSync(join(tmpdir(), 'authored-language-'))
  const file = join(dir, 'authored-language.ts')
  const rewritten = source
    .replaceAll("'../../../worker/lib/witness-copy'", `'${root}/worker/lib/witness-copy'`)
    .replaceAll("'../../config/mongo'", `'${root}/src/config/mongo'`)
    .replaceAll("'../../utils/logger'", `'${root}/src/utils/logger'`)
    .replaceAll("'../../utils/reply-language'", `'${root}/src/utils/reply-language'`)
    .replaceAll("'../../utils/token-counter'", `'${root}/src/utils/token-counter'`)
    .replaceAll("'../../models/world-template.model'", `'${root}/src/models/world-template.model'`)
    .replaceAll("'../../ai/client'", `'${root}/src/ai/client'`)
    .replaceAll("'../../ai'", `'${root}/src/ai'`)
    .replaceAll("'../world-derivations.service'", `'${root}/src/services/world-derivations.service'`)
    .replaceAll("'./types'", `'${root}/src/services/group-chat/types'`)
  writeFileSync(file, rewritten)
  return (await import(file)) as AuthoredModule
}

async function biteSplitOnFailure(source: string): Promise<boolean> {
  const { translateAuthoredItems: translate } = await mutatedAuthored(source)
  const { call } = fakeAuthoredCall(true)
  const shown = await translate({ entry: entry('pt'), items: SPLIT_ITEMS }, { call, splitOnFailure: true })
  return shown.get(authoredItemKey(SPLIT_ITEMS[0])) !== `PT ${SPLIT_ITEMS[0].text}`
}

/** True when the check throws, which is what a caught mutant looks like. */
function throwsLike(work: () => void): boolean {
  try {
    work()
    return false
  } catch {
    return true
  }
}

/** A mutant must be caught: `caught` is what the real check would see. */
function bite(name: string, caught: boolean) {
  if (caught) {
    console.log(`BITE ok ${name}`)
  } else {
    failures++
    console.log(`FAIL bite: ${name}: the check survived its mutant`)
  }
}

async function runBites(): Promise<void> {
  const service = readFileSync(`${root}/src/services/world-language.service.ts`, 'utf8')

  // The English early return removed: an English read primes the cache.
  const noEnglishReturn = replaceOnce(service, 'if (!params.entry) return templates', 'if (!params.entry && false) return templates', 'the English early return')
  bite('the English early return', (await bitePrimeCalls(noEnglishReturn)) !== 0)

  // The creator filter removed: the creator's own world is overlaid.
  const noCreatorFilter = replaceOnce(
    service,
    'Boolean(params.statsOnly) || ownedByRequester(t)',
    'Boolean(params.statsOnly)',
    'the creator filter',
  )
  bite('the creator filter', await biteOverlaysOwn(noCreatorFilter))

  // The "no change -> original object" rule removed: an untranslated world is a copy.
  const alwaysCopy = replaceOnce(service, 'if (!changed) return template', 'if (!changed) return next', 'the no-change rule')
  bite('the no-change rule', await biteCopiesUnchanged(alwaysCopy))

  // The stats-only guard removed for tags: the creator's own tags are translated.
  const TAG_LINE = "        if (Array.isArray(template.scene_tags)) next.scene_tags = template.scene_tags.map((tag) => typeof tag === 'string' ? shown(tag) : tag)\n"
  const tagsUnguarded = replaceOnce(
    replaceOnce(service, TAG_LINE, '', 'the tag overlay line'),
    '      const statKeys = Object.keys(template.base_stats_template ?? {})',
    `      if (Array.isArray(template.scene_tags)) next.scene_tags = template.scene_tags.map((tag) => typeof tag === 'string' ? shown(tag) : tag)\n      const statKeys = Object.keys(template.base_stats_template ?? {})`,
    'the stat keys line',
  )
  bite('the stats-only tag guard', await biteTranslatesOwnTags(tagsUnguarded))

  // The member-name guard removed: the overlay also maps `name` through `shown`.
  const namesTranslated = replaceOnce(
    service,
    "            return { ...m, role: shownRole(m.role, gender) }",
    "            return { ...m, role: shownRole(m.role, gender), ...(typeof m.name === 'string' ? { name: shown(m.name) } : {}) }",
    'the member name guard',
  )
  bite('the member name guard', await biteTranslatesMemberName(namesTranslated))

  // The gendered lookup removed: the role is looked up by its plain key only.
  const plainRoleOnly = replaceOnce(
    service,
    '(gender ? warm.values.get(cacheInput(entry, role, gender)) : undefined)',
    '(undefined)',
    'the gendered role lookup',
  )
  bite('the gendered role lookup', await biteGenderedRole(plainRoleOnly))

  // The group-row skip removed: a group row is overlaid against the app language.
  const noGroupSkip = replaceOnce(
    service,
    "(template as { kind?: unknown }).kind === 'group'",
    'false',
    'the group-row skip',
  )
  bite('the group-row skip', await biteGroupRowSkip(noGroupSkip))

  // The solo frame overlay removed: the realm header stays English in a pt/es save.
  const noSoloFrame = replaceOnce(
    playWsSource,
    'localizeWorldTemplates([responseState.template], { entry: soloEntry',
    'Promise.resolve([responseState.template], { entry: soloEntry',
    'the solo frame overlay',
  )
  bite('the solo frame overlay', throwsLike(() => soloFrameWiring(noSoloFrame)))

  // A title left as stored, in each of the places that show one.
  const raw = (source: string, from: string, label: string) => replaceOnce(source, from, 'untranslated(', label)
  bite('the chat title', throwsLike(() => titleWiring({ ...titleSources, chats: raw(titleSources.chats, 'localizeWorldTitles(stored', 'the chat title') })))
  bite('the starter cards', throwsLike(() => titleWiring({ ...titleSources, routes: raw(titleSources.routes, 'await localizeWorldTemplates(templates.map(', 'the starter cards') })))
  bite('the draft language', throwsLike(() => draftWiring(autofillSource, replaceOnce(groupDraftSource, 'personDraftPrompt(form.adult), ...draftLanguageRule(form.language)', 'personDraftPrompt(form.adult)', 'the draft language'), controller)))

  // A group's opening never filled, and a publish that skips groups.
  const noOpening = replaceOnce(service, "if (template.kind === 'group' && template.opening_lines?.length) {", 'if (false as boolean) {', 'the group opening fill')
  const unfilled = await mutatedService(noOpening)
  bite('the group opening fill', await groupOpeningFill(unfilled).then(() => false, () => true))
  const ungendered = await mutatedService(replaceOnce(service, 'openingLineItems(template.opening_lines, template.seed_cast ?? [])', 'openingLineItems(template.opening_lines, [])', 'the speaker genders'))
  bite('the opening speaker genders', await groupOpeningFill(ungendered).then(() => false, () => true))
  bite('a publish that skips groups', throwsLike(() => controllerCheck(replaceOnce(controller, "if (stored && stored.visibility !== 'private')", "if (stored && stored.kind !== 'group' && stored.visibility !== 'private')", 'the group publish'))))

  // The language guard removed: an English save reads the cache on every load.
  const noEntityGuard = replaceOnce(playWsSource, 'const entityNames = soloEntry && instanceId', 'const entityNames = instanceId', 'the entity names guard')
  bite('the entity names guard', throwsLike(() => soloFrameWiring(noEntityGuard)))

  // splitOnFailure ignored: a truncated chunk's items are never retried alone.
  const authored = readFileSync(`${root}/src/services/group-chat/authored-language.ts`, 'utf8')
  const noSplit = replaceOnce(
    authored,
    'if (!deps.splitOnFailure || chunk.length === 1) return',
    'if (true) return',
    'the splitOnFailure branch',
  )
  bite('splitOnFailure', await biteSplitOnFailure(noSplit))

  // The searchLanguage guard removed: the $in clause widens every search.
  const noGuard = replaceOnce(templateServiceSource, 'if (filters.searchLanguage) {', 'if (true) {', 'the searchLanguage guard')
  bite('the searchLanguage guard', throwsLike(() => searchLanguageWiring(noGuard, controller)))

  // The escape removed: a raw "(" reaches Mongo again.
  const rawTerm = replaceOnce(templateServiceSource, "{ title: { $regex: literal, $options: 'i' } },", "{ title: { $regex: search, $options: 'i' } },", 'the literal search')
  bite('the literal search', throwsLike(() => literalSearch(rawTerm)))
}

if (process.argv.includes('--bites')) await runBites()
await runChecks()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
