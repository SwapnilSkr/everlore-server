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
 *   (g) the controller passes each handler's paths and person fields and the
 *       memory job warms the new memories without awaiting;
 *   (h) a person's own fields are shown in that person's gender — gendered
 *       rendering, else plain, else the source — and nothing else moves;
 *   (i) a person with no known gender goes to the fill by id, and the fill asks
 *       once for the gender and translates them in it;
 *   (j) the gender question: known cards, young 'unknown' cards and evidence-free
 *       cards are not sent; keys are code-minted; foreign keys and bad enums are
 *       dropped; 'unknown' is stored too; a failure returns what is known;
 *   (k) an English save never asks for a gender;
 *   (l) the card gender read: no ids is no read, and any failure is an empty map;
 *   (n) `searchWords` folds accents and lowercases, and a blank is nothing;
 *   (o) the Echoes search runs over what is shown: prefixes, an English fallback,
 *       names in `subjects`, the short-term drop, ranking, the source objects,
 *       and the blank/no-match/limit rules;
 *   (p) the controller searches in code only for a pt/es save, with one language
 *       read, and keeps the `$text` path for English and groups.
 *   (q) `placeNameGlossary` reads the Places tab names from the same cache:
 *       English is no read, blanks and duplicates drop, the first 30 count, a
 *       same-as-source hit is a miss, ONE prime and ONE fill, never throwing;
 *   (r) `placeNameRule` is empty for no pairs and the exact sentence otherwise;
 *   (s) the prompt joins the glossary to the language rule and the worker starts
 *       it from the places read, awaiting it only on a non-English turn;
 *   (t) an English prompt is byte-identical with or without place names, and an
 *       es prompt carries `PLACE NAMES:` in its last system message.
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
  ARCHIVE_PERSON_FIELDS,
  warmArchiveViews,
  archiveGenders,
  archiveLanguageFor,
  classifyArchiveGenders,
  collectArchiveTexts,
  fillArchiveTexts,
  genderFromCard,
  GENDER_UNASKED,
  localizeArchive,
  placeNameGlossary,
  replaceArchiveTexts,
  searchShownMemories,
  searchWords,
  type ArchiveFillItem,
  type ArchiveLanguageDeps,
} from '../src/services/archive-language.service'
import {
  cacheInput,
  settleAuthoredBackground,
  type AuthoredGender,
  type AuthoredItem,
  type AuthoredLanguageWarm,
} from '../src/services/group-chat/authored-language'
import { enabledReplyLanguages, replyLanguageRule, type ReplyLanguageEntry } from '../src/utils/reply-language'
import { buildPrompt, placeNameRule } from '../src/utils/prompt-builder'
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

/** A prime that answers plain texts from one map and gendered items from
 *  another, and records every item it was given. */
function itemPrime(plain: Map<string, string>, gendered: Map<string, string> = new Map()) {
  const calls: Array<Array<{ text: string; gender?: AuthoredGender }>> = []
  const prime = async (lang: ReplyLanguageEntry, texts: Iterable<string | AuthoredItem>, warm: AuthoredLanguageWarm) => {
    const items = [...texts].map((raw): AuthoredItem => (typeof raw === 'string'
      ? { text: raw }
      : { text: String(raw?.text ?? ''), gender: raw?.gender }))
    calls.push(items.map((item) => ({ text: item.text, gender: item.gender })))
    for (const item of items) {
      const key = cacheInput(lang, item.text, item.gender)
      const rendered = item.gender ? gendered.get(key) : plain.get(cacheInput(lang, item.text))
      if (rendered !== undefined) warm.values.set(key, rendered)
    }
  }
  return { prime, calls }
}

/** A gender read that answers a fixed map and counts its calls. */
function genderMap(map: Record<string, AuthoredGender | undefined>) {
  let calls = 0
  const genders = async (_id: string, ids: string[]) => {
    calls++
    const found = new Map<string, AuthoredGender | undefined>()
    for (const id of ids) found.set(id, map[id])
    return found
  }
  return { genders, count: () => calls }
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
    when: 'Opening scene',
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
  calendar: {
    calendars: [{ id: 'k1', name: 'Harrow Calendar', eras: ['First Age'], months: [{ name: 'Frost', days: 30 }], month_names: ['Frost'], weekdays: ['Lampday'], is_default: true }],
    month_names: ['Frost'],
    timelines: [{ id: 'l1', timeline_id: 'main', name: 'Main story' }],
    current_time_anchor: { sequence: 2, event_time_label: 'Next morning', timeline_id: 'main', story_calendar: { year: 1, era: 'First Age', label: 'Next morning' } },
    events: [{ id: 'ev2', type: 'travel', scene_tag: 'dialogue', milestone: 'The lamp is lit', time_advanced: 'Next morning', travel: { from: 'The Harbor', to: 'The Lantern Room' },
      time_anchor: { timeline_id: 'main', event_time_label: 'Next morning', story_calendar: { era: 'First Age', label: 'Next morning' } } }],
  },
  events: {
    events: [{ id: 'ev3', data: { ai_response: 'PROSE SPINE', player_input: 'QUOTED EVIDENCE', time_advanced: 'Next morning', travel: { from: 'The Harbor', to: 'The Lantern Room' } } }],
    total: 1,
  },
} as const

const EXPECTED_TEXTS: Record<keyof typeof ARCHIVE_PATHS, string[]> = {
  memories: ['The lamp goes out.', 'The Lantern Room'],
  recap: ['Who took the lamp?', 'The Lantern Room', 'The Lantern Room', 'Opening scene'],
  threads: ['The door is locked.', 'The bell was found.'],
  relationships: ['The inn door'],
  characterMemories: ['She remembered the lamp.'],
  locations: ['The Lantern Room', 'The Lantern Room', 'The Harbor'],
  locationJournal: ['The Lantern Room', 'A brass lamp hangs here.', 'The lamp is out.', 'The dark room smelled of oil.'],
  calendar: ['Harrow Calendar', 'First Age', 'Frost', 'Frost', 'Lampday', 'Frost', 'Main story', 'Next morning', 'First Age', 'Next morning',
    'Next morning', 'First Age', 'Next morning', 'The lamp is lit', 'Next morning', 'The Harbor', 'The Lantern Room'],
  events: ['The Harbor', 'The Lantern Room', 'Next morning'],
}

