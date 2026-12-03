import { getOpenRouter } from '../config/openai'
import { env } from '../config/env'
import { recordLLMUsage, usageFromProvider, isLLMUsageActive, beginLLMTrace, settleLLMTrace, traceProvider, traceFetch, withTraceAttempts } from './usage'
import type { LLMTraceRecord, PromptPart } from '../models/llm-call.model'
import type OpenAI from 'openai'
import { log } from '../utils/logger'
import { consumeLLMStream, EmptyLLMResponseError, formatLLMResponseReason, llmResponseContent, type LLMResponsePart } from '../utils/llm-response'

const loggedNormalizations = new Set<string>()

function normalizeChatModel(model: string): string {
  return /^(?:gpt-|o\d)/i.test(model) ? `openai/${model}` : model
}

function logNormalization(original: string, normalized: string): void {
  if (original === normalized || loggedNormalizations.has(original)) return
  loggedNormalizations.add(original)
  log.info('chat.model_normalized', { from: original, to: normalized })
}

/**
 * GPT-5-era OpenAI models changed the completion contract: `max_tokens` is
 * rejected in favour of `max_completion_tokens`, and `temperature` accepts only
 * its default — any explicit value is a 400. Callers keep passing our normal
 * options; this maps them per model instead of forcing every call site to know.
 */
