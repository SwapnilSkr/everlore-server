/**
 * BOND HINTS IN THE SAVE'S LANGUAGE (§4.0 of
 * `everlore-docs/phases/app-language.md`, gotcha 20).
 *
 * A card's interaction hint is a label plus a complete draft the player can drop
 * straight into the message box, so an English hint puts English into a pt/es
 * story. This audit pins:
 *   (a) each language's authored `hintFrame` carries `{name}` exactly once and is
 *       one italic action (`*…*`);
 *   (b) the extractor instruction names the language, the two native fields, the
 *       English `source_state` and the language's authored variety;
 *   (c) the instruction is appended only when the save has a language, and the
 *       processor passes one for a solo save and none for a group;
 *   (d) the materialized draft uses the authored frame, the label uses the name,
 *       and English stays byte-identical when no frame is given;
 *   (e) the fold reads the save's language once and threads the frame through.
 *
 * --bites mutates in-memory copies of the same source, one rule at a time, and
 * requires each mutant to make its check fail.
 *
 *   bun --no-env-file run scripts/hint-language-audit.ts [--bites]
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hintLanguageInstruction } from '../worker/lib/character-codex-extractor'
import { materializeInteractionHints } from '../src/services/character-codex.service'
import { enabledReplyLanguages, type ReplyLanguageEntry } from '../src/utils/reply-language'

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

const extractorSource = readFileSync(`${root}/worker/lib/character-codex-extractor.ts`, 'utf8')
const processorSource = readFileSync(`${root}/worker/processors/character-projection.processor.ts`, 'utf8')
const serviceSource = readFileSync(`${root}/src/services/character-codex.service.ts`, 'utf8')

// ── (a) the authored frame ─────────────────────────────────────────────────
check('(a) pt and es author a hintFrame with exactly one {name}, opening and closing with *', () => {
  for (const code of ENABLED) {
    const frame = entry(code).hintFrame
    assert.ok(frame, `${code} must author a hintFrame`)
    assert.equal(frame.split('{name}').length - 1, 1, `${code}'s frame must carry {name} exactly once`)
    assert.ok(frame!.startsWith('*'), `${code}'s frame must open with *`)
    assert.ok(frame!.endsWith('*'), `${code}'s frame must close with *`)
  }
})

// ── (b) the extractor instruction ──────────────────────────────────────────
check('(b) hintLanguageInstruction names the language, its fields and the es variety', () => {
  const line = hintLanguageInstruction('Spanish')
  assert.ok(line.includes('HINT LANGUAGE'), 'the line is labelled')
  assert.ok(line.includes('label_template'), 'the label field is named')
  assert.ok(line.includes('source_state'), 'source_state is named so it stays English')
  assert.ok(line.includes(es().variety!), 'the language\'s authored variety travels with it')
  assert.ok(line.includes('Spanish'), 'the language name is given to the model')
})

// ── (c) wired only for a non-English save ──────────────────────────────────
check('(c) the instruction appends only under replyLanguageName, and the processor passes it for solo saves only', () => {
  // The one system message carries the suffix only inside the replyLanguageName
  // ternary, so an English save reads exactly as before.
  const systemLine = extractorSource.split('\n').find((line) => line.includes('hintLanguageInstruction(params.replyLanguageName)'))
  assert.ok(systemLine, 'extractCodex never appends the instruction')
  assert.ok(
    systemLine!.includes("params.replyLanguageName ? hintLanguageInstruction(params.replyLanguageName) : ''"),
    'the instruction must be guarded by params.replyLanguageName with an empty fallback',
  )
  assert.equal(
    extractorSource.split('hintLanguageInstruction(').length - 1,
    2,
    'the instruction is defined once and used once',
  )

  const solo = hintLanguageFrom(processorSource)(fakeLanguage, { reply_language: 'es' })
  assert.deepEqual(solo, { replyLanguageName: 'Spanish' }, 'a solo es save passes its language name')
  const group = hintLanguageFrom(processorSource)(fakeLanguage, { reply_language: 'es', group_state: {} })
  assert.deepEqual(group, {}, 'a group save passes no language')
  // The loaded session names a group by `kind`; it carries no `group_state`.
  const loadedGroup = hintLanguageFrom(processorSource)(fakeLanguage, { reply_language: 'es', kind: 'group' })
  assert.deepEqual(loadedGroup, {}, 'a loaded group session passes no language')
  const english = hintLanguageFrom(processorSource)(fakeLanguage, { reply_language: null })
  assert.deepEqual(english, {}, 'an English save passes no language')

  // Both extractor calls in the processor spread the helper.
  const spreads = processorSource.split('...hintLanguage(session)').length - 1
  assert.equal(spreads, 2, 'both extractor calls spread hintLanguage(session)')
})

/** A stand-in for the registry lookup the helper calls. */
function fakeLanguage(code?: string | null): { name: string; hintFrame: string } | undefined {
  return code === 'es' ? { name: 'Spanish', hintFrame: '*Me vuelvo hacia {name}.*' } : undefined
}

