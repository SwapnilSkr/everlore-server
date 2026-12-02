/**
 * PUSHES IN THE PHONE'S APP LANGUAGE (§5 of `everlore-docs/phases/app-language.md`,
 * gotcha 22).
 *
 * A push is sent with no request of the player's, so the server keeps each
 * phone's app language on its device row and builds the words once per
 * language, with English byte-identical for every phone that has none. This
 * audit pins, with fakes only:
 *   (a) the authored table: en, pt and es carry the same keys, no empty value,
 *       and `{name}` exactly where the English form has it;
 *   (b) English is byte-identical for every word the server used to send;
 *   (c) es and pt read their own words, an unknown code is English, and a name
 *       is replaced literally (`$1` stays `$1`);
 *   (d) one build per language among the phones, and a failing build costs only
 *       its own language;
 *   (e) `shownTitle`: no code is the same title with no read, a cached answer is
 *       shown, and a miss is the English title;
 *   (f) the wiring: the device row stores only an enabled code, a switch back to
 *       English unsets it, the header reaches registration, every push goes
 *       through a per-language build, and the bell row carries its speaker.
 *
 * --bites mutates in-memory copies of the same source, one rule at a time, and
 * requires each mutant to make its check fail.
 *
 *   bun --no-env-file run scripts/push-language-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.REPLY_LANGUAGES = 'pt,es'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

const { PUSH_WORDS, pushWords } = await import('../src/services/push/push-words')
const { notificationWords, shownTitle } = await import('../src/services/notifications.service')
const { directNotification, appUpdateNotification } = await import('../src/services/push/fcm')
const { payloadsByLanguage } = await import('../src/services/push/devices')
const { newAuthoredWarm, cacheInput } = await import('../src/services/group-chat/authored-language')

type Words = typeof PUSH_WORDS
const LANGS = ['en', 'pt', 'es'] as const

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

const sourceOf = (relative: string) => readFileSync(`${root}/${relative}`, 'utf8')

// ── (a) the authored table ─────────────────────────────────────────────────
function assertWords(words: Words): void {
  const englishKeys = Object.keys(words.en).sort()
  for (const language of LANGS) {
    assert.deepEqual(Object.keys(words[language]).sort(), englishKeys, `${language} carries the same keys as en`)
    for (const [key, value] of Object.entries(words[language])) {
      assert.ok(typeof value === 'string' && value.trim(), `${language}.${key} is not empty`)
    }
  }
  for (const key of Object.keys(words.en) as Array<keyof Words['en']>) {
    const english = words.en[key]
    const placeholders = english.split('{name}').length - 1
    assert.ok(placeholders === 0 || placeholders === 1, `en.${key} names {name} at most once`)
    for (const language of ['pt', 'es'] as const) {
      assert.equal(words[language][key].split('{name}').length - 1, placeholders,
        `${language}.${key} names {name} exactly ${placeholders} times, like en`)
    }
  }
}

check('(a) en, pt and es carry the same keys, no empty value, and {name} exactly where en has it', () => {
  assertWords(PUSH_WORDS)
})

// ── (b) English is byte-identical ──────────────────────────────────────────
function assertEnglish(): void {
  assert.deepEqual(notificationWords('film_ready', { title: 'T' }), { title: 'T', body: 'Your film is ready' })
  assert.deepEqual(notificationWords('story_reply', { title: 'T', name: 'Mara' }), { title: 'T', body: 'Mara replied' })
  assert.deepEqual(notificationWords('story_reply', { title: 'T' }), { title: 'T', body: 'Your story has moved on' })
  assert.deepEqual(notificationWords('group_direct', { name: 'Mara' }), { title: 'Mara', body: 'Mara sent you a message' })
  assert.deepEqual(notificationWords('group_selfie', { name: 'Mara' }), { title: 'Mara', body: 'Mara sent you a picture' })
  assert.equal(directNotification('G', 'Mara', 'i', 'c').notification.body, 'Mara sent you a message')
  assert.deepEqual(appUpdateNotification(undefined, 5).notification,
    { title: 'A new Everlore is here', body: 'New stories and fixes are waiting' })
  assert.equal(appUpdateNotification('Note', 5).notification.body, 'Note')
}

check('(b) every English word the server sends is exactly the string it always was', () => {
  assertEnglish()
})

// ── (c) es and pt, an unknown code, and a literal name ─────────────────────
function assertLocalized(): void {
  assert.deepEqual(notificationWords('story_reply', { title: 'T', name: 'Mara' }, 'es'), { title: 'T', body: 'Mara respondió' })
  assert.deepEqual(appUpdateNotification('Note', 5, 'es').notification,
    { title: 'Llegó un nuevo Everlore', body: 'Te esperan nuevas historias y mejoras' })
  assert.equal(pushWords('pt', 'group_selfie', 'Ana $1'), 'Ana $1 te mandou uma foto')
  assert.equal(pushWords('xx', 'film_ready'), PUSH_WORDS.en.film_ready)
  assert.equal(pushWords(undefined, 'group_direct', 'Mara'), 'Mara sent you a message')
}

check("(c) es and pt read their own words, an unknown code is English, and '$1' in a name stays literal", () => {
  assertLocalized()
})

// ── (d) one payload per language, and a failing build costs itself only ─────
type Device = { app_language?: string }
const devicesWith = (app_language: Array<string | undefined>): Device[] => app_language.map(language => ({ app_language: language }))
const payloadFor = (code: string | undefined) => ({ notification: { title: code ?? 'en', body: code ?? 'en' },
  data: { type: 'app_update' as const, build: '1' } })

async function assertPerLanguage(): Promise<void> {
  const devices = devicesWith([undefined, 'es', 'es', 'pt'])
  const calls: Array<string | undefined> = []
  const payloads = await payloadsByLanguage(devices as never, (code) => {
    calls.push(code)
    return payloadFor(code)
  })
  assert.equal(calls.length, 3, `the build runs once per language, not once per device: ${calls.join(',')}`)
  assert.deepEqual([...calls].sort(), [undefined, 'es', 'pt'].sort(), 'the English build gets no code')
  assert.deepEqual([...payloads.keys()].sort(), ['en', 'es', 'pt'], 'keys are the stored codes, English as en')

  const failing = await payloadsByLanguage(devices as never, (code) => {
    if (code === 'pt') throw new Error('fixture build failed')
    return payloadFor(code)
  })
  assert.deepEqual([...failing.keys()].sort(), ['en', 'es'], 'a build that throws leaves the other languages')
}

check('(d) the build runs once per language and a throwing build drops only its own', async () => {
  await assertPerLanguage()
})

// ── (e) shownTitle: no code is no read, a hit is shown, a miss is English ───
type Warm = ReturnType<typeof newAuthoredWarm>
const TITLE = 'A Quiet World'
/** A fake prime that answers exactly what is cached; counts its calls. */
function fakePrime(answers: Record<string, string>) {
  const calls: string[] = []
  const fake = async (entry: { code: string }, texts: Iterable<string>, warm: Warm) => {
    calls.push(entry.code)
    for (const text of texts) warm.values.set(cacheInput(entry, text), answers[entry.code] ?? text)
  }
  return { fake, calls }
}

