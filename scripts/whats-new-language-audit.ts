/**
 * WHAT'S NEW IN THE READER'S LANGUAGE (§5 of `everlore-docs/phases/app-language.md`, #24).
 *
 * The owner writes each note in English. Publishing translates its texts once
 * per enabled language through the shared content-keyed cache, and every read
 * (the page, the bell row, the push) takes the cached rendering for the
 * reader's language; a miss is English, and English is the note untouched.
 * This audit pins, with fakes only:
 *   (a) `noteTexts`: order, blanks dropped, duplicates once;
 *   (b) `shownNote`: no language is the same object with no read; a cached
 *       answer replaces its text and a miss stays English; a failing read is
 *       the note unchanged;
 *   (c) `warmNoteLanguages`: one translate per enabled non-English language,
 *       never English, and one failing language never stops the next;
 *   (d) `localizeWhatsNewItems`: no language is the same array with no read;
 *       a row whose title still matches its note is worded from it, a row that
 *       doesn't match and every other kind are untouched, ONE notes read;
 *   (e) the wiring: publish translates before writing rows and pushes per
 *       language, the held push does too, the page and the bell list read the
 *       app's language header, and English returns the page untouched.
 *
 * --bites writes a mutant copy of the service, one rule at a time, and requires
 * each mutant to make its check fail.
 *
 *   bun --no-env-file run scripts/whats-new-language-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

process.env.REPLY_LANGUAGES = 'pt,es'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const servicePath = join(root, 'src/services/release-notes.service.ts')
const serviceSource = readFileSync(servicePath, 'utf8')

type Service = typeof import('../src/services/release-notes.service')
const service: Service = await import('../src/services/release-notes.service')
const { cacheInput } = await import('../src/services/group-chat/authored-language')
const { effectiveReplyLanguage } = await import('../src/utils/reply-language')
import type { ReleaseNoteDoc } from '../src/models/release-note.model'
import type { ReplyLanguageEntry } from '../src/utils/reply-language'

const es = effectiveReplyLanguage('es')!
const pt = effectiveReplyLanguage('pt')!
const en = { ...es, code: 'en' } as ReplyLanguageEntry

const note: ReleaseNoteDoc = {
  _id: 42, version: '1.0.42', title: 'Groups you can make', intro: 'Make your own group.',
  items: [{ heading: 'Faces', body: 'Give everyone a face.' }, { heading: 'Faces', body: '  ' }, { heading: 'Names', body: 'Make your own group.' }],
  status: 'published', created_at: new Date(0), updated_at: new Date(0),
}
const ES: Record<string, string> = { 'Groups you can make': 'Grupos que puedes crear', 'Give everyone a face.': 'Dale una cara a todos.', 'Make your own group.': 'Crea tu propio grupo.' }
/** A fake cache read that answers some texts in Spanish and misses the rest. */
function fakePrime(answers: Record<string, string>) {
  const calls: string[][] = []
  const prime = async (entry: ReplyLanguageEntry, texts: Iterable<unknown>, warm: { values: Map<string, string> }) => {
    const list = [...texts].map(String)
    calls.push(list)
    for (const text of list) warm.values.set(cacheInput(entry, text), answers[text] ?? text)
  }
  return { prime: prime as never, calls }
}

let failures = 0
const pending: Array<[string, () => void | Promise<void>]> = []
function check(name: string, fn: () => void | Promise<void>) { pending.push([name, fn]) }

function checkTexts(s: Service) {
  assert.deepEqual(s.noteTexts(note), ['Groups you can make', 'Make your own group.', 'Faces', 'Give everyone a face.', 'Names'])
}

async function checkShown(s: Service) {
  const none = fakePrime(ES)
  assert.equal(await s.shownNote(note, undefined, { prime: none.prime }), note)
  assert.equal(none.calls.length, 0, 'no language must not read the cache')
  const fake = fakePrime({ 'Groups you can make': ES['Groups you can make']!, 'Give everyone a face.': ES['Give everyone a face.']! })
  const shown = await s.shownNote(note, es, { prime: fake.prime })
  assert.equal(fake.calls.length, 1, 'one cache read per note')
  assert.equal(shown.title, 'Grupos que puedes crear')
  assert.equal(shown.items[0]!.body, 'Dale una cara a todos.')
  assert.equal(shown.intro, 'Make your own group.', 'a miss stays English')
  assert.equal(shown.items[0]!.heading, 'Faces')
  assert.equal(note.title, 'Groups you can make', 'the stored note is never changed')
  const broken = await s.shownNote(note, es, { prime: (async () => { throw new Error('down') }) as never })
  assert.equal(broken, note)
}

