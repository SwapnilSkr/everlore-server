/**
 * Run every pure-function audit. Excludes LIVE=1 LLM audits and anything that
 * needs Mongo. Used by `bun run audit:all` and CI.
 */
const PURE_AUDITS = [
  'audit:reviewers',
  'audit:reviewer-adult',
  'audit:group-chat',
  'audit:group-reply-language',
  'audit:group-authored-language',
  'audit:group-witness-readers',
  'audit:notifications',
  'audit:media',
  'audit:openrouter-routing',
  'audit:intent-router',
  'audit:error-clarity',
  'audit:phone-verify-errors',
  'audit:ink-promo',
  'audit:admin-ops',
  'audit:admin-route-guard',
  'audit:admin-overview',
  'audit:telemetry',
  'audit:telemetry-admin',
  'audit:prompt-part-hash',
  'audit:review-access',
  'audit:world-review',
  'audit:genre',
  'audit:starter-choices',
  'audit:template-privacy',
  'audit:choice-grounding',
  'audit:movement',
  'audit:narrated-arrival',
  'audit:thread-closure',
  'audit:choice-repetition',
  'audit:narrator-harness',
  'audit:codex-promotion',
  'audit:identity-promotion',
  'audit:identity-scope',
  'audit:name-promotion',
  'audit:alias-hygiene',
  'audit:party-signal',
  'audit:time-skip',
  'audit:signal-ledger',
  'audit:kinship',
  'audit:kinship-anomaly',
  'audit:scene-state',
  'audit:presence-codex-gap',
  'audit:presence-evidence',
  'audit:location-evidence',
  'audit:location-decision',
  'audit:travel-intent',
  'audit:character-lifecycle',
  'audit:opening-place',
  'audit:time-evidence',
  'audit:durability',
  'audit:projection-fence',
  'audit:place-promotion',
  'audit:carding-routing',
  'audit:entity-adjudication',
  'audit:firebase-auth',
  'audit:input-guard',
  'audit:stat-mutations',
  'audit:bond-meters',
  'audit:embedding-latency',
  'audit:tail-stages',
  'audit:turn-wire-fields',
  'audit:turn-frame-ids',
  'audit:metadata-overlap',
  'audit:replay-tail',
  'audit:overlap-prefetch',
  'audit:keep-warm',
  'audit:narration-hedge',
  'audit:choice-hedge',
  'audit:beat-ledger-split',
  'audit:memory-archive-null',
  'audit:mongo-index-partial',
  'audit:prose-format',
  'audit:world-language',
  'audit:archive-language',
  'audit:hint-language',
  'audit:push-language',
  'audit:error-codes',
  'audit:whats-new-language',
  'audit:narration-person',
  // A raw path is allowed for an audit that has no package.json script yet.
  'scripts/world-warm-audit.ts',
  'scripts/player-gender-audit.ts',
  'scripts/name-match-audit.ts',
  'scripts/app-error-codes-audit.ts',
] as const

const { scripts } = await Bun.file(new URL('../package.json', import.meta.url)).json() as { scripts: Record<string, string> }

let failed = 0
for (const script of PURE_AUDITS) {
  console.log(`\n──────── ${script} ────────`)
  const entry = scripts[script] ?? (script.endsWith('.ts') ? `bun --no-env-file run ${script}` : undefined)
  if (!entry) throw new Error(`Not a pure audit entry: ${script}`)
  const command = entry.match(/^bun (?:--no-env-file )?run (scripts\/[\w-]+\.ts)$/)
  if (!command) throw new Error(`Not a pure audit entry: ${script}`)
  const proc = Bun.spawn(['bun', '--no-env-file', 'run', command[1]], {
    stdout: 'inherit',
    stderr: 'inherit',
    stdin: 'ignore',
  })
  const code = await proc.exited
  if (code !== 0) {
    failed++
    console.log(`FAILED ${script} (exit ${code})`)
  }
}

console.log(`\n${failed === 0 ? 'ALL GREEN' : 'FAILURES'}: ${PURE_AUDITS.length - failed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