async function assertShownTitle(): Promise<void> {
  const untouched = fakePrime({})
  assert.equal(await shownTitle(undefined, TITLE, { prime: untouched.fake }), TITLE, 'no code is the same title')
  assert.equal(untouched.calls.length, 0, 'and no cache read at all')

  const hit = fakePrime({ es: 'Un mundo tranquilo' })
  assert.equal(await shownTitle('es', TITLE, { prime: hit.fake }), 'Un mundo tranquilo', 'a cached title is shown')

  const miss = fakePrime({})
  assert.equal(await shownTitle('es', TITLE, { prime: miss.fake }), TITLE, 'a miss is the English title')
  assert.equal(miss.calls.length, 1, 'a miss is one read, never a model call')
}

check('(e) shownTitle is the same title with no code and no read, a cached answer, or the English title', async () => {
  await assertShownTitle()
})

// ── (f) the wiring ─────────────────────────────────────────────────────────
const DEVICES = 'src/services/push/devices.ts'
const AUTH = 'src/controllers/auth.controller.ts'
const NOTIFICATIONS = 'src/services/notifications.service.ts'
const GROUP = 'src/services/group-chat/notifications.ts'
const RELEASE = 'src/services/app-release.service.ts'

/** The text between an anchor and the next one, for a source check. */
function section(source: string, anchor: string, until: string): string {
  const start = source.indexOf(anchor)
  assert.ok(start >= 0, `anchor not found: ${anchor}`)
  const body = source.slice(start)
  const end = body.indexOf(until)
  assert.ok(end > 0, `end anchor not found: ${until}`)
  return body.slice(0, end)
}