/** Prose, quotes, the recap spine and previews must never reach the translator. */
const FORBIDDEN = ['Mara Vell', 'PROSE SPINE', 'QUOTED EVIDENCE', 'PROSE PREVIEW']

/** A person's own fields, which travel with the person's gender rather than a path. */
const PERSON_TEXTS: Partial<Record<keyof typeof ARCHIVE_PATHS, string[]>> = {
  relationships: ['Innkeeper', 'Wary'],
  characterMemories: ['Innkeeper'],
  recap: ['Wary'],
}

/** The person descriptor a handler passes, or none for a response with no person. */
function personOf(key: keyof typeof ARCHIVE_PATHS): { list: string; fields: readonly string[] } | undefined {
  return key === 'relationships'
    ? ARCHIVE_PERSON_FIELDS.relationships
    : key === 'characterMemories'
      ? ARCHIVE_PERSON_FIELDS.characterMemories
      : key === 'recap' ? ARCHIVE_PERSON_FIELDS.recap : undefined
}

/** What each response looks like once every listed field is translated, by hand. */
const EXPECTED: Record<keyof typeof ARCHIVE_PATHS, unknown> = {
  memories: [{ id: 'm1', type: 'event', text: 'ES The lamp goes out.', location_name: 'ES The Lantern Room', importance: 4, emotional_valence: null }],
  recap: {
    spine: 'PROSE SPINE',
    recap_text: 'PROSE SPINE',
    where: 'ES The Lantern Room',
    current_place: 'ES The Lantern Room',
    when: 'ES Opening scene',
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
  calendar: {
    calendars: [{ id: 'k1', name: 'ES Harrow Calendar', eras: ['ES First Age'], months: [{ name: 'ES Frost', days: 30 }], month_names: ['ES Frost'], weekdays: ['ES Lampday'], is_default: true }],
    month_names: ['ES Frost'],
    timelines: [{ id: 'l1', timeline_id: 'main', name: 'ES Main story' }],
    current_time_anchor: { sequence: 2, event_time_label: 'ES Next morning', timeline_id: 'main', story_calendar: { year: 1, era: 'ES First Age', label: 'ES Next morning' } },
    events: [{ id: 'ev2', type: 'travel', scene_tag: 'dialogue', milestone: 'ES The lamp is lit', time_advanced: 'ES Next morning', travel: { from: 'ES The Harbor', to: 'ES The Lantern Room' },
      time_anchor: { timeline_id: 'main', event_time_label: 'ES Next morning', story_calendar: { era: 'ES First Age', label: 'ES Next morning' } } }],
  },
  events: {
    events: [{ id: 'ev3', data: { ai_response: 'PROSE SPINE', player_input: 'QUOTED EVIDENCE', time_advanced: 'ES Next morning', travel: { from: 'ES The Harbor', to: 'ES The Lantern Room' } } }],
    total: 1,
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
    // A person's own fields moved out of the paths; a name is still never one.
    for (const personText of PERSON_TEXTS[key] ?? []) {
      assert.equal(texts.includes(personText), false, `${key}: "${personText}" belongs to a person, not a path`)
    }
  }
  assert.equal(ARCHIVE_PATHS.relationships.includes('characters[].role'), false, 'a person field is not a path')
  assert.equal(ARCHIVE_PATHS.relationships.includes('characters[].disposition'), false, 'a person field is not a path')
  assert.equal(ARCHIVE_PATHS.characterMemories.includes('character.role'), false, 'a person field is not a path')
  assert.deepEqual(collectArchiveTexts(null, ARCHIVE_PATHS.memories), [], 'null is nothing')
  assert.deepEqual(collectArchiveTexts([{ text: '   ', location_name: 7 }], ARCHIVE_PATHS.memories), [], 'blanks and non-strings are skipped')
  assert.deepEqual(collectArchiveTexts({ open: 'not an array' }, ARCHIVE_PATHS.threads), [], 'a wrong type at any step is skipped')
})

// ── (c) everything cached: overlaid, nothing else moves ────────────────────
check('(c) a pt/es response with every text cached is fully overlaid', async () => {
  for (const key of KEYS) {
    const fixture = clone(FIXTURES[key]) as (typeof FIXTURES)[typeof key]
    const before = clone(fixture)
    // A person's own field is cached in her gender too, so nothing is missed.
    const gendered = new Map<string, string>()
    for (const text of PERSON_TEXTS[key] ?? []) gendered.set(cacheInput(es(), text, 'female'), shownAs(text))
    const { prime } = itemPrime(fullMap(es(), [...EXPECTED_TEXTS[key], ...(PERSON_TEXTS[key] ?? [])]), gendered)
    const out = await localizeArchive('000000000000000000000001', fixture, ARCHIVE_PATHS[key], {
      language: async () => es(),
      prime,
      genders: genderMap({ c1: 'female' }).genders,
      fill: () => { throw new Error('a full hit must not fill') },
    }, personOf(key))
    assert.notEqual(out, fixture, `${key}: a translated response is a new container`)
    assert.deepEqual(out, EXPECTED[key], `${key}: every listed field is translated and nothing else changes`)
    assert.deepEqual(fixture, before, `${key}: the payload must not be mutated`)
  }
})

