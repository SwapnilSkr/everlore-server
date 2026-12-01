/**
 * THE ARCHIVE IN THE SAVE'S LANGUAGE (§4.0 of
 * `everlore-docs/phases/app-language.md`).
 *
 * Memories, the recap, threads, relationships, card memories and places are
 * overlaid from the translation cache at read time and never call a model,
 * while everything that decides what happened keeps reading the English text.
 * This audit pins:
 *   (a) English, unset, off and group saves return the SAME value and read nothing;
 *   (b) each response collects exactly its listed fields — never a name, a quote
 *       of the story, the recap spine or an event preview;
 *   (c) a pt/es response with every text cached is fully overlaid and nothing
 *       else moves;
 *   (d) a response with nothing cached returns the SAME value, and the
 *       background fill gets the distinct misses, capped;
 *   (e) one cache read per response, and a failing read serves English;
 *   (f) a `shown` that changes nothing copies nothing;
 *   (g) the controller passes each handler's paths and the memory job warms the
 *       new memories without awaiting.
 *
 * --bites mutates in-memory copies of the same source, one rule at a time, and
 * requires each mutant to make its check fail.
 *
 *   bun --no-env-file run scripts/archive-language-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ARCHIVE_MISS_CAP,
  ARCHIVE_PATHS,
  archiveLanguageFor,
  collectArchiveTexts,
  localizeArchive,
  replaceArchiveTexts,
  type ArchiveLanguageDeps,
} from '../src/services/archive-language.service'
import { cacheInput, type AuthoredLanguageWarm } from '../src/services/group-chat/authored-language'
import { enabledReplyLanguages, type ReplyLanguageEntry } from '../src/utils/reply-language'
import { env } from '../src/config/env'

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
const es = () => entry('es')
const shownAs = (text: string) => `ES ${text}`

/** A prime that answers from a map and counts its calls; an absent text stays unset. */
function mapPrime(map: Map<string, string>) {
  const calls: string[][] = []
  const prime = async (lang: ReplyLanguageEntry, texts: Iterable<string | { text: string }>, warm: AuthoredLanguageWarm) => {
    const seen = [...texts].map((raw) => (typeof raw === 'string' ? raw : String(raw?.text ?? '')))
    calls.push(seen)
    for (const text of seen) {
      const rendered = map.get(cacheInput(lang, text))
      if (rendered !== undefined) warm.values.set(cacheInput(lang, text), rendered)
    }
  }
  return { prime, calls }
}

/** Every text of a fixture translated, keyed for the cache. */
function fullMap(lang: ReplyLanguageEntry, texts: readonly string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const text of texts) map.set(cacheInput(lang, text), shownAs(text))
  return map
}

// ── fixtures shaped like the real responses ────────────────────────────────
const FIXTURES = {
  memories: [
    { id: 'm1', type: 'event', text: 'The lamp goes out.', location_name: 'The Lantern Room', importance: 4, emotional_valence: null },
  ],
  recap: {
    spine: 'PROSE SPINE',
    recap_text: 'PROSE SPINE',
    where: 'The Lantern Room',
    current_place: 'The Lantern Room',
    when: 'DUSK LABEL',
    open_threads: [{ id: 't1', text: 'Who took the lamp?', importance: 3 }],
    bonds: [{ id: 'c1', name: 'Mara Vell', disposition: 'Wary', meters: null }],
  },
  threads: {
    open: [{ id: 't2', text: 'The door is locked.', type: 'mystery', importance: 3 }],
    resolved: [{ id: 't3', text: 'The bell was found.', type: 'mystery', importance: 2 }],
  },
  relationships: {
    characters: [{
      id: 'c1',
      name: 'Mara Vell',
      role: 'Innkeeper',
      disposition: 'Wary',
      meters: null,
      state: null,
      observations: [{ evidence: 'QUOTED EVIDENCE' }],
      mention_count: 4,
      moments: [{ label: 'The inn door', sequence: 3 }],
    }],
  },
  characterMemories: {
    character: { id: 'c1', name: 'Mara Vell', role: 'Innkeeper' },
    memories: [{ id: 'm2', text: 'She remembered the lamp.', type: 'relationship', importance: 5 }],
  },
  locations: {
    current_location: { entity_id: 'e1', name: 'The Lantern Room' },
    places: [
      { entity_id: 'e1', name: 'The Lantern Room', parent_id: null },
      { entity_id: 'e2', name: 'The Harbor', parent_id: null },
    ],
  },
  locationJournal: {
    location: {
      entity_id: 'e1',
      name: 'The Lantern Room',
      permanent_facts: ['A brass lamp hangs here.'],
      current_state: ['The lamp is out.'],
    },
    events: [{ id: 'ev1', preview: 'PROSE PREVIEW' }],
    memories: [{ id: 'm3', text: 'The dark room smelled of oil.' }],
  },
} as const