const count = (source: string, needle: string) => source.split(needle).length - 1

function assertWiring(sources = { devices: sourceOf(DEVICES), auth: sourceOf(AUTH), notifications: sourceOf(NOTIFICATIONS),
  group: sourceOf(GROUP), release: sourceOf(RELEASE) }): void {
  // The device row stores only an enabled code, and a switch back to English
  // unsets it rather than leaving the last one behind.
  assert.equal(count(sources.devices, '{ app_language: entry.code }'), 1, 'the device row sets the code under entry')
  assert.ok(sources.devices.includes("...(entry ? {} : { $unset: { app_language: '' } })"),
    'a device with no code unsets the stored language')
  assert.ok(sources.devices.includes("effectiveReplyLanguage(appLanguage.trim().toLowerCase())"),
    'the header code is read through the one registry, never stored raw')

  // The app's language header reaches registration.
  assert.ok(sources.auth.includes("registerPushDevice(user.id, body, undefined, headers?.['x-app-language'])"),
    'auth.controller passes the app-language header to registration')

  // Every push is built once per language: a film, a story reply, the group
  // direct send and both app-release sends.
  assert.ok(section(sources.notifications, 'export async function recordFilmReady(', 'catch (error)').includes('payloadsByLanguage(') ||
    section(sources.notifications, 'export async function recordFilmReady(', 'catch (error)').includes('async (code) =>'),
    'the film push is built per language')
  assert.ok(section(sources.notifications, 'export async function recordFilmReady(', 'catch (error)').includes('pushWords(code, \'film_ready\')'),
    'the film push asks the table for its language')
  const story = section(sources.notifications, 'export async function recordStoryReply(', 'catch (error)')
  assert.ok(story.includes('async (code) => storyReplyNotification(await shownTitle(code, words.title)'), 'the story push is built per language')
  assert.ok(story.includes("notificationWords('story_reply', { title: header.title, name: input.thread ? input.name : undefined }, code)"),
    'the story push asks the table for its language')
  assert.ok(sources.group.includes('payloadsByLanguage(devices, async (code) => directNotification(await shownTitle(code, template.title)'),
    'the group direct send is built per language')
  assert.ok(sources.group.includes('const built = payloads.get(device.app_language ?? \'en\')'),
    'each group phone gets its own language\'s payload')
  assert.equal(count(sources.release, 'payloadsByLanguage('), 2, 'both app-release sends build per language')
  assert.equal(count(sources.release, "payloads.get(device.app_language ?? 'en')"), 2, 'and each phone gets its own')

  // The bell row names its speaker only when there is an honest one, and the
  // wire carries it.
  const reply = section(sources.notifications, 'export async function recordStoryReply(', 'catch (error)')
  assert.ok(reply.includes('...(input.thread && input.name ? { speaker: input.name } : {})'),
    'a group story row writes its speaker only under thread and name')
  assert.ok(sources.notifications.includes('...(row.speaker ? { speaker: row.speaker } : {})'), 'publicNotification sends speaker')
  assert.ok(sources.notifications.includes('...(input.name ? { speaker: input.name } : {})'),
    'a direct or selfie row writes its speaker from its name')
}