/**
 * The processor's `hintLanguage` closure, lifted out of the real source and run
 * with a fake registry lookup, so the guard is tested as written — not restated.
 */
function hintLanguageFrom(source: string): (language: typeof fakeLanguage, session: unknown) => Record<string, unknown> {
  const start = source.indexOf('const hintLanguage = (session:')
  assert.ok(start >= 0, 'hintLanguage not found in the processor')
  const bodyStart = source.indexOf('=> {', start) + 2
  assert.ok(bodyStart > 1, 'hintLanguage has no block body')
  let depth = 0
  let end = bodyStart
  for (; end < source.length; end++) {
    if (source[end] === '{') depth++
    else if (source[end] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  assert.ok(depth === 0, 'hintLanguage body is unbalanced')
  const body = source.slice(bodyStart, end + 1)
  const run = new Function('effectiveReplyLanguage', 'session', body) as
    (language: typeof fakeLanguage, session: unknown) => Record<string, unknown>
  return run
}

// ── (d) the materialized draft ─────────────────────────────────────────────
const DRAFT = [{ label_template: 'Pregúntale a {name} qué le pasa', question: '¿Qué te pasa?', source_state: 'irritated' }]

/** (d)'s assertions, so a bite runs them against a mutant. */
function assertDraft(service: Pick<typeof import('../src/services/character-codex.service'), 'materializeInteractionHints'>): void {
  const framed = service.materializeInteractionHints(DRAFT, 'Mara', ['irritated'], es().hintFrame)
  assert.ok(framed?.length === 1, 'the framed hint must materialize')
  assert.equal(framed![0].draft, '*Me vuelvo hacia Mara.* "¿Qué te pasa?" ', 'the draft uses the authored frame and the name')
  assert.equal(framed![0].label, 'Pregúntale a Mara qué le pasa', 'the label uses the name')
  assert.equal(framed![0].source_state, 'irritated', 'source_state stays the English status item')

  const plain = service.materializeInteractionHints(DRAFT, 'Mara', ['irritated'])
  assert.ok(plain?.length === 1, 'the unframed hint must materialize')
  assert.equal(plain![0].draft, '*I turn to Mara.* "¿Qué te pasa?" ', 'English is exactly the old string')
}

check('(d) a framed draft uses the authored frame, and no frame keeps English byte-identical', () => {
  assertDraft({ materializeInteractionHints })
})

// ── (e) the fold reads the save's language once and threads the frame ──────
check('(e) foldAndPersist reads reply_language once and passes hintFrame into the ctx', () => {
  const body = section(serviceSource, 'async function foldAndPersist(', 'if (state.created.size > 0)')
  const read = body.split('\n').find((line) => line.includes('.worldInstances().findOne('))
  assert.ok(read, 'the fold never reads the save language')
  assert.ok(read!.includes('projection: { reply_language: 1, group_state: 1 }'), 'the read asks only for the two fields')
  assert.equal(body.split('.worldInstances().findOne(').length - 1, 1, 'exactly one language read per fold')
  assert.ok(
    body.includes('lang.group_state == null ? effectiveReplyLanguage(lang.reply_language)?.hintFrame : undefined'),
    'a group save or English yields no frame',
  )
  assert.ok(body.includes("...(hintFrame ? { hintFrame } : {})"), 'the frame is passed into the ctx only when present')
  // Both call sites hand the ctx field to the materializer.
  assert.equal(serviceSource.split('ctx.hintFrame').length - 1, 2, 'both materializer call sites pass ctx.hintFrame')
})

/** The text between an anchor and the next one, for a source check. */
function section(source: string, anchor: string, until: string): string {
  const start = source.indexOf(anchor)
  assert.ok(start >= 0, `anchor not found: ${anchor}`)
  const body = source.slice(start)
  const end = body.indexOf(until)
  assert.ok(end > 0, `end anchor not found: ${until}`)
  return body.slice(0, end)
}

// ── bites ──────────────────────────────────────────────────────────────────
function replaceOnce(source: string, from: string, to: string, label: string): string {
  const parts = source.split(from)
  assert.equal(parts.length, 2, `anchor for "${label}" not found exactly once; update this audit`)
  return parts.join(to)
}

type ServiceModule = typeof import('../src/services/character-codex.service')

/** Import a mutated in-memory copy of the service, so a bite runs the real code. */
async function mutatedService(source: string): Promise<ServiceModule> {
  const dir = mkdtempSync(join(tmpdir(), 'hint-language-'))
  const file = join(dir, 'service.ts')
  const rewritten = source
    .replaceAll("'../config/mongo'", `'${root}/src/config/mongo'`)
    .replaceAll("'../models/", `'${root}/src/models/`)
    .replaceAll("'../utils/mongo-id'", `'${root}/src/utils/mongo-id'`)
    .replaceAll("'../utils/http-error'", `'${root}/src/utils/http-error'`)
    .replaceAll("'../utils/world-authority'", `'${root}/src/utils/world-authority'`)
    .replaceAll("'../utils/person-identity'", `'${root}/src/utils/person-identity'`)
    .replaceAll("'../utils/reply-language'", `'${root}/src/utils/reply-language'`)
    .replaceAll("'./media/detection'", `'${root}/src/services/media/detection'`)
    .replaceAll("'../utils/relationship-baseline'", `'${root}/src/utils/relationship-baseline'`)
  writeFileSync(file, rewritten)
  return (await import(file)) as ServiceModule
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
  // (1) The frame ignored: the draft is always the English opening.
  {
    const english = replaceOnce(
      serviceSource,
      'draft: `${hintFrame ? hintFrame.replaceAll(\'{name}\', characterName) : `*I turn to ${characterName}.*`} "${question}" `,',
      'draft: `*I turn to ${characterName}.* "${question}" `,',
      'the authored frame',
    )
    const mutant = await mutatedService(english)
    // The mutant must run and still materialize: the bite is that its draft is
    // the English opening, which (d) rejects.
    let ran: string | undefined
    try {
      ran = mutant.materializeInteractionHints(DRAFT, 'Mara', ['irritated'], es().hintFrame)?.[0]?.draft
    } catch {
      ran = undefined
    }
    let caught = false
    try {
      assertDraft(mutant)
    } catch {
      caught = true
    }
    bite('the authored frame is ignored', caught && ran === '*I turn to Mara.* "¿Qué te pasa?" ')
  }

  // (2) The group guard removed: a group save is handed a solo language.
  {
    const unguarded = replaceOnce(
      processorSource,
      "session.group_state == null && session.kind !== 'group' ? effectiveReplyLanguage(session.reply_language) : undefined",
      'effectiveReplyLanguage(session.reply_language)',
      'the group guard',
    )
    let caught = false
    try {
      const helper = hintLanguageFrom(unguarded)
      // The mutant must still run: a solo save is unaffected, so a syntax error
      // can never masquerade as a caught bite.
      assert.deepEqual(helper(fakeLanguage, { reply_language: 'es' }), { replyLanguageName: 'Spanish' }, 'the mutant still runs')
      assert.deepEqual(helper(fakeLanguage, { reply_language: 'es', group_state: {} }), {}, 'a group save passes no language')
      assert.deepEqual(helper(fakeLanguage, { reply_language: 'es', kind: 'group' }), {}, 'a loaded group session passes no language')
    } catch {
      caught = true
    }
    bite('the group guard is removed', caught)
  }
}

if (process.argv.includes('--bites')) await runBites()
await runChecks()

console.log(`\n${failures === 0 ? 'ALL GREEN' : 'FAILURES'}: ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)