const EXPECTED_TEXTS: Record<keyof typeof ARCHIVE_PATHS, string[]> = {
  memories: ['The lamp goes out.', 'The Lantern Room'],
  recap: ['Who took the lamp?', 'Wary', 'The Lantern Room', 'The Lantern Room'],
  threads: ['The door is locked.', 'The bell was found.'],
  relationships: ['Innkeeper', 'Wary', 'The inn door'],
  characterMemories: ['Innkeeper', 'She remembered the lamp.'],
  locations: ['The Lantern Room', 'The Lantern Room', 'The Harbor'],
  locationJournal: ['The Lantern Room', 'A brass lamp hangs here.', 'The lamp is out.', 'The dark room smelled of oil.'],
}

/** Prose, quotes, the recap spine and previews must never reach the translator. */
const FORBIDDEN = ['Mara Vell', 'PROSE SPINE', 'DUSK LABEL', 'QUOTED EVIDENCE', 'PROSE PREVIEW']

/** What each response looks like once every listed field is translated, by hand. */
const EXPECTED: Record<keyof typeof ARCHIVE_PATHS, unknown> = {
  memories: [{ id: 'm1', type: 'event', text: 'ES The lamp goes out.', location_name: 'ES The Lantern Room', importance: 4, emotional_valence: null }],
  recap: {
    spine: 'PROSE SPINE',
    recap_text: 'PROSE SPINE',
    where: 'ES The Lantern Room',
    current_place: 'ES The Lantern Room',
    when: 'DUSK LABEL',
    open_threads: [{ id: 't1', text: 'ES Who took the lamp?', importance: 3 }],
    bonds: [{ id: 'c1', name: 'Mara Vell', disposition: 'ES Wary', meters: null }],
  },
  threads: {
    open: [{ id: 't2', text: 'ES The door is locked.', type: 'mystery', importance: 3 }],
    resolved: [{ id: 't3', text: 'ES The bell was found.', type: 'mystery', importance: 2 }],
  },
  relationships: {
    characters: [{
      id: 'c1',
      name: 'Mara Vell',
      role: 'ES Innkeeper',
      disposition: 'ES Wary',
      meters: null,
      state: null,
      observations: [{ evidence: 'QUOTED EVIDENCE' }],
      mention_count: 4,
      moments: [{ label: 'ES The inn door', sequence: 3 }],
    }],
  },
  characterMemories: {
    character: { id: 'c1', name: 'Mara Vell', role: 'ES Innkeeper' },
    memories: [{ id: 'm2', text: 'ES She remembered the lamp.', type: 'relationship', importance: 5 }],
  },
  locations: {
    current_location: { entity_id: 'e1', name: 'ES The Lantern Room' },
    places: [
      { entity_id: 'e1', name: 'ES The Lantern Room', parent_id: null },
      { entity_id: 'e2', name: 'ES The Harbor', parent_id: null },
    ],
  },
  locationJournal: {
    location: {
      entity_id: 'e1',
      name: 'ES The Lantern Room',
      permanent_facts: ['ES A brass lamp hangs here.'],
      current_state: ['ES The lamp is out.'],
    },
    events: [{ id: 'ev1', preview: 'PROSE PREVIEW' }],
    memories: [{ id: 'm3', text: 'ES The dark room smelled of oil.' }],
  },
}