async function checkWarm(s: Service) {
  const seen: string[] = []
  await s.warmNoteLanguages(note, {
    languages: () => [en, pt, es],
    translate: (async (params: { entry?: ReplyLanguageEntry | null; texts: readonly string[] }) => {
      seen.push(params.entry!.code)
      assert.deepEqual(params.texts, s.noteTexts(note))
      if (params.entry!.code === 'pt') throw new Error('pt down')
      return new Map()
    }) as never,
  })
  assert.deepEqual(seen, ['pt', 'es'])
}

async function checkItems(s: Service) {
  const items = [
    { type: 'whats_new', release_build: 42, title: 'Groups you can make', body: 'Make your own group.' },
    { type: 'whats_new', release_build: 42, title: 'An older title', body: 'Old words' },
    { type: 'story_reply', title: 'Groups you can make', body: 'x' },
  ]
  let reads = 0
  const notes = async () => { reads++; return [note] }
  assert.equal(await s.localizeWhatsNewItems(items, undefined, { notes }), items)
  assert.equal(reads, 0, 'no language must not read the notes')
  const out = await s.localizeWhatsNewItems(items, es, { notes, prime: fakePrime(ES).prime })
  assert.equal(reads, 1, 'one notes read per page')
  assert.deepEqual(out[0], { ...items[0], title: 'Grupos que puedes crear', body: 'Crea tu propio grupo.' })
  assert.deepEqual(out[1], items[1], 'a row that no longer matches its note is untouched')
  assert.deepEqual(out[2], items[2], 'another kind is untouched')
}

function body(source: string, name: string): string {
  const at = source.indexOf(`function ${name}(`)
  assert.ok(at >= 0, `${name} not found`)
  const next = source.indexOf('\nexport ', at + 1)
  return source.slice(at, next < 0 ? undefined : next)
}

check('(a) noteTexts: order, no blanks, each once', () => checkTexts(service))
check('(b) shownNote: no language untouched, cached answers shown, misses English', () => checkShown(service))
check('(c) warmNoteLanguages: each enabled language, never English, one failure is local', () => checkWarm(service))
check('(d) localizeWhatsNewItems: matching rows worded, others untouched, one read', () => checkItems(service))
check('(e) wiring: publish, held push, page and bell list', () => {
  const publish = body(serviceSource, 'publishReleaseNote')
  const warmAt = publish.indexOf('await warmNoteLanguages(')
  assert.ok(warmAt >= 0 && warmAt < publish.indexOf('rowWords('), 'publish must translate before writing rows')
  assert.ok(publish.includes('notePayloads('), 'publish must push per language')
  assert.ok(body(serviceSource, 'sendHeldWhatsNew').includes('notePayloads('), 'the held push must go per language')
  assert.ok(body(serviceSource, 'notePayloads').includes('payloadsByLanguage('))
  assert.ok(!/whatsNewNotification\(note, (build|data\.build)\)/u.test(serviceSource), 'a single English payload is still sent')
  const route = readFileSync(join(root, 'src/routes/app-release.routes.ts'), 'utf8')
  assert.match(route, /publicReleaseNote\(params\.build, headers\?\.\['x-app-language'\]\)/u)
  const controller = readFileSync(join(root, 'src/controllers/notifications.controller.ts'), 'utf8')
  assert.match(controller, /return entry \? \{ \.\.\.page, items: await localizeWhatsNewItems\(page\.items, entry\) \} : page/u)
})

async function withMutant(from: string, to: string, run: (s: Service) => Promise<void> | void) {
  const mutated = serviceSource.replace(from, to)
  assert.notEqual(mutated, serviceSource, 'mutation did not apply')
  const temp = join(root, 'src/services/.release-notes-bite.ts')
  writeFileSync(temp, mutated)
  try { await run(await import(temp) as Service) } finally { rmSync(temp, { force: true }) }
}

async function bite(name: string, fn: () => Promise<void>) {
  try { await fn() } catch { console.log(`BITE ok ${name}`); return }
  failures++
  console.log(`BITE MISSED ${name}`)
}

if (process.argv.includes('--bites')) {
  await bite('shownNote ignores the cache', () =>
    withMutant("return typeof value === 'string' && value.trim() ? value : text", 'return text', checkShown))
  await bite('the title guard is removed', () =>
    withMutant('if (!found || item.title !== found.note.title) return item', 'if (!found) return item', checkItems))
} else {
  for (const [name, fn] of pending) {
    try { await fn(); console.log(`PASS ${name}`) } catch (err) { failures++; console.log(`FAIL ${name}: ${(err as Error).message}`) }
  }
}

if (failures) { console.log(`${failures} failure(s)`); process.exit(1) }
console.log("what's new language audit: ok")
