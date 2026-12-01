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
  worldDisplayTexts,
  type WorldLanguageDeps,
} from '../src/services/world-language.service'
import { cacheInput, type AuthoredLanguageWarm } from '../src/services/group-chat/authored-language'
import { enabledReplyLanguages, type ReplyLanguageEntry } from '../src/utils/reply-language'
import type { WorldTemplateDoc } from '../src/models/world-template.model'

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
}

if (process.argv.includes('--bites')) await runBites()
await runChecks()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