const KEYS = Object.keys(ARCHIVE_PATHS) as Array<keyof typeof ARCHIVE_PATHS>
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// ── (a) English, unset, off and group return the same value, no read ───────
check('(a) English, unset, off and group return the SAME value and read nothing', async () => {
  let calls = 0
  const deps: ArchiveLanguageDeps = {
    language: async () => undefined,
    prime: async () => { calls++ },
  }
  for (const key of KEYS) {
    const fixture = FIXTURES[key]
    const out = await localizeArchive('000000000000000000000001', fixture, ARCHIVE_PATHS[key], deps)
    assert.equal(out, fixture, `${key}: an English save must get the same object back`)
  }
  assert.equal(calls, 0, 'an English save must make no cache read')

  // The registry only answers for an enabled code, exactly as in production; the
  // test shell exports no REPLY_LANGUAGES, so it is enabled for this check only.
  const saved = env.REPLY_LANGUAGES
  env.REPLY_LANGUAGES = ENABLED
  try {
    const group = await archiveLanguageFor('000000000000000000000001', {
      find: async () => ({ reply_language: 'es', group_state: {} }),
    })
    assert.equal(group, undefined, 'a group save has no Archive overlay')
    const solo = await archiveLanguageFor('000000000000000000000001', {
      find: async () => ({ reply_language: 'es' }),
    })
    assert.equal(solo?.code, 'es', 'a solo save reads its own reply_language')
    const english = await archiveLanguageFor('000000000000000000000001', {
      find: async () => ({ reply_language: 'en' }),
    })
    assert.equal(english, undefined, 'an explicit English save is English')
    const missing = await archiveLanguageFor('000000000000000000000001', { find: async () => null })
    assert.equal(missing, undefined, 'a missing instance is English')
    const broken = await archiveLanguageFor('000000000000000000000001', {
      find: async () => { throw new Error('mongo down') },
    })
    assert.equal(broken, undefined, 'a failed language read is English')
  } finally {
    env.REPLY_LANGUAGES = saved
  }
})

// ── (b) exactly the listed fields, never prose, quotes or names ────────────
check('(b) every response collects exactly its listed fields', () => {
  for (const key of KEYS) {
    const texts = collectArchiveTexts(FIXTURES[key], ARCHIVE_PATHS[key])
    assert.deepEqual(texts, EXPECTED_TEXTS[key], `${key}: collected texts must be the listed ones, in order`)
    for (const forbidden of FORBIDDEN) {
      assert.equal(texts.includes(forbidden), false, `${key}: never collects "${forbidden}"`)
    }
  }
  assert.deepEqual(collectArchiveTexts(null, ARCHIVE_PATHS.memories), [], 'null is nothing')
  assert.deepEqual(collectArchiveTexts([{ text: '   ', location_name: 7 }], ARCHIVE_PATHS.memories), [], 'blanks and non-strings are skipped')
  assert.deepEqual(collectArchiveTexts({ open: 'not an array' }, ARCHIVE_PATHS.threads), [], 'a wrong type at any step is skipped')
})

// ── (c) everything cached: overlaid, nothing else moves ────────────────────
check('(c) a pt/es response with every text cached is fully overlaid', async () => {
  for (const key of KEYS) {
    const fixture = clone(FIXTURES[key]) as (typeof FIXTURES)[typeof key]
    const before = clone(fixture)
    const { prime } = mapPrime(fullMap(es(), EXPECTED_TEXTS[key]))
    const out = await localizeArchive('000000000000000000000001', fixture, ARCHIVE_PATHS[key], {
      language: async () => es(),
      prime,
      fill: () => { throw new Error('a full hit must not fill') },
    })
    assert.notEqual(out, fixture, `${key}: a translated response is a new container`)
    assert.deepEqual(out, EXPECTED[key], `${key}: every listed field is translated and nothing else changes`)
    assert.deepEqual(fixture, before, `${key}: the payload must not be mutated`)
  }
})