check('(f) the device row keeps an enabled code and unsets it otherwise, and every push is built per language', () => {
  assertWiring()
})

// ── in-memory mutants, for the bites ───────────────────────────────────────
function replaceOnce(source: string, from: string, to: string, label: string): string {
  const parts = source.split(from)
  assert.equal(parts.length, 2, `anchor for "${label}" not found exactly once; update this audit`)
  return parts.join(to)
}
type WordsModule = typeof import('../src/services/push/push-words')
type DevicesModule = typeof import('../src/services/push/devices')

/** Import a mutated in-memory copy of a source file, so a bite runs the real code. */
async function mutated<T>(source: string, file: string, rewrites: Array<[string, string]> = []): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'push-language-'))
  const target = join(dir, file)
  let rewritten = source
  for (const [from, to] of rewrites) rewritten = rewritten.replaceAll(from, to)
  writeFileSync(target, rewritten)
  return (await import(target)) as T
}

function bite(name: string, caught: boolean) {
  if (caught) {
    console.log(`BITE ok ${name}`)
  } else {
    failures++
    console.log(`FAIL bite: ${name}: the check survived its mutant`)
  }
}

async function runBites(): Promise<void> {
  // (1) An English word changed in PUSH_WORDS.en: (b) rejects it.
  {
    const english = replaceOnce(sourceOf('src/services/push/push-words.ts'),
      "film_ready: 'Your film is ready'", "film_ready: 'Your movie is ready'", 'the English film word')
    const mutant = await mutated<WordsModule>(english, 'push-words.ts', [['./push-words', './push-words']])
    assert.equal(mutant.pushWords(undefined, 'film_ready'), 'Your movie is ready', 'the mutant still runs')
    let caught = false
    try {
      assert.equal(mutant.pushWords(undefined, 'film_ready'), 'Your film is ready')
    } catch { caught = true }
    bite('an English word is changed', caught)
  }

  // (2) payloadsByLanguage keys every device as English: (d) rejects it.
  {
    const everyEnglish = replaceOnce(sourceOf(DEVICES),
      'const languages = [...new Set(devices.map(deviceLanguage))]', "const languages = ['en']", 'the language set')
    const mutant = await mutated<DevicesModule>(everyEnglish, 'devices.ts', [
      ["'../../config/mongo'", `'${root}/src/config/mongo'`],
      ["'../guest-policy'", `'${root}/src/services/guest-policy'`],
      ["'../../utils/mongo-id'", `'${root}/src/utils/mongo-id'`],
      ["'../../utils/http-error'", `'${root}/src/utils/http-error'`],
      ["'../../utils/logger'", `'${root}/src/utils/logger'`],
      ["'../../utils/reply-language'", `'${root}/src/utils/reply-language'`],
      ["'../../models/push-device.model'", `'${root}/src/models/push-device.model'`],
      ['./fcm', `${root}/src/services/push/fcm`],
    ])
    const devices = devicesWith([undefined, 'es', 'es', 'pt'])
    const payloads = await mutant.payloadsByLanguage(devices as never, code => payloadFor(code))
    let caught = false
    try {
      assert.deepEqual([...payloads.keys()].sort(), ['en', 'es', 'pt'], 'keys are the stored codes')
    } catch { caught = true }
    bite('every device is keyed English', caught)
  }

  // (3) The $unset removed: (f) rejects it.
  {
    const unsetRemoved = replaceOnce(sourceOf(DEVICES),
      "      ...(entry ? {} : { $unset: { app_language: '' } }),\n", '', 'the $unset')
    let caught = false
    try {
      assertWiring({ devices: unsetRemoved, auth: sourceOf(AUTH), notifications: sourceOf(NOTIFICATIONS),
        group: sourceOf(GROUP), release: sourceOf(RELEASE) })
    } catch { caught = true }
    bite('the $unset is removed', caught)
  }
}

if (process.argv.includes('--bites')) await runBites()
await runChecks()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