function isNextGenOpenAIModel(model: string): boolean {
  const family = model.replace(/^openai\//, '')
  return /^gpt-(?:[5-9]|[1-9]\d)(?:\.|-|$)/.test(family) && family !== 'gpt-5'
}

/**
 * Headroom added to a caller's token budget on reasoning models. Their
 * `max_completion_tokens` covers INTERNAL reasoning as well as the visible
 * answer, so passing our normal budget straight through truncates the JSON and
 * the whole structured pass falls back to empty — losing the turn's choices,
 * not just its stats.
 */
const REASONING_TOKEN_HEADROOM = 1200

/** Apply a model's completion-parameter dialect to an outgoing request body. */
function applyCompletionDialect(params: Record<string, any>, model: string): void {
  if (!isNextGenOpenAIModel(model)) return
  if ('max_tokens' in params) {
    params.max_completion_tokens = params.max_tokens + REASONING_TOKEN_HEADROOM
    delete params.max_tokens
  }
  // Only the default temperature is accepted; sending one at all is an error.
  delete params.temperature
}

/** Hosts that serve DeepSeek narration with hidden "thinking" on and ignore
 * `reasoning: { enabled: false }`: measured Oct 23 2026 at 1.7k-3k reasoning
 * tokens and a 29-43 s first word (GMICloud), against ~1-2 s elsewhere. */
export const NARRATION_IGNORED_PROVIDERS = ['GMICloud'] as const

const NARRATION_HOST_RULES: Record<string, { order?: readonly string[]; ignore?: readonly string[] }> = {
  // Oct 25 2026: InferenceNet/Relace gave a 0.7 s first word at ~108 tok/s; Reka is the third preference.
  'deepseek/deepseek-v4.1-flash-1017': { order: ['InferenceNet', 'Relace', 'Reka'] },
  // Oct 25 2026: AtlasCloud/SiliconFlow took 4.0/3.0 s to the first word.
  'deepseek/deepseek-v3.2': { ignore: ['AtlasCloud', 'SiliconFlow'] },
  // Oct 25 2026: DeepInfra errored or returned empty replies.
  'deepseek/deepseek-v4-flash-0731': { ignore: ['DeepInfra'] },
  // Oct 25 2026: DeepInfra took 55 s to the first word.
  'xiaomi/mimo-v2.6-flash': { ignore: ['DeepInfra'] },
  // Oct 25 2026, adult fallback: Parasail gave a 0.97 s first word at ~92 tok/s;
  // DigitalOcean also served; Google's host failed the adult turns.
  'meta-llama/llama-4-maverick': { order: ['Parasail', 'DigitalOcean'], ignore: ['Google'] },
}

/** gpt models run only on OpenAI's own host and Amazon Bedrock; Azure is
 * banned for good (owner, 2026-11-28: "I told you to ban Azure, not AWS
 * Bedrock"). Why Azure: on gpt-4o-mini it cut 6 of 9 adult memory replies to
 * OpenAI's 0 (2026-11-24), on gpt-6-luna 27 of 181 codex replies, and an
 * `order` with fallbacks still put two thirds of gpt-4o-mini calls on it over
 * the 30 days to 2026-11-28. `only` is the form that cannot land elsewhere.
 * Order: OpenAI first with Bedrock as the backup, except the luna models,
 * where Bedrock is twice as fast (gpt-6-luna codex, prod 30 days: Bedrock
 * p50 5.3 s / p90 9.2 s over 648 calls, OpenAI about 12 s). OpenRouter lists
 * gpt-4o-mini on OpenAI and Azure only (checked 2026-11-29), so it names
 * OpenAI alone: a retry or hedge never asks for a host that cannot serve it. */
export const BANNED_HOSTS = ['Azure'] as const
const GPT_DEFAULT_HOSTS = ['OpenAI', 'Amazon Bedrock'] as const
const GPT_HOSTS: Record<string, readonly string[]> = {
  'openai/gpt-4o-mini': ['OpenAI'],
  'openai/gpt-6-luna': ['Amazon Bedrock', 'OpenAI'],
  'openai/gpt-5.6-luna': ['Amazon Bedrock', 'OpenAI'],
}

/** The hosts a gpt model may use, best first. */
export function gptHostsFor(model: string): readonly string[] {
  return GPT_HOSTS[model] ?? GPT_DEFAULT_HOSTS
}

/** A hedge must not race its primary on the same host, so its copy of the
 * order starts one host later. */
function rotatedHostOrder(hosts: readonly string[], by: number): string[] {
  if (!by) return [...hosts]
  const at = by % hosts.length
  return [...hosts.slice(at), ...hosts.slice(0, at)]
}

/** OpenRouter names OpenAI's models `openai/...`; bare ids are prefixed first. */
export function isOpenAIModel(model: string): boolean {
  return model.startsWith('openai/')
}

/** Narration is short, so favor the first word; JSON passes favor throughput.
 * Keep the p90 preference soft so missing telemetry never excludes a host.
 * A gpt model instead names its hosts (see `GPT_HOSTS`). */
function providerPrefsFor(
  model: string,
  requireParameters: boolean,
  narration: boolean,
  prose: boolean,
  structuredHostShift = 0,
  hostOrder?: readonly string[],
): Record<string, unknown> {
  if (isOpenAIModel(model)) {
    // No sort or p90 hint: the order is the choice. A one-host model's hedge
    // races on the same host, which still beats one stuck answer.
    const hosts = gptHostsFor(model)
    return {
      provider: {
        order: rotatedHostOrder(hosts, prose ? 0 : structuredHostShift),
        only: [...hosts],
        ignore: [...BANNED_HOSTS],
        allow_fallbacks: hosts.length > 1,
        ...(requireParameters ? { require_parameters: true } : {}),
      },
    }
  }
  const p90 = env.OPENROUTER_PREFERRED_P90_LATENCY_SECONDS
  const rules = prose ? NARRATION_HOST_RULES[model] : undefined
  const order = rules?.order ?? hostOrder
  return {
    provider: {
      // An explicit order must take precedence over automatic sorting.
      ...(order ? { order: [...order] } : { sort: narration ? 'latency' : 'throughput' }),
      // Replays and regenerations write prose too, so they skip the host as well.
      ...(prose ? { ignore: [...new Set([...NARRATION_IGNORED_PROVIDERS, ...(rules?.ignore ?? [])])] } : {}),
      allow_fallbacks: true,
      ...(requireParameters ? { require_parameters: true } : {}),
      ...(Number.isFinite(p90) && p90 > 0
        ? { preferred_max_latency: { p90 } }
        : {}),
    },
  }
}

export interface LLMFirstTokenHedge {
  delayMs: number
  lostPurpose: string
  onHedge?: () => void
  onFirstToken?: (winner: 'primary' | 'hedge') => void
}

interface LLMRequest {
  model: string
  messages: Array<{ role: string; content: string }>
  temperature?: number
  maxTokens?: number
  responseSchema?: object
  responseFormat?: { type: string; [key: string]: unknown }
  /** Abort if the provider has not produced its first text delta in time. */
  firstTokenTimeoutMs?: number
  /** Abort a streaming request if no token arrives for this long. */
  idleTimeoutMs?: number
  /** Absolute request timeout passed to the OpenAI SDK. */
  timeoutMs?: number
  signal?: AbortSignal
  reasoningEffort?: 'low' | 'medium' | 'high'
  /** For a short answer: hidden reasoning counts against maxTokens, and can use
   * all of it and leave an empty reply. */
  noReasoning?: boolean
  /** Stable OpenRouter conversation key. It keeps a story on the provider that
   * has its prompt/KV cache warm. */
  sessionId?: string
  /** Label for per-call token accounting. Optional; omitted on unlabeled paths. */
  purpose?: string
  /** Trace-only metadata; never copied into the provider body. */
  promptSections?: Array<{ name: string; chars: number }>
  /** Trace-only per-block fingerprints; never copied into the provider body. */
  promptParts?: PromptPart[]
  /** Optional metadata observer; string-returning callers keep their contract. */
  onFinishReason?: (reason: string | null | undefined) => void
  traceRole?: 'primary' | 'hedge' | 'fallback'
  /** Starts a structured gpt host order one host later. Set only by the
   * hedge contender, so it never reaches a provider body, trace or cache key. */
  structuredHostShift?: number
  /** Hosts to try first, best first; any other host stays a fallback. A caller's
   * own backup request uses it so it does not race its primary on the same
   * busy host. Ignored for gpt models, whose hosts are fixed. */
  hostOrder?: readonly string[]
  /** Opt-in internal JSON streaming; zero keeps the non-streamed transport. */
  firstTokenHedge?: LLMFirstTokenHedge
}

export interface LLMStreamResult {
  content: string
  /** The model that actually produced the returned content. */
  model: string
  /** Primary-model 429s that were bypassed before any prose was visible. */
  fallbackAttempts: Array<{ from: string; to: string }>
  provider?: string
  /** True if any model attempt sent a hedge, including a failed 429 attempt. */
  hedged: boolean
  /** Winning request on the successful model; absent when no hedge was sent. */
  hedgeWinner?: 'primary' | 'hedge'
}

/** Result shape shared by streaming and non-streaming pre-response reroutes. */
export interface LLMFallbackResult {
  content: string
  model: string
  fallbackAttempts: Array<{ from: string; to: string }>
  finishReason?: string | null
}

/**
 * A 429 is safe to reroute only before a stream has emitted prose. Once the
 * player has seen a token, switching models would create two incompatible
 * continuations for one action. The OpenAI SDK exposes `status`; retain the
 * message check for provider wrappers that only preserve the error text.
 * A host failure (`isHostFailureError`) follows the same before-prose rule, so
 * both fallback functions apply that guard to either reason.
 */
export function isRateLimitError(error: unknown): boolean {
  if (error instanceof EmptyLLMResponseError) return false
  if (typeof error === 'object' && error !== null) {
    const status = (error as { status?: unknown }).status
    if (status === 429) return true
  }
  return /(?:^|\s)429(?:\s|$)|rate[\s-]?limit/i.test(
    error instanceof Error ? error.message : String(error),
  )
}

/**
 * The model could not answer because the only host serving it failed: a 5xx, a
 * timeout, or a dropped connection. Every adult narration model is served by
 * exactly one host on OpenRouter (Venice serves dolphin-mistral-24b-venice-
 * edition; DeepInfra serves l3.1-euryale-70b; Parasail serves llama-4-maverick,
 * skyfall-36b-v2 and unslopnemo-12b, checked 2026-11-11), so `allow_fallbacks`
 * inside the model has nowhere to go.
 * A host failure is therefore a model failure, and only the caller's next model
 * can answer it. A 4xx other than 429 means the request itself is wrong and
 * would fail the same way elsewhere; an empty reply is not a failure to reach
 * the model.
 */
export function isHostFailureError(error: unknown): boolean {
  if (error instanceof EmptyLLMResponseError) return false
  const failure = error as { name?: unknown; message?: unknown; status?: unknown } | null | undefined
  // Checked first so group chat keeps the exact test it had before this became
  // the shared predicate: a transport that names the failure wins over a status.
  if (failure?.name === 'APIConnectionTimeoutError' || failure?.name === 'APIConnectionError') return true
  const status = Number(failure?.status)
  // A 4xx is the request's fault and would fail the same way on every model;
  // 429 is saturation, which `isRateLimitError` owns.
  if (Number.isFinite(status) && status >= 400 && status < 500) return false
  if (status >= 500) return true
  // Our own first-token deadline, and transport timeouts that arrive as text.
  return /timed out|did not produce a first token/i.test(String(failure?.message ?? error))
}

/** Prose narration and structured extraction need different routing, and a cut
 * structured reply is retried on another host while prose never is. One test
 * for both so they cannot drift apart. */
function isProseRequest(req: LLMRequest): boolean {
  return !req.responseSchema && (!req.responseFormat || req.responseFormat.type === 'text')
}

function routingParamsFor(req: LLMRequest, model: string, stream: boolean): Record<string, unknown> {
  const prose = isProseRequest(req)
  return {
    ...providerPrefsFor(
      model,
      Boolean(req.responseSchema || req.responseFormat?.type === 'json_schema'),
      stream && prose,
      prose,
      req.structuredHostShift ?? 0,
      req.hostOrder,
    ),
    // Hybrid narrators must emit words immediately, including hedge/fallback attempts.
    // A structured request only reaches hosts that take every parameter, and no
    // OpenAI host takes this switch: sending it leaves nowhere to go (404).
    ...((stream && prose) || (req.noReasoning && !model.startsWith('openai/'))) && !isNextGenOpenAIModel(model) ? { reasoning: { enabled: false } } : {},
    ...(req.sessionId ? { session_id: req.sessionId.slice(0, 256) } : {}),
  }
}

/** Pure request construction shared by streaming and non-streaming chat. */
export function buildChatRequest(req: LLMRequest, stream = false): {
  client: 'openrouter'
  // OpenRouter extensions are absent from the OpenAI SDK's request type.
  params: any
} {
  const model = normalizeChatModel(req.model)
  // Keep the provider extensions and SDK dialect in one mutable request body.
  const params: any = {
    model,
    messages: req.messages,
    temperature: req.temperature ?? 0.8,
    max_tokens: req.maxTokens ?? 600,
    ...(stream ? { stream: true } : {}),
    ...routingParamsFor(req, model, stream),
  }

  if (req.responseSchema) {
    const supplied = req.responseFormat?.type === 'json_schema'
      ? req.responseFormat.json_schema as Record<string, unknown> | undefined
      : undefined
    params.response_format = {
      type: 'json_schema',
      json_schema: {
        name: supplied?.name ?? 'generation_response',
        strict: supplied?.strict ?? false,
        schema: req.responseSchema,
      },
    }
  } else if (req.responseFormat) {
    params.response_format = req.responseFormat
  }

  applyCompletionDialect(params, model)
  if (req.reasoningEffort && isNextGenOpenAIModel(model)) {
    params.reasoning = { effort: req.reasoningEffort }
  }
  return { client: 'openrouter', params }
}

function clientFor(transport: ReturnType<typeof buildChatRequest>['client']) {
  switch (transport) {
    case 'openrouter': {
      if (nonStreamingClientForAudit) return nonStreamingClientForAudit
      const client = getOpenRouter()
      // Existing audits supply only the narrow transport, without SDK helpers.
      return typeof client.withOptions === 'function' ? client.withOptions({ fetch: traceFetch }) : client
    }
    default: throw new Error(`Unsupported chat transport: ${transport}`)
  }
}

let nonStreamingClientForAudit: OpenAI | null = null
export function setLLMClientForAudit(client: OpenAI | null): void { nonStreamingClientForAudit = client }

/** A retry's body: the same request with one more host excluded. A fresh
 * object with a fresh ignore array, so neither the caller's request nor the
 * first attempt's body is edited. */
export function contentFilterRetryParams(
  params: Record<string, unknown>,
  host: string,
): Record<string, unknown> | null {
  const provider = (params.provider ?? {}) as Record<string, unknown>
  const existing = Array.isArray(provider.ignore) ? provider.ignore : []
  const ignore = [...new Set([...existing, host])]
  // A request whose allowed hosts are all excluded has nowhere to go (404),
  // so there is no retry: the first reply stands, as it did before retries.
  if (Array.isArray(provider.only) && provider.only.every((allowed) => ignore.includes(allowed))) return null
  return { ...params, provider: { ...provider, ignore } }
}

interface ChatAttemptResult {
  /** Null when the provider returned no content, as `llmResponseContent` sees it. */
  content: string | null
  emptyError: unknown
  finishReason: string | null | undefined
  provider?: string
}

/** One non-streaming provider call with its own usage, trace and provider
 * metadata. A cut or empty reply is returned, not thrown, so the caller can
 * decide whether another host should answer it. */
async function chatAttempt(
  req: LLMRequest,
  params: ReturnType<typeof buildChatRequest>['params'],
  client: ReturnType<typeof clientFor>,
  timeout: number,
  traceRole: LLMRequest['traceRole'],
): Promise<ChatAttemptResult> {
  const trace = beginLLMTrace({ model: params.model, purpose: req.purpose, streamed: false,
    messages: req.messages, params, sections: req.promptSections, parts: req.promptParts, role: traceRole })
  try {
    const response = await withTraceAttempts(trace, () => client.chat.completions.create(params, {
      timeout,
      ...(req.timeoutMs ? { maxRetries: 0 } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
    }))
    traceProvider(trace, response)
    const rawUsage = (response as { usage?: unknown }).usage
    recordLLMUsage({ purpose: req.purpose, model: req.model, streamed: false, ...usageFromProvider(rawUsage) })
    const reported = (response as { provider?: unknown }).provider
    const attempt: ChatAttemptResult = {
      content: null,
      emptyError: undefined,
      finishReason: response.choices?.[0]?.finish_reason,
      ...(typeof reported === 'string' && reported ? { provider: reported } : {}),
    }
    try {
      attempt.content = llmResponseContent(response)
    } catch (error) {
      // The reply's finish reason and host still count; only its text is absent.
      attempt.emptyError = error
    }
    if (attempt.content !== null) {
      if (trace) trace.response = attempt.content
      settleLLMTrace(trace)
    } else {
      // Same settlement an empty reply got before the retry existed.
      settleLLMTrace(trace, attempt.emptyError, req.signal?.aborted)
    }
    return attempt
  } catch (error) {
    settleLLMTrace(trace, error, req.signal?.aborted)
    throw error
  }
}

export async function callLLM(req: LLMRequest): Promise<string> {
  if (req.firstTokenHedge && req.firstTokenHedge.delayMs > 0) {
    const controller = new AbortController()
    const timeoutMs = req.timeoutMs ?? 90000
    const timer = setTimeout(() => controller.abort(new Error(`LLM request timed out after ${timeoutMs}ms`)), timeoutMs)
    try {
      const result = await narrationAttempt({
        ...req,
        timeoutMs,
        firstTokenTimeoutMs: timeoutMs,
        idleTimeoutMs: timeoutMs,
        signal: req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal,
      }, () => {}, true, req.firstTokenHedge.onHedge, req.firstTokenHedge)
      return result.content
    } finally {
      clearTimeout(timer)
    }
  }
  const startedAt = Date.now()
  const built = buildChatRequest(req)
  const { params } = built
  logNormalization(req.model, params.model)
  const client = clientFor(built.client)
  const timeout = req.timeoutMs ?? 90000

  const first = await chatAttempt(req, params, client, timeout, req.traceRole)

  // A host that runs a content filter returns HTTP 200 with a partial reply and
  // finish_reason "content_filter". For a structured pass that silently loses
  // the turn's facts, so one identical request is sent again with that host
  // excluded. Not a ban: the memory model may have only one other host. Prose is
  // left alone; its callers own their model fallbacks.
  const filtered = first.finishReason === 'content_filter' && !isProseRequest(req)
  let used = first
  let recovered = false
  if (filtered) {
    const host = first.provider
    const remaining = timeout - (Date.now() - startedAt)
    let abortError: unknown
    const retryParams = host ? contentFilterRetryParams(params, host) : null
    if (retryParams && !req.signal?.aborted && remaining > 0) {
      try {
        const retry = await chatAttempt(req, retryParams, client, remaining, 'fallback')
        // A transport may resolve after the abort; the player's cancel still wins.
        if (req.signal?.aborted) throw req.signal.reason
        if (retry.content !== null && retry.finishReason !== 'content_filter') {
          used = retry
          recovered = true
        }
      } catch (error) {
        // A cancel belongs to the player. Anything else leaves the first reply
        // as the answer, which is what this call returned before the retry.
        if (req.signal?.aborted) abortError = error
      }
    }
    log.warn('chat.content_filtered', { purpose: req.purpose, model: req.model, host, recovered })
    if (abortError !== undefined) throw abortError
  }

  req.onFinishReason?.(used.finishReason)
  if (used.content === null) throw used.emptyError
  return used.content
}

export const NARRATION_HEDGE_MS = 3500

type StreamPart = LLMResponsePart & { provider?: unknown }
export interface NarrationStreamingClient {
  create(
    params: Record<string, unknown>,
    options: { signal: AbortSignal; timeout: number; maxRetries: number },
  ): PromiseLike<AsyncIterable<StreamPart>>
}

let streamingClientForAudit: NarrationStreamingClient | null = null

/** Audit seam: null restores the real transport. No non-streaming calls use it. */
export function setNarrationStreamingClientForAudit(client: NarrationStreamingClient | null): void {
  streamingClientForAudit = client
}

async function requestLLMStream(
  req: LLMRequest,
  onDelta: (chunk: string) => void,
  controller: AbortController,
  onUsage: (usage: unknown) => void,
  onTrace: (trace: LLMTraceRecord | undefined) => void,
): Promise<{ content: string; provider?: string }> {
  const built = buildChatRequest(req, true)
  const { params } = built
  logNormalization(req.model, params.model)
  const client: NarrationStreamingClient = streamingClientForAudit ?? {
    create: (body, options) => clientFor(built.client).chat.completions.create(
      body as typeof params, options,
    ) as unknown as PromiseLike<AsyncIterable<StreamPart>>,
  }
  const trace = beginLLMTrace({ model: params.model, purpose: req.purpose, streamed: true,
    messages: req.messages, params, sections: req.promptSections, parts: req.promptParts, role: req.traceRole })
  onTrace(trace)
  const idleTimeoutMs = req.idleTimeoutMs ?? 45000
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let provider: string | undefined
  let usage: unknown
  const armIdleTimer = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      controller.abort(new Error(`LLM stream stalled for ${idleTimeoutMs}ms`))
    }, idleTimeoutMs)
  }
  if (isLLMUsageActive()) params.stream_options = { include_usage: true }

  // An abort must settle even if a transport is stuck opening a stream. The
  // chunk gate also drops buffered parts from a transport that ignores abort.
  let onAbort = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(controller.signal.reason)
    controller.signal.addEventListener('abort', onAbort, { once: true })
    if (controller.signal.aborted) onAbort()
  })
  const consume = async () => {
    if (controller.signal.aborted) throw controller.signal.reason
    const stream = await withTraceAttempts(trace, () => client.create(params, {
      signal: controller.signal,
      timeout: req.timeoutMs ?? 180000,
      // A hedge is the retry; SDK retries would send uncounted extra requests.
      maxRetries: 0,
    }))
    if (controller.signal.aborted) throw controller.signal.reason
    armIdleTimer()
    async function* observedParts() {
      for await (const part of stream) {
        if (controller.signal.aborted) break
        traceProvider(trace, part)
        if (typeof part.provider === 'string') provider = part.provider
        if (part.usage) usage = part.usage
        yield part
      }
    }
    const result = await consumeLLMStream(observedParts(), (delta) => {
      if (controller.signal.aborted) return
      if (trace) {
        trace.call.first_token_ms ??= Date.now() - trace.call.started_at.getTime()
        trace.response += delta
      }
      onDelta(delta)
      if (!controller.signal.aborted) armIdleTimer()
    })
    if (result.providerError) {
      if (trace) settleLLMTrace(trace, new Error(`Provider error: ${result.providerError}`))
      log.warn('chat.stream_provider_error', { model: req.model, reason: formatLLMResponseReason(result) })
    }
    return { content: result.content, provider }
  }
  try {
    const result = await Promise.race([aborted, consume()])
    settleLLMTrace(trace)
    return result
  } catch (error) {
    settleLLMTrace(trace, error, controller.signal.aborted)
    throw error
  } finally {
    clearTimeout(idleTimer)
    controller.signal.removeEventListener('abort', onAbort)
    onUsage(usage)
  }
}