// ── (d) nothing cached: same value, misses (capped) go to the fill ─────────
check('(d) a response with nothing cached returns the SAME value and fills the distinct misses, capped', async () => {
  const hundred = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}`, text: `Memory ${index}` }))
  const filled: string[][] = []
  const { prime } = mapPrime(new Map())
  const out = await localizeArchive('000000000000000000000001', hundred, ARCHIVE_PATHS.memories, {
    language: async () => es(),
    prime,
    fill: (_id, _entry, texts) => { filled.push(texts) },
  })
  assert.equal(out, hundred, 'an all-missed response must keep its own array')
  assert.equal(filled.length, 1, 'the misses go to exactly one fill')
  assert.equal(filled[0].length, ARCHIVE_MISS_CAP, 'the fill is capped')
  assert.deepEqual(filled[0], hundred.slice(0, ARCHIVE_MISS_CAP).map((memory) => memory.text), 'the fill gets the distinct misses, first')

  const repeated = [{ id: 'a', text: 'Same line' }, { id: 'b', text: 'Same line' }]
  const once: string[][] = []
  const repeat = await localizeArchive('000000000000000000000001', repeated, ARCHIVE_PATHS.memories, {
    language: async () => es(),
    prime: mapPrime(new Map()).prime,
    fill: (_id, _entry, texts) => { once.push(texts) },
  })
  assert.equal(repeat, repeated)
  assert.deepEqual(once, [['Same line']], 'a repeated text is one miss')
})

// ── (e) one read per response; a failing read serves English ───────────────
check('(e) one cache read per response, and a read that throws returns the input', async () => {
  const { prime, calls } = mapPrime(fullMap(es(), EXPECTED_TEXTS.relationships))
  const out = await localizeArchive('000000000000000000000001', FIXTURES.relationships, ARCHIVE_PATHS.relationships, {
    language: async () => es(),
    prime,
  })
  assert.equal(calls.length, 1, 'a response primes once')
  assert.equal(out.characters[0].role, 'ES Innkeeper')

  const throwing: ArchiveLanguageDeps = {
    language: async () => es(),
    prime: async () => { throw new Error('cache down') },
  }
  const safe = await localizeArchive('000000000000000000000001', FIXTURES.memories, ARCHIVE_PATHS.memories, throwing)
  assert.equal(safe, FIXTURES.memories, 'an overlay failure must serve the English payload')
})

// ── (f) a `shown` that changes nothing copies nothing ──────────────────────
check('(f) a shown that changes nothing returns the same reference at every level', () => {
  const fixture = FIXTURES.relationships
  const out = replaceArchiveTexts(fixture, ARCHIVE_PATHS.relationships, (text) => text)
  assert.equal(out, fixture, 'the root must be the same reference')
  assert.equal(out.characters, fixture.characters, 'the array must be the same reference')
  assert.equal(out.characters[0], fixture.characters[0], 'the element must be the same reference')
  assert.equal(out.characters[0].moments, fixture.characters[0].moments, 'a nested array must be the same reference')
  assert.equal(out.characters[0].moments[0], fixture.characters[0].moments[0], 'a nested element must be the same reference')
  const unchanged = replaceArchiveTexts(FIXTURES.locationJournal, ARCHIVE_PATHS.locationJournal, (text) => text)
  assert.equal(unchanged, FIXTURES.locationJournal, 'leaf arrays are copied only when they change')
})

// ── (g) the controller and the memory job wire it up ───────────────────────
const controllerSource = readFileSync(`${root}/src/controllers/chronicle.controller.ts`, 'utf8')
const processorSource = readFileSync(`${root}/worker/processors/memory.processor.ts`, 'utf8')

function section(source: string, anchor: string, until: string): string {
  const start = source.indexOf(anchor)
  assert.ok(start >= 0, `anchor not found: ${anchor}`)
  const body = source.slice(start)
  const end = body.indexOf(until)
  assert.ok(end > 0, `end anchor not found: ${until}`)
  return body.slice(0, end)
}

/** Each handler must pass its own ARCHIVE_PATHS entry to the overlay. */
function archiveWiring(source: string): void {
  const handlers: Array<[string, string, string, keyof typeof ARCHIVE_PATHS]> = [
    ['getMemories: async (', 'getCalendar: async', 'getMemories', 'memories'],
    ['getRecap: async (', 'getThreads: async', 'getRecap', 'recap'],
    ['getThreads: async (', 'getRelationships: async', 'getThreads', 'threads'],
    ['getRelationships: async (', 'getConfirmedKinship: async', 'getRelationships', 'relationships'],
    ['getCharacterMemories: async (', 'getLocations: async', 'getCharacterMemories', 'characterMemories'],
    ['getLocations: async (', 'getLocationJournal: async', 'getLocations', 'locations'],
    ['getLocationJournal: async (', 'forkTimeline: async', 'getLocationJournal', 'locationJournal'],
  ]
  for (const [start, end, handler, key] of handlers) {
    const body = section(source, start, end)
    assert.ok(body.includes('localizeArchive(params.instanceId'), `${handler} does not overlay its response`)
    assert.ok(body.includes(`ARCHIVE_PATHS.${key}`), `${handler} does not pass ARCHIVE_PATHS.${key}`)
  }
}

function warmWiring(source: string): void {
  assert.ok(source.includes("from '../../src/services/archive-language.service'"), 'the memory job does not import the warm')
  const line = source.split('\n').find((candidate) => candidate.includes('warmArchiveTexts('))
  assert.ok(line, 'the memory job never warms the new memories')
  assert.ok(line.includes('if (!group'), 'a group batch must never warm the Archive')
  assert.equal(line.includes('await warmArchiveTexts('), false, 'the warm must not be awaited')
}

check('(g) the controller passes each handler\'s paths and the memory job warms unawaited', () => {
  archiveWiring(controllerSource)
  warmWiring(processorSource)
})

// ── bites: each rule, removed, must make its check fail ────────────────────
function replaceOnce(source: string, from: string, to: string, label: string): string {
  const parts = source.split(from)
  assert.equal(parts.length, 2, `anchor for "${label}" not found exactly once; update this audit`)
  return parts.join(to)
}

type ServiceModule = typeof import('../src/services/archive-language.service')

/** Import a mutated in-memory copy of the service, so a bite runs the real code. */
async function mutatedService(source: string): Promise<ServiceModule> {
  const dir = mkdtempSync(join(tmpdir(), 'archive-language-'))
  const file = join(dir, 'service.ts')
  const rewritten = source
    .replaceAll("'../utils/reply-language'", `'${root}/src/utils/reply-language'`)
    .replaceAll("'./group-chat/authored-language'", `'${root}/src/services/group-chat/authored-language'`)
    .replaceAll("'../config/mongo'", `'${root}/src/config/mongo'`)
    .replaceAll("'../utils/mongo-id'", `'${root}/src/utils/mongo-id'`)
    .replaceAll("'../utils/logger'", `'${root}/src/utils/logger'`)
  writeFileSync(file, rewritten)
  return (await import(file)) as ServiceModule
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
  const service = readFileSync(`${root}/src/services/archive-language.service.ts`, 'utf8')

  // The English early return removed: an English save primes the cache.
  const noEnglishReturn = replaceOnce(service, 'if (!entry) return value', 'if (!entry && false) return value', 'the English early return')
  const { localizeArchive: mutantLocalize } = await mutatedService(noEnglishReturn)
  let reads = 0
  try {
    await mutantLocalize('000000000000000000000001', FIXTURES.memories, ARCHIVE_PATHS.memories, {
      language: async () => undefined,
      prime: async () => { reads++ },
    })
  } catch {
    // The mutant has no entry to key a miss with; priming first is the leak.
  }
  bite('the English early return', reads !== 0)

  // A name collected: the relationships path gains `characters[].name`.
  bite('names are never collected', throwsLike(() => {
    const texts = collectArchiveTexts(FIXTURES.relationships, [...ARCHIVE_PATHS.relationships, 'characters[].name'])
    assert.equal(texts.includes('Mara Vell'), false, 'the relationships response must never collect a name')
  }))

  // The miss cap removed: every miss of 100 memories reaches one fill.
  const noCap = replaceOnce(service, 'misses.slice(0, ARCHIVE_MISS_CAP)', 'misses', 'the miss cap')
  const capped = await mutatedService(noCap)
  const hundred = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}`, text: `Memory ${index}` }))
  let filled = 0
  await capped.localizeArchive('000000000000000000000001', hundred, ARCHIVE_PATHS.memories, {
    language: async () => es(),
    prime: async () => {},
    fill: (_id, _entry, texts) => { filled = texts.length },
  })
  bite('the miss cap', filled !== ARCHIVE_MISS_CAP)

  // A handler losing its overlay: getRecap returns the service result bare.
  const unwrapped = replaceOnce(controllerSource, 'return localizeArchive(params.instanceId, await memoryService.buildRecap(', 'return (memoryService.buildRecap(', 'the recap overlay')
  bite('the controller overlay', throwsLike(() => archiveWiring(unwrapped)))

  // The warm awaited: the memory job holds curation for a translation.
  const awaitedWarm = replaceOnce(processorSource, 'void warmArchiveTexts(', 'await warmArchiveTexts(', 'the unawaited warm')
  bite('the unawaited warm', throwsLike(() => warmWiring(awaitedWarm)))
}

if (process.argv.includes('--bites')) await runBites()
await runChecks()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