// ── (d) nothing cached: same value, misses (capped) go to the fill ─────────
check('(d) a response with nothing cached returns the SAME value and fills the distinct misses, capped', async () => {
  const hundred = Array.from({ length: 100 }, (_, index) => ({ id: `m${index}`, text: `Memory ${index}` }))
  const filled: ArchiveFillItem[][] = []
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
  const once: ArchiveFillItem[][] = []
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
  const genders = genderMap({ c1: 'female' })
  const out = await localizeArchive('000000000000000000000001', FIXTURES.relationships, ARCHIVE_PATHS.relationships, {
    language: async () => es(),
    prime,
    genders: genders.genders,
    fill: () => {},
  }, ARCHIVE_PERSON_FIELDS.relationships)
  assert.equal(calls.length, 1, 'a response primes once')
  assert.equal(genders.count(), 1, 'one gender read for the whole response')
  assert.equal(out.characters[0].moments[0].label, 'ES The inn door')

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

/** Each handler must pass its own ARCHIVE_PATHS entry to the overlay, and the
 *  three responses with a person must pass that person's fields too. */
function archiveWiring(source: string): void {
  const handlers: Array<[string, string, string, keyof typeof ARCHIVE_PATHS]> = [
    ['getEvents: async (', 'getMemories: async', 'getEvents', 'events'],
    ['getCalendar: async (', 'getRecap: async', 'getCalendar', 'calendar'],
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
    assert.ok(body.includes('localizeArchive('), `${handler} does not overlay its response`)
    assert.ok(body.includes('params.instanceId'), `${handler} does not overlay its response`)
    assert.ok(body.includes(`ARCHIVE_PATHS.${key}`), `${handler} does not pass ARCHIVE_PATHS.${key}`)
    const person = key === 'relationships' || key === 'characterMemories' || key === 'recap'
    assert.equal(
      body.includes(`ARCHIVE_PERSON_FIELDS.${key}`),
      person,
      person ? `${handler} does not pass ${key}'s person fields` : `${handler} must not name a person`,
    )
  }
}

function warmWiring(source: string): void {
  assert.ok(source.includes("from '../../src/services/archive-language.service'"), 'the memory job does not import the warm')
  const line = source.split('\n').find((candidate) => candidate.includes('warmArchiveTexts('))
  assert.ok(line, 'the memory job never warms the new memories')
  assert.ok(line.includes('if (!group'), 'a group batch must never warm the Archive')
  assert.equal(line.includes('await warmArchiveTexts('), false, 'the warm must not be awaited')
  assert.ok(source.includes('if (!group) void warmArchiveViews('), 'the memory job never warms the people and Almanac pages, or awaits them')
}

check('(g) the controller passes each handler\'s paths and the memory job warms unawaited', () => {
  archiveWiring(controllerSource)
  warmWiring(processorSource)
})

check('(g2) the page warm fills what the people and Almanac pages miss, and English reads neither', async () => {
  const filled: string[] = []
  let reads = 0
  const read = {
    relationships: async () => { reads++; return clone(FIXTURES.relationships) },
    calendar: async () => { reads++; return clone(FIXTURES.calendar) },
  }
  await warmArchiveViews('000000000000000000000001', read, { language: async () => undefined })
  assert.equal(reads, 0, 'an English save reads no page')
  await warmArchiveViews('000000000000000000000001', read, {
    language: async () => es(),
    prime: itemPrime(new Map()).prime,
    genders: genderMap({ c1: 'female' }).genders,
    fill: (_id, _entry, items) => { filled.push(...items.map((item) => (typeof item === 'string' ? item : item.text))) },
  })
  for (const text of ['Wary', 'Innkeeper', 'The inn door', 'Next morning', 'The Harbor', 'Harrow Calendar']) assert.ok(filled.includes(text), `"${text}" is never warmed`)
  await warmArchiveViews('000000000000000000000001', { ...read, relationships: async () => { throw new Error('down') } }, { language: async () => es() })
})

/** The real module, so a scenario can run the real code and a bite can run a
 *  mutated copy through exactly the same assertions. */
type ServiceModule = typeof import('../src/services/archive-language.service')
const realService = { localizeArchive, fillArchiveTexts, classifyArchiveGenders, GENDER_UNASKED, searchShownMemories, placeNameGlossary } satisfies Pick<
  ServiceModule,
  'localizeArchive' | 'fillArchiveTexts' | 'classifyArchiveGenders' | 'GENDER_UNASKED' | 'searchShownMemories' | 'placeNameGlossary'
>

/** es relationships, Mara known female, everything but her own fields cached. */
async function personScenario(service: Pick<ServiceModule, 'localizeArchive'>) {
  const genderedRole = cacheInput(es(), 'Innkeeper', 'female')
  const genderedDisposition = cacheInput(es(), 'Wary', 'female')
  const { prime, calls } = itemPrime(
    new Map([[cacheInput(es(), 'The inn door'), 'ES The inn door']]),
    new Map([[genderedRole, 'ES La tabernera'], [genderedDisposition, 'ES Recelosa']]),
  )
  const genders = genderMap({ c1: 'female' })
  const filled: ArchiveFillItem[][] = []
  const out = await service.localizeArchive('000000000000000000000001', clone(FIXTURES.relationships), ARCHIVE_PATHS.relationships, {
    language: async () => es(),
    prime,
    genders: genders.genders,
    fill: (_id, _entry, items) => { filled.push(items) },
  }, ARCHIVE_PERSON_FIELDS.relationships)
  return { out, filled, primeCalls: calls.length, genderCalls: genders.count(), primed: calls[0] ?? [] }
}

/** (h)'s assertions, so a bite runs them against a mutant. */
async function assertPersonScenario(service: Pick<ServiceModule, 'localizeArchive'>): Promise<void> {
  // Both gendered renderings cached: they win, and `name`/`id` never move.
  const { out, filled, primeCalls, genderCalls, primed } = await personScenario(service)
  assert.equal(out.characters[0].role, 'ES La tabernera', 'the gendered role is shown')
  assert.equal(out.characters[0].disposition, 'ES Recelosa', 'the gendered disposition is shown')
  assert.equal(out.characters[0].moments[0].label, 'ES The inn door', 'a path text is still shown')
  assert.equal(out.characters[0].name, 'Mara Vell', 'the name is byte-identical')
  assert.equal(out.characters[0].id, 'c1', 'the id is byte-identical')
  assert.deepEqual(filled, [], 'a full hit must not fill')
  assert.equal(primeCalls, 1, 'one prime call')
  assert.equal(genderCalls, 1, 'one genders call')
  assert.ok(primed.some((item) => item.text === 'Innkeeper' && item.gender === 'female'), 'the person field is primed in her gender')
  assert.ok(primed.some((item) => item.text === 'Innkeeper' && item.gender === undefined), 'and plain, as the fallback')

  // Only the plain renderings cached: they are shown.
  const plainOnly = await service.localizeArchive('000000000000000000000001', clone(FIXTURES.relationships), ARCHIVE_PATHS.relationships, {
    language: async () => es(),
    prime: itemPrime(new Map([
      [cacheInput(es(), 'Innkeeper'), 'ES Innkeeper'],
      [cacheInput(es(), 'Wary'), 'ES Wary'],
      [cacheInput(es(), 'The inn door'), 'ES The inn door'],
    ])).prime,
    genders: genderMap({ c1: 'female' }).genders,
    fill: () => {},
  }, ARCHIVE_PERSON_FIELDS.relationships)
  assert.equal(plainOnly.characters[0].role, 'ES Innkeeper', 'the plain rendering shows when only that is cached')
  assert.equal(plainOnly.characters[0].disposition, 'ES Wary', 'the plain rendering shows when only that is cached')

  // Neither cached: the source stays, and the gendered misses go to the fill.
  const missed: ArchiveFillItem[][] = []
  const untouched = await service.localizeArchive('000000000000000000000001', clone(FIXTURES.relationships), ARCHIVE_PATHS.relationships, {
    language: async () => es(),
    prime: itemPrime(new Map()).prime,
    genders: genderMap({ c1: 'female' }).genders,
    fill: (_id, _entry, items) => { missed.push(items) },
  }, ARCHIVE_PERSON_FIELDS.relationships)
  assert.equal(untouched.characters[0].role, 'Innkeeper', 'the source stays when neither is cached')
  assert.equal(untouched.characters[0].disposition, 'Wary', 'the source stays when neither is cached')
  assert.deepEqual(missed, [[
    'The inn door',
    { text: 'Innkeeper', gender: 'female' },
    { text: 'Wary', gender: 'female' },
  ]], 'the fill receives the gendered misses, and the path text plain')
}

check('(h) es relationships with Mara known female show her fields in her gender', async () => {
  await assertPersonScenario(realService)
})

// ── (i) an unknown gender: the fill asks once, then translates in it ───────
check('(i) a person with no known gender goes to the fill by id, and the fill translates in the asked gender', async () => {
  const filled: ArchiveFillItem[][] = []
  const out = await localizeArchive('000000000000000000000001', clone(FIXTURES.characterMemories), ARCHIVE_PATHS.characterMemories, {
    language: async () => es(),
    prime: itemPrime(new Map()).prime,
    genders: genderMap({}).genders,
    fill: (_id, _entry, items) => { filled.push(items) },
  }, ARCHIVE_PERSON_FIELDS.characterMemories)
  assert.equal(out.character.role, 'Innkeeper', 'an unknown gender leaves the field untouched')
  assert.deepEqual(filled, [['She remembered the lamp.', { text: 'Innkeeper', personId: 'c1' }]], 'the fill gets the person by id')

  const asked: string[][] = []
  const translated: Array<{ items: AuthoredItem[] }> = []
  const classify = async (_id: string, ids: string[]) => {
    asked.push(ids)
    return new Map<string, AuthoredGender | undefined>(ids.map((id) => [id, 'female' as AuthoredGender]))
  }
  fillArchiveTexts('000000000000000000000001', es(), filled[0], {
    people: async () => ['Mara Vell'],
    classify,
    translate: async (params) => {
      translated.push({ items: [...params.items] })
      return new Map()
    },
  })
  await settleAuthoredBackground()
  assert.deepEqual(asked, [['c1']], 'one classify call, for the person by id')
  assert.deepEqual(translated.length, 1, 'one translate call')
  assert.deepEqual(translated[0].items, [
    { text: 'She remembered the lamp.' },
    { text: 'Innkeeper', gender: 'female' },
  ], 'the person field is translated in the asked gender, with no personId left')
})

// ── (j) the gender question ───────────────────────────────────────────────
const CARD = {
  voice_traits: { gender_presentation: 'unclear' },
  appearance: 'A tall woman in a keeper\'s coat.',
  persona: 'She keeps the lighthouse.',
  immutable_facts: ['She lost her brother to the reef.'],
  mutable_state: ['The lamp is lit.'],
  disposition_to_player: 'Wary of strangers.',
  relationship_facts: [{ evidence: 'She said she would not sail again.' }],
}

/** One run's fakes: a card list, named memories, an answer, and what was stored. */
function classifyFakes(options: {
  cards: Array<Record<string, unknown>>
  memories?: Array<Record<string, unknown>>
  call?: (request: { messages: Array<{ role: string; content: string }> }) => Promise<string>
}) {
  const asked: Array<{ model: string; body: Array<{ key: string; name: string; evidence: string }>; purpose: string }> = []
  const stored: Array<{ id: string; gender: string; seq: number }> = []
  const call = async (request: { model: string; purpose: string; messages: Array<{ role: string; content: string }> }) => {
    const body = JSON.parse(request.messages[1].content.replace(/^DATA\n/, '')) as Array<{ key: string; name: string; evidence: string }>
    asked.push({ model: request.model, body, purpose: request.purpose })
    return (options.call ?? (async () => '{"people": []}'))(request)
  }
  const store = async (id: string, gender: string, seq: number) => { stored.push({ id, gender, seq }) }
  return {
    deps: {
      cards: async () => options.cards,
      memories: async () => options.memories ?? [],
      call,
      store,
    },
    asked,
    stored,
  }
}

/** The card fixture one gender question reads, by id. */
function card(id: string, extra: Record<string, unknown> = {}) {
  return { _id: id, canonical_name: `Card ${id}`, last_seen_sequence: 10, ...CARD, ...extra }
}

/** The assertions one gender question must satisfy, against any implementation. */
async function classifyScenario(service: Pick<ServiceModule, 'classifyArchiveGenders'>) {
  const fakes = classifyFakes({
    cards: [
      card('111111111111111111111111', { voice_traits: { gender_presentation: 'feminine' } }),
      card('222222222222222222222222', { display_gender: 'unknown', display_gender_seq: 8 }),
      card('333333333333333333333333', { appearance: undefined, persona: undefined, immutable_facts: [], mutable_state: [], disposition_to_player: '', relationship_facts: [] }),
      card('444444444444444444444444'),
      card('555555555555555555555555'),
    ],
    memories: [{ text: 'She walked the stair alone.', subjects: ['Card 444444444444444444444444'], importance: 5 }],
    call: async () => JSON.stringify({
      people: [
        { key: 'p1', gender: 'female' },
        { key: 'p2', gender: 'purple' },
        { key: 'p9', gender: 'female' },
      ],
    }),
  })
  const ids = ['111111111111111111111111', '222222222222222222222222', '333333333333333333333333', '444444444444444444444444', '555555555555555555555555']
  const result = await service.classifyArchiveGenders('000000000000000000000001', ids, fakes.deps)

  assert.equal(fakes.asked.length, 1, 'exactly one question for every remaining card')
  assert.equal(fakes.asked[0].purpose, 'archive_gender', 'labelled for accounting')
  assert.equal(fakes.asked[0].model !== undefined, true, 'a model is chosen in code')
  const sent = fakes.asked[0].body
  assert.equal(sent.some((person) => person.key === 'p1' && person.evidence.includes('lighthouse')), true, 'the unanswered card is sent')
  assert.equal(sent.every((person) => person.key.startsWith('p') && /^p\d+$/.test(person.key)), true, 'keys are code-minted p1..pN')
  // The feminine card, the young unknown card and the evidence-free card are not sent.
  assert.deepEqual(sent.map((person) => person.key), ['p1', 'p2'], 'only the two cards with evidence and no answer are sent')
  assert.equal(result.get('111111111111111111111111'), 'female', 'a known card answers straight from the card')
  assert.equal(result.get('222222222222222222222222'), undefined, 'a recently asked unknown card is not asked again')
  assert.equal(result.get('333333333333333333333333'), undefined, 'a card with no evidence stays undefined')
  assert.equal(result.get('444444444444444444444444'), 'female', 'the answered card joins the result')
  assert.equal(result.get('555555555555555555555555'), undefined, 'a bad enum is dropped, and that card stays undefined')
  assert.deepEqual(fakes.stored, [{ id: '444444444444444444444444', gender: 'female', seq: 10 }], 'only the open answer is stored, and a foreign key stored nothing')
}

check('(j) the gender question sends the unanswered cards once and drops foreign keys and bad enums', async () => {
  await classifyScenario(realService)
})

check('(j2) the gender question stores unknown too, and a throwing call returns what is known', async () => {
  // 'unknown' is an answer: it is stored, and the card maps to undefined.
  {
    const fakes = classifyFakes({
      cards: [card('444444444444444444444444')],
      call: async () => '{"people": [{"key": "p1", "gender": "unknown"}]}',
    })
    const result = await realService.classifyArchiveGenders('000000000000000000000001', ['444444444444444444444444'], fakes.deps)
    assert.equal(result.get('444444444444444444444444'), undefined, 'unknown maps to undefined')
    assert.deepEqual(fakes.stored, [{ id: '444444444444444444444444', gender: 'unknown', seq: 10 }], 'unknown is stored so it is not re-asked at once')
  }
  // A throwing call keeps what was already known and stores nothing new.
  {
    const fakes = classifyFakes({
      cards: [
        card('111111111111111111111111', { voice_traits: { gender_presentation: 'masculine' } }),
        card('444444444444444444444444'),
      ],
      call: async () => { throw new Error('model down') },
    })
    const result = await realService.classifyArchiveGenders('000000000000000000000001', ['111111111111111111111111', '444444444444444444444444'], fakes.deps)
    assert.equal(result.get('111111111111111111111111'), 'male', 'the known card survives a failed call')
    assert.equal(result.get('444444444444444444444444'), undefined, 'the unanswered card stays undefined')
    assert.deepEqual(fakes.stored, [], 'a failed call stores nothing')
  }
})

check('(j3) genderFromCard reads the voice presentation first, then the stored gender', () => {
  assert.equal(genderFromCard({ voice_traits: { gender_presentation: 'feminine' } }), 'female')
  assert.equal(genderFromCard({ voice_traits: { gender_presentation: 'masculine' } }), 'male')
  assert.equal(genderFromCard({ voice_traits: { gender_presentation: 'neutral' } }), 'non_binary')
  assert.equal(genderFromCard({ voice_traits: { gender_presentation: 'unclear' }, display_gender: 'male' }), 'male')
  assert.equal(genderFromCard({ display_gender: 'unknown' }), undefined)
  assert.equal(genderFromCard({ display_gender: 'female' }), 'female')
  assert.equal(genderFromCard({ voice_traits: { gender_presentation: 'feminine' }, display_gender: 'male' }), 'female', 'the voice presentation wins')
  assert.equal(genderFromCard(null), undefined)
  assert.equal(genderFromCard({}), undefined)
})

// ── (k) an English save never asks for a gender ───────────────────────────
check('(k) an English save calls neither the genders read nor the fill', async () => {
  let genderCalls = 0
  let fillCalls = 0
  for (const key of KEYS) {
    const out = await localizeArchive('000000000000000000000001', FIXTURES[key], ARCHIVE_PATHS[key], {
      language: async () => undefined,
      prime: async () => { throw new Error('an English save must not prime') },
      genders: async () => { genderCalls++; return new Map() },
      fill: () => { fillCalls++ },
    }, personOf(key))
    assert.equal(out, FIXTURES[key], `${key}: the same object back`)
  }
  assert.equal(genderCalls, 0, 'an English save asks for no gender')
  assert.equal(fillCalls, 0, 'an English save fills nothing')
})

// ── (l) the gender read itself: no ids is no read, an error is empty ───────
// ── (m) a never-asked card is asked once even when its plain form is cached ─
async function unaskedScenario(service: Pick<ServiceModule, 'localizeArchive' | 'GENDER_UNASKED'>): Promise<void> {
  const filled: ArchiveFillItem[][] = []
  const fixture = clone(FIXTURES.relationships)
  const texts = [...EXPECTED_TEXTS.relationships, ...(PERSON_TEXTS.relationships ?? [])]
  const out = await service.localizeArchive('000000000000000000000001', fixture, ARCHIVE_PATHS.relationships, {
    language: async () => es(),
    prime: itemPrime(fullMap(es(), texts)).prime,
    genders: async (_id: string, ids: string[]) => new Map(ids.map((id) => [id, service.GENDER_UNASKED])),
    fill: (_id, _entry, items) => { filled.push(items) },
  }, ARCHIVE_PERSON_FIELDS.relationships)
  const role = fixture.characters[0].role
  assert.equal(out.characters[0].role, shownAs(role), 'the cached plain form is shown meanwhile')
  assert.equal(filled.length, 1, 'the never-asked person goes to one fill')
  assert.ok(
    filled[0].some((item) => typeof item !== 'string' && item.text === role && item.personId === fixture.characters[0].id),
    'the fill gets the person by id so the gender is asked once',
  )
}

check('(m) a never-asked card is sent to the gender question even when its plain form is cached', async () => {
  await unaskedScenario(realService)
})

check('(l) archiveGenders reads nothing for no ids, and an error is an empty map', async () => {
  const empty = await archiveGenders('000000000000000000000001', [])
  assert.equal(empty.size, 0, 'no ids is no read')
  const broken = await archiveGenders('not-an-object-id', ['x'])
  assert.equal(broken.size, 0, 'a bad id or a failed read is an empty map')
})

// ── (n)/(o) the Echoes search over what the player sees ────────────────────
type SearchMemory = {
  id: string
  text?: string
  location_name?: string | null
  subjects?: string[]
  objects?: string[]
  importance?: number
}

/** Four memories as the Archive shows them (Spanish) and stores them (English). */
const SEARCH_SHOWN: SearchMemory[] = [
  { id: 'm1', text: 'El faro está frío.', location_name: 'El faro', importance: 3 },
  { id: 'm2', text: 'Los faros brillan.', location_name: null, importance: 1 },
  { id: 'm3', text: 'Una noche tranquila en el puerto.', location_name: 'El puerto', importance: 5 },
  { id: 'm4', text: 'El barco zarpó al alba.', location_name: null, importance: 2 },
]
const SEARCH_ORIGINAL: SearchMemory[] = [
  { id: 'm1', text: 'The lighthouse stands cold.', location_name: 'The lighthouse', subjects: ['Mara Vell'], objects: [], importance: 3 },
  { id: 'm2', text: 'The lighthouses glow in the dark.', location_name: null, subjects: [], objects: [], importance: 1 },
  { id: 'm3', text: 'A quiet night at the harbor.', location_name: 'The harbor', subjects: ['Tomas'], objects: [], importance: 5 },
  { id: 'm4', text: 'The ship left at dawn.', location_name: null, subjects: [], objects: [], importance: 2 },
]
const searchIds = (rows: SearchMemory[]): string[] => rows.map((row) => row.id)

/** (o)'s assertions, so a bite runs them against a mutant. */
function assertSearchScenario(service: Pick<ServiceModule, 'searchShownMemories'>): void {
  const search = (q: string, limit?: number) => service.searchShownMemories(SEARCH_SHOWN, SEARCH_ORIGINAL, q, limit)

  assert.deepEqual(searchIds(search('faro')), ['m1', 'm2'], '"faro" matches "El faro" and "los faros" by prefix')
  assert.deepEqual(searchIds(search('lighthouse')), ['m1', 'm2'], '"lighthouse" matches through the English original')
  assert.deepEqual(searchIds(search('mara')), ['m1'], 'a name in subjects matches')
  assert.deepEqual(searchIds(search('tomas')), ['m3'], 'a name in another subjects array matches')
  assert.deepEqual(searchIds(search('el')), ['m3', 'm1', 'm4'], '"el" matches every memory containing it, by importance')
  assert.deepEqual(searchIds(search('el faro')), searchIds(search('faro')), '"el faro" drops "el" and ranks by "faro" only')
  assert.equal(searchIds(search('el faro')).includes('m3'), false, 'an "el"-only memory is not ranked')
  assert.deepEqual(searchIds(search('faro brillan')), ['m2', 'm1'], 'a two-term match ranks above a one-term one')
  assert.equal(search('faro')[0], SEARCH_SHOWN[0], 'the shown memory is returned')
  assert.equal(search('faro')[1], SEARCH_SHOWN[1], 'the shown memory is returned')
  assert.equal(search('faro').includes(SEARCH_ORIGINAL[0]), false, 'the original is never returned')
  assert.deepEqual(search('unicornio'), [], 'no match is an empty list')
  assert.deepEqual(search(''), [], 'a blank query is an empty list')
  assert.deepEqual(search('   !!! '), [], 'a punctuation-only query is an empty list')
  assert.deepEqual(searchIds(search('el', 1)), ['m3'], 'the limit keeps the highest-ranked only')
  assert.deepEqual(searchIds(search('el', 2)), ['m3', 'm1'], 'the limit keeps the top two')
}

check('(n) searchWords folds accents and lowercases, and a blank is nothing', () => {
  assert.deepEqual(searchWords('Faró, el FARO!'), ['faro', 'el', 'faro'], 'accents fold and case lowers')
  assert.deepEqual(searchWords(''), [], 'a blank string has no words')
  assert.deepEqual(searchWords('  ...  '), [], 'punctuation alone has no words')
})

check('(o) the Echoes search runs over what is shown', () => {
  assertSearchScenario(realService)
})

// ── (p) the controller searches in code for pt/es and keeps $text otherwise ─
check('(p) the controller searches what is shown for pt/es, and keeps the $text path', () => {
  const body = section(controllerSource, 'getMemories: async (', 'getCalendar: async')
  const languageLine = body.split('\n').find((line) => line.includes('archiveLanguageFor('))
  assert.ok(languageLine, 'getMemories reads the save language when searching')
  assert.ok(languageLine.includes('q ?'), 'the language read is guarded by q')
  assert.equal(body.split('archiveLanguageFor(').length - 1, 1, 'exactly one language read in the handler')
  assert.ok(body.includes('q: undefined'), 'the pt/es branch asks for every memory, not the $text matches')
  assert.ok(body.includes('searchShownMemories('), 'the pt/es branch searches what is shown')
  assert.ok(body.includes('language: async () => entry'), 'the overlay reuses the language already read')
  assert.ok(body.includes('q: query.q'), 'the English and group save still pass q to $text')
})

// ── (q) the place-name glossary the narrator gets ──────────────────────────
const PLACE_NAMES_FIXTURE = ['The Lantern Room', 'The Harbor', '  The Harbor ', '', '   ', 'The Market']

/** (q)'s assertions, so a bite runs them against a mutant. */
async function placeNameScenario(service: Pick<ServiceModule, 'placeNameGlossary'>): Promise<void> {
  // No entry: no read at all.
  let primeCalls = 0
  let fillCalls = 0
  const none = await service.placeNameGlossary('000000000000000000000001', undefined, ['The Harbor'], {
    prime: async () => { primeCalls++ },
    fill: () => { fillCalls++ },
  })
  assert.deepEqual(none, [], 'an English/unset save has no glossary')
  assert.equal(primeCalls, 0, 'an English save primes nothing')
  assert.equal(fillCalls, 0, 'an English save fills nothing')

  // es: one cached hit is a pair; a miss and a same-as-source hit are one fill.
  const { prime, calls } = mapPrime(new Map([
    [cacheInput(es(), 'The Lantern Room'), 'La Sala del Farol'],
    [cacheInput(es(), 'The Harbor'), 'The Harbor'],
  ]))
  const filled: ArchiveFillItem[][] = []
  const out = await service.placeNameGlossary('000000000000000000000001', es(), PLACE_NAMES_FIXTURE, {
    prime,
    fill: (_id, _entry, items) => { filled.push(items) },
  })
  assert.deepEqual(out, [{ name: 'The Lantern Room', shown: 'La Sala del Farol' }], 'one cached hit is one pair')
  assert.equal(calls.length, 1, 'exactly one prime')
  assert.deepEqual(calls[0], ['The Lantern Room', 'The Harbor', 'The Market'], 'blanks and duplicates are dropped, in order')
  assert.deepEqual(filled, [['The Harbor', 'The Market']], 'the miss and the same-as-source hit go to one fill')

  // The cap: never more than 30 names in one read.
  const many = Array.from({ length: 40 }, (_, index) => `Place ${index}`)
  const capped = mapPrime(new Map())
  await service.placeNameGlossary('000000000000000000000001', es(), many, { prime: capped.prime, fill: () => {} })
  assert.equal(capped.calls.length, 1, 'one prime for the cap too')
  assert.equal(capped.calls[0].length, 30, 'the glossary carries the first 30 names')
  // A caller's own cap (the play frame's tagged names) replaces the 30.
  const wider = mapPrime(new Map())
  await service.placeNameGlossary('000000000000000000000001', es(), many, { prime: wider.prime, fill: () => {} }, 35)
  assert.equal(wider.calls[0].length, Math.min(35, many.length), 'the caller\'s cap is honoured')

  // A throwing read is no glossary, never a failed turn.
  const thrown = await service.placeNameGlossary('000000000000000000000001', es(), ['The Harbor'], {
    prime: async () => { throw new Error('cache down') },
  })
  assert.deepEqual(thrown, [], 'a failed read is no glossary')
}

check('(q) placeNameGlossary reads the Places tab names, in order, capped, never throwing', async () => {
  await placeNameScenario(realService)
})

// ── (r) the glossary line ──────────────────────────────────────────────────
check('(r) placeNameRule is empty for no pairs and the exact sentence otherwise', () => {
  assert.equal(placeNameRule([]), '', 'no pairs is no line')
  assert.equal(
    placeNameRule([
      { name: 'The Lantern Room', shown: 'La Sala del Farol' },
      { name: 'The Harbor', shown: 'El Puerto' },
    ]),
    'PLACE NAMES: the player reads these places by these names. Whenever one of these places is named in the prose, use exactly this name, never another translation: "The Lantern Room" → "La Sala del Farol"; "The Harbor" → "El Puerto".',
  )
})

// ── (s) the prompt and the worker wire the glossary in ─────────────────────
const promptBuilderSource = readFileSync(`${root}/src/utils/prompt-builder.ts`, 'utf8')
const generationSource = readFileSync(`${root}/worker/processors/generation.processor.ts`, 'utf8')

/** (s)'s assertions, so a bite runs them against a mutated source. */
function glossaryWiring(promptSource: string, workerSource: string): void {
  const block = section(promptSource, 'if (input.replyLanguage) {', "markMessagePart('reply_language')")
  assert.ok(block.includes('replyLanguageRule(input.replyLanguage'), 'the language rule is the message')
  assert.ok(block.includes('placeNameRule('), 'the place glossary joins the same message')
  assert.ok(
    promptSource.includes('export function placeNameRule(pairs: ReadonlyArray<{ name: string; shown: string }>): string'),
    'placeNameRule is exported',
  )

  const places = workerSource.indexOf('const allKnownPlacesPromise')
  const glossary = workerSource.indexOf('const placeNamesPromise')
  const prompt = workerSource.indexOf('const prompt = buildPrompt({')
  assert.ok(places > 0, 'the places read is missing')
  assert.ok(glossary > places, 'the glossary must start from the places read')
  assert.ok(glossary < prompt, 'the glossary must start before the prompt is built')
  assert.ok(workerSource.includes("from '../../src/services/archive-language.service'"), 'the worker does not import the glossary')
  const awaitLine = workerSource.split('\n').find((line) => line.includes('await placeNamesPromise'))
  assert.ok(awaitLine, 'the glossary is never awaited')
  assert.ok(awaitLine.includes('turnReplyLanguage ?'), 'the glossary is awaited only on a non-English turn')
}

check('(s) the prompt joins the glossary to the language rule and the worker starts it early', () => {
  glossaryWiring(promptBuilderSource, generationSource)
})

// ── (t) the built prompt, English byte-identical, es carries the glossary ───
// The smallest valid input another audit builds is `basePromptInput` in
// scripts/reply-language-audit.ts; it is not exported, so its shape is copied.
function basePromptInput() {
  return {
    seedPrompt: 'A quiet inn at the edge of the pines.',
    isSentient: false,
    worldState: {},
    activeFlags: {},
    globalLore: '',
    retrievedLore: [],
    retrievedMemories: [],
    sceneSummary: null,
    recentEvents: [],
    userMessage: 'I sit down by the fire.',
    maxTokens: 1000,
    proseOnly: true,
  } as const
}

check('(t) an English prompt is byte-identical and an es prompt carries the glossary', () => {
  const pairs = [{ name: 'The Lantern Room', shown: 'La Sala del Farol' }]
  const english = buildPrompt(basePromptInput())
  const englishWithNames = buildPrompt({ ...basePromptInput(), placeNames: pairs })
  assert.deepEqual(englishWithNames.messages, english.messages, 'an English prompt never gains the glossary')
  assert.deepEqual(englishWithNames.parts, english.parts, 'and no part moves')

  const withPairs = buildPrompt({ ...basePromptInput(), replyLanguage: es(), placeNames: pairs })
  const systems = withPairs.messages.filter((message) => message.role === 'system')
  const last = systems[systems.length - 1].content
  assert.ok(last.includes('PLACE NAMES:'), 'the last system message carries the glossary')
  assert.ok(last.endsWith(placeNameRule(pairs)), 'the glossary is the last thing the narrator reads')

  const noPairs = buildPrompt({ ...basePromptInput(), replyLanguage: es() })
  const noPairsLast = noPairs.messages[noPairs.messages.length - 2]
  assert.equal(noPairsLast.content, replyLanguageRule(es(), 'third'), 'without pairs the message is exactly the language rule')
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
    .replaceAll("'../ai/client'", `'${root}/src/ai/client'`)
    .replaceAll("'../ai'", `'${root}/src/ai'`)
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
  const noViews = replaceOnce(processorSource, 'if (!group) void warmArchiveViews(', 'if (false) void warmArchiveViews(', 'the page warm')
  bite('the page warm', throwsLike(() => warmWiring(noViews)))
  const awaitedWarm = replaceOnce(processorSource, 'void warmArchiveTexts(', 'await warmArchiveTexts(', 'the unawaited warm')
  bite('the unawaited warm', throwsLike(() => warmWiring(awaitedWarm)))

  // (4) The gendered lookup removed: a person's field is shown plain only, so
  // the gendered rendering is never served and the miss carries no gender.
  {
    const plainOnly = replaceOnce(
      service,
      "(gender ? warm.values.get(cacheInput(entry, text, gender)) : undefined)\n            ?? warm.values.get(cacheInput(entry, text))",
      'warm.values.get(cacheInput(entry, text))',
      'the gendered lookup',
    )
    const mutant = await mutatedService(plainOnly)
    let caught = false
    try {
      await assertPersonScenario(mutant)
    } catch {
      caught = true
    }
    bite('the gendered lookup', caught)
  }

  // (5) The "already known" skip removed in classify: a card the story already
  // answered is sent again.
  {
    const reasked = replaceOnce(
      service,
      'const known = genderFromCard(card)\n      if (known) {',
      'const known = genderFromCard(card)\n      if (known && false) {',
      'the already-known skip',
    )
    const mutant = await mutatedService(reasked)
    let caught = false
    try {
      await classifyScenario(mutant)
    } catch {
      caught = true
    }
    bite('the already-known skip', caught)
  }

  // (6) The never-asked rule removed: a plain hit skips the person, so a cached
  // ungendered role is shown for good and the gender is never asked.
  {
    const skipped = replaceOnce(
      service,
      'rendered !== text && !unasked(record)) continue',
      'rendered !== text) continue',
      'the never-asked rule',
    )
    const mutant = await mutatedService(skipped)
    let caught = false
    try {
      await unaskedScenario(mutant)
    } catch {
      caught = true
    }
    bite('the never-asked rule', caught)
  }

  // (a) The short-term drop removed: "el faro" ranks every memory that has "el".
  {
    const noDrop = replaceOnce(
      service,
      `unique.some((term) => term.length >= 3)
    ? unique.filter((term) => term.length >= 3)
    : unique`,
      'unique',
      'the short-term drop',
    )
    const mutant = await mutatedService(noDrop)
    let caught = false
    try {
      assertSearchScenario(mutant)
    } catch {
      caught = true
    }
    bite('the short-term drop', caught)
  }

  // (b) The English haystack removed: "lighthouse" no longer matches anything.
  {
    const shownOnly = replaceOnce(
      service,
      'source.text, source.location_name, ...subjects, ...objects',
      '',
      'the English haystack',
    )
    const mutant = await mutatedService(shownOnly)
    let caught = false
    try {
      assertSearchScenario(mutant)
    } catch {
      caught = true
    }
    bite('the English haystack', caught)
  }

  // (q) The shown check removed: a hit answered with itself becomes a pair
  // instead of a miss, so the glossary and the fill both move.
  {
    const noShownCheck = replaceOnce(
      service,
      "typeof rendered === 'string' && rendered !== name",
      "typeof rendered === 'string'",
      'the shown check',
    )
    const mutant = await mutatedService(noShownCheck)
    let caught = false
    try {
      await placeNameScenario(mutant)
    } catch {
      caught = true
    }
    bite('the shown check', caught)
  }

  // (s) The conditional await removed: an English turn waits on the glossary.
  {
    const unconditional = replaceOnce(
      generationSource,
      'const placeNames = turnReplyLanguage ? await placeNamesPromise : []',
      'const placeNames = await placeNamesPromise',
      'the conditional await',
    )
    bite('the conditional await', throwsLike(() => glossaryWiring(promptBuilderSource, unconditional)))
  }
}

if (process.argv.includes('--bites')) await runBites()
await runChecks()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