type Contender = 'primary' | 'hedge'

function narrationAttempt(
  req: LLMRequest,
  onDelta: (chunk: string) => void,
  allowHedge: boolean,
  onHedge?: () => void,
  hedge?: LLMFirstTokenHedge,
): Promise<{ content: string; provider?: string; hedged: boolean; hedgeWinner?: Contender }> {
  return new Promise((resolve, reject) => {
    const contenders: Partial<Record<Contender, { controller: AbortController; error?: unknown; failed: boolean; usage?: unknown; trace?: LLMTraceRecord }>> = {}
    const runs: Array<Promise<unknown>> = []
    let winner: Contender | undefined
    let hedged = false
    let settled = false
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined
    const firstTokenTimeoutMs = req.firstTokenTimeoutMs ?? 30000
    const firstTokenTimer = setTimeout(() => {
      finish(new Error(`LLM stream did not produce a first token within ${firstTokenTimeoutMs}ms`))
    }, firstTokenTimeoutMs)
    const clearTimers = () => {
      clearTimeout(firstTokenTimer)
      clearTimeout(hedgeTimer)
    }
    const onAbort = () => finish(req.signal?.reason ?? new Error('LLM stream aborted'))
    const finish = (error?: unknown, result?: { content: string; provider?: string }) => {
      if (settled) return
      settled = true
      clearTimers()
      req.signal?.removeEventListener('abort', onAbort)
      for (const contender of Object.values(contenders)) contender.controller.abort(error ?? new Error('Narration race finished'))
      // Abortable runners settle promptly, including usage, before the caller
      // snapshots the turn's costs. Never wait for the loser's underlying IO.
      void Promise.allSettled(runs).then(() => {
        for (const [label, contender] of Object.entries(contenders)) {
          // Without a token winner, account the structured backup as the extra
          // call; keep narration's existing failure accounting unchanged.
          const lost = winner ? winner !== label : Boolean(hedge) && label === 'hedge'
          if (hedged && contender.trace) contender.trace.call.won = winner === label
          recordLLMUsage({
            purpose: lost ? hedge?.lostPurpose ?? 'narration_hedge_lost' : req.purpose ?? 'narration',
            model: req.model, streamed: true, ...usageFromProvider(contender.usage),
          })
        }
        if (result) resolve({ ...result, hedged, hedgeWinner: hedged ? winner : undefined })
        else reject(error)
      })
    }
    const start = (label: Contender) => {
      const state = { controller: new AbortController(), failed: false, error: undefined as unknown, usage: undefined as unknown, trace: undefined as LLMTraceRecord | undefined }
      contenders[label] = state
      const run = requestLLMStream(
        { ...req, ...(label === 'hedge' ? { sessionId: undefined } : {}), traceRole: label === 'hedge' ? 'hedge' : req.traceRole ?? 'primary', ...(label === 'hedge' ? { structuredHostShift: 1 } : {}) },
        (delta) => {
          if (settled) return
          // No await between observing the first text and claiming the race.
          if (!winner) {
            winner = label
            clearTimers()
            const loser = contenders[label === 'primary' ? 'hedge' : 'primary']
            loser?.controller.abort(new Error('Narration hedge lost'))
            hedge?.onFirstToken?.(label)
          }
          if (winner === label) onDelta(delta)
        },
        state.controller,
        (usage) => { state.usage = usage },
        (trace) => { state.trace = trace },
      )
      runs.push(run)
      void run.then((result) => finish(undefined, result), (error: unknown) => {
        state.failed = true
        state.error = error
        if (settled || (winner && winner !== label)) return
        // Structured calls have no model fallback: spend their one retry now
        // rather than dropping choices on an error before the hedge timer.
        if (hedge && !winner && !hedged) { startHedge(); return }
        if (winner || !hedged) { finish(error); return }
        const other = contenders[label === 'primary' ? 'hedge' : 'primary']
        if (!other?.failed) return
        // Either 429 permits a pre-prose model fallback, regardless of which
        // contender failed first. Once text wins, this branch is unreachable.
        finish(isRateLimitError(error) ? error : isRateLimitError(other.error) ? other.error : error)
      })
    }
    req.signal?.addEventListener('abort', onAbort, { once: true })
    if (req.signal?.aborted) { onAbort(); return }
    start('primary')
    const startHedge = () => {
      if (winner || settled || hedged) return
      clearTimeout(hedgeTimer)
      hedged = true
      onHedge?.()
      start('hedge')
    }
    if (allowHedge) {
      if (hedge) hedgeTimer = setTimeout(startHedge, hedge.delayMs)
      else hedgeTimer = setTimeout(() => {
        startHedge()
      }, NARRATION_HEDGE_MS)
    }
  })
}

