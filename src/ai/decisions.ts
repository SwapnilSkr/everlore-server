import { env } from '../config/env'
import { BANNED_HOSTS } from './client'
import { beginLLMTrace, recordLLMUsage, settleLLMTrace, traceFetch, traceProvider, usageFromProvider, withTraceAttempts } from './usage'

/**
 * Decision models: closed questions in, one pick per question with a
 * probability for every option out, and no text at all. They cannot write a
 * name, an id or a sentence, only pick among the options the code wrote.
 *
 * Called through OpenRouter's decisions endpoint (alpha, 2026-11-29). Each call
 * is traced and counted like a chat call, so cost and latency stay visible.
 */
const DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions'

export interface DecisionChoiceQuestion {
  type: 'choice'
  instructions: string
  /** Option key → what it means. Keys are minted by the caller. */
  criteria: Record<string, string>
}

export interface DecisionAnswer {
  choice: string
  probabilities: Record<string, number>
}

/** Which hosts may serve each decision model. OpenAI's own model goes to
 *  OpenAI only (Azure is banned for every gpt call, owner 2026-11-28); Jev goes
 *  to its zero-retention host. */
export function decisionRoutingFor(model: string): Record<string, unknown> {
  if (model.startsWith('openai/')) return { provider: { only: ['OpenAI'], ignore: [...BANNED_HOSTS], allow_fallbacks: false } }
  if (model.startsWith('typesafe/')) return { provider: { only: ['typesafe/zdr'], allow_fallbacks: false } }
  return {}
}

export function buildDecisionRequest(params: {
  model: string
  state: Record<string, unknown>
  questions: Record<string, DecisionChoiceQuestion>
}): Record<string, unknown> {
  return { model: params.model, ...decisionRoutingFor(params.model), state: params.state, questions: params.questions }
}

/**
 * One decision call. Throws on an HTTP error, a timeout or an answer missing
 * any question, so a hedge can send its backup; never returns half an answer.
 */
export async function callDecision(params: {
  model: string
  purpose: string
  state: Record<string, unknown>
  questions: Record<string, DecisionChoiceQuestion>
  signal?: AbortSignal
  timeoutMs?: number
  role?: 'primary' | 'hedge'
}): Promise<Record<string, DecisionAnswer>> {
  const body = buildDecisionRequest(params)
  const trace = beginLLMTrace({
    model: params.model,
    purpose: params.purpose,
    streamed: false,
    role: params.role,
    params: {},
    messages: [
      { role: 'user', content: JSON.stringify(params.state) },
      { role: 'system', content: JSON.stringify(params.questions) },
    ],
  })
  const timeout = AbortSignal.timeout(params.timeoutMs ?? 8000)
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout
  try {
    const res = await withTraceAttempts(trace, () =>
      traceFetch(DECISIONS_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }),
    )
    // `any`: the endpoint is alpha and its body is validated field by field below.
    const raw: any = await res.json().catch(() => ({}))
    if (!res.ok) throw Object.assign(new Error(`decision provider error ${res.status}`), { status: res.status })
    traceProvider(trace, raw)
    recordLLMUsage({ purpose: params.purpose, model: params.model, streamed: false, ...usageFromProvider(raw?.usage) })
    const answers: Record<string, DecisionAnswer> = {}
    for (const key of Object.keys(params.questions)) {
      const a = raw?.answers?.[key]
      const options = Object.keys(params.questions[key].criteria)
      const probabilities: Record<string, number> = {}
      for (const option of options) {
        const p = Number(a?.probabilities?.[option])
        probabilities[option] = Number.isFinite(p) ? p : 0
      }
      if (!a || !options.includes(String(a.choice))) throw new Error(`decision answer missing for ${key}`)
      answers[key] = { choice: String(a.choice), probabilities }
    }
    if (trace) trace.response = JSON.stringify(answers)
    settleLLMTrace(trace)
    return answers
  } catch (error) {
    settleLLMTrace(trace, error, params.signal?.aborted)
    throw error
  }
}
