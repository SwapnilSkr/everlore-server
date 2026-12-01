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
  localizeWorldTemplates,
  searchTemplateIds,
  storeWorldSearchText,
  worldDisplayTexts,
  worldLongTexts,
  worldRoleTexts,
  type WorldLanguageDeps,
  type WorldSearchFinder,
} from '../src/services/world-language.service'
import {
  authoredItemKey,
  cacheInput,
  translateAuthoredItems,
  type AuthoredLanguageWarm,
  type GroupAuthoredRequest,
} from '../src/services/group-chat/authored-language'
import { enabledReplyLanguages, type ReplyLanguageEntry } from '../src/utils/reply-language'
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
check('(s) worldRoleTexts reads members when present, seed_cast for a stored group, nothing for a solo world', () => {
  assert.deepEqual(
    worldRoleTexts({ members: [{ role: 'Innkeeper' }, { role: 'Bard' }] }),
    ['Innkeeper', 'Bard'],
    'a public group payload carries the roles on its members',
  )
  assert.deepEqual(
    worldRoleTexts({
      kind: 'group',
      seed_cast: [
        { name: 'Mara', role: 'Innkeeper' },
        { name: 'Ivo', role: 'Bard' },
      ],
    }),
    ['Innkeeper', 'Bard'],
    'a stored group carries the roles on its seed_cast',
  )
  assert.deepEqual(
    worldRoleTexts({ kind: 'world', seed_cast: [{ name: 'Guide', role: 'Guide' }] }),
    [],
    'a solo world\'s cast is never shown, so it is never translated',
  )
  assert.deepEqual(
    worldRoleTexts({
      members: [{ role: '  ' }, { role: 7 }, {}, { role: 'Guard' }],
    }),
    ['Guard'],
    'blanks and non-strings are dropped, order kept',
  )
  assert.deepEqual(worldRoleTexts({}), [], 'no members and not a group is nothing')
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
    '          next.members = template.members.map((m) => m && typeof m.role === \'string\' ? { ...m, role: shown(m.role) } : m)',
    '          next.members = template.members.map((m) => m && typeof m.role === \'string\' ? { ...m, role: shown(m.role), ...(typeof m.name === \'string\' ? { name: shown(m.name) } : {}) } : m)',
    'the member name guard',
  )
  bite('the member name guard', await biteTranslatesMemberName(namesTranslated))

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