/** Plain prose streaming without model fallback. */
export async function callLLMStream(
  req: LLMRequest,
  onDelta: (chunk: string) => void,
): Promise<string> {
  return (await narrationAttempt(req, onDelta, false)).content
}

/**
 * Attempt alternative narration models immediately after a pre-stream failure
 * that another model can fix: a 429, or a host failure (5xx, timeout, dropped
 * connection) that for a single-host model means the model itself is down.
 * This deliberately wraps only the streamed narration path: post-processing
 * remains on its existing, purpose-built models, and visible prose is never
 * restarted or replaced.
 */
export async function callLLMStreamWithFallback(
  req: LLMRequest,
  fallbackModels: readonly string[],
  onDelta: (chunk: string) => void,
  onFallback?: (attempt: { from: string; to: string; error: unknown }) => void,
): Promise<LLMStreamResult> {
  const models = [req.model, ...fallbackModels]
    .map((model) => model.trim())
    .filter((model, index, all) => model.length > 0 && all.indexOf(model) === index)
  const fallbackAttempts: Array<{ from: string; to: string }> = []
  let lastError: unknown
  let hedged = false

  for (let index = 0; index < models.length; index += 1) {
    const model = models[index]
    let streamed = false
    try {
      const result = await narrationAttempt(
        {
          ...req,
          model,
          traceRole: index > 0 ? 'fallback' : 'primary',
          // Keep the same sampling profile across a pre-stream reroute so the
          // scene's voice does not abruptly change just because a provider is
          // saturated.
        },
        (chunk) => {
          streamed = true
          onDelta(chunk)
        },
        true,
        () => { hedged = true },
      )
      return {
        ...result, model, fallbackAttempts, hedged,
        hedgeWinner: hedged ? result.hedgeWinner ?? 'primary' : undefined,
      }
    } catch (error) {
      lastError = error
      const nextModel = models[index + 1]
      // A cancel belongs to the player, not the model: a cancelled or
      // superseded turn must never start another model.
      if (req.signal?.aborted) throw error
      // A single-host model has nothing left to fail over to inside OpenRouter,
      // so a 5xx, a timeout or a dropped connection is the model failing and
      // reroutes exactly like a 429 — but only before any prose has streamed.
      if (!streamed && nextModel && isHostFailureError(error)) {
        const attempt = { from: model, to: nextModel }
        fallbackAttempts.push(attempt)
        onFallback?.({ ...attempt, error })
        continue
      }
      if (streamed || !isRateLimitError(error) || !nextModel) throw error
      const attempt = { from: model, to: nextModel }
      fallbackAttempts.push(attempt)
      onFallback?.({ ...attempt, error })
    }
  }

  throw lastError instanceof Error ? lastError : new Error('All narration models failed')
}

/**
 * Non-streaming counterpart for replay and other prose paths. Nothing here is
 * visible to the player yet, so it retries a 429 and a host failure (5xx,
 * timeout, dropped connection — the model's only host, for adult narrators)
 * on the next model, so callers never receive a partial answer that could be
 * replaced under them. Normal success still takes exactly one provider call.
 */
export async function callLLMWithFallback(
  req: LLMRequest,
  fallbackModels: readonly string[],
  onFallback?: (attempt: { from: string; to: string; error: unknown }) => void,
): Promise<LLMFallbackResult> {
  const models = [req.model, ...fallbackModels]
    .map((model) => model.trim())
    .filter((model, index, all) => model.length > 0 && all.indexOf(model) === index)
  const fallbackAttempts: Array<{ from: string; to: string }> = []
  let lastError: unknown

  for (let index = 0; index < models.length; index += 1) {
    const model = models[index]
    try {
      let finishReason: string | null | undefined
      const content = await callLLM({ ...req, model, traceRole: index > 0 ? 'fallback' : 'primary',
        onFinishReason: reason => { finishReason = reason; req.onFinishReason?.(reason) },
      })
      return { content, model, fallbackAttempts, finishReason }
    } catch (error) {
      lastError = error
      const nextModel = models[index + 1]
      // A cancel belongs to the player, not the model. A 429 and a host failure
      // (5xx, timeout, dropped connection) both mean this model cannot answer
      // here, and a single-host model's only failover is the next model.
      const reroutable = isRateLimitError(error) || isHostFailureError(error)
      if (req.signal?.aborted || !reroutable || !nextModel) throw error
      const attempt = { from: model, to: nextModel }
      fallbackAttempts.push(attempt)
      onFallback?.({ ...attempt, error })
    }
  }

  throw lastError instanceof Error ? lastError : new Error('All narration models failed')
}
