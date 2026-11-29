import { env } from '../config/env'

/**
 * ============================================================================
 *  AI MODEL MAP — the SINGLE SOURCE OF TRUTH for every model the backend calls.
 * ============================================================================
 *
 * Every AI call in the codebase reads its model from this object — there are no
 * hardcoded model strings anywhere else. To swap or A/B a model, change the
 * value here, or override it via the matching environment variable (no code
 * change / redeploy of logic needed).
 *
 * Chat models route through OpenRouter (see ./client.ts). Bare OpenAI chat ids
 * are prefixed there; embeddings alone use the OpenAI API directly.
 *
 *  PURPOSE              MODEL (default)              STREAMED?  PROVIDER   ENV OVERRIDE
 *  ───────────────────────────────────────────────────────────────────────────────────
 *  narrationSfw         deepseek/deepseek-v4.1-flash-1017 yes    OpenRouter NARRATION_SFW_MODEL
 *  narrationNsfw        cognitivecomputations/dolphin-mistral-24b-venice-edition yes OpenRouter NARRATION_NSFW_MODEL
 *  metadata             gpt-4o-mini                  no         OpenRouter MODEL_METADATA
 *  choices              deepseek/deepseek-v4.1-flash-1017 no     OpenRouter MODEL_CHOICES
 *  deathsDecision       openai/gpt-6-luna-decisions  —          OpenRouter MODEL_DEATHS_DECISION (decisions endpoint; backup typesafe/jev-1.14, MODEL_DEATHS_DECISION_BACKUP)
 *  heatCheck            openai/gpt-6-luna-decisions  —          OpenRouter MODEL_HEAT_CHECK (decisions endpoint; after-reply group crossing check)
 *  memoryCuration       gpt-4o-mini                  no         OpenRouter MODEL_MEMORY_CURATION
 *  sceneSummary         gpt-4o-mini                  no         OpenRouter MODEL_SCENE_SUMMARY
 *  codexExtraction      gpt-4o-mini                  no         OpenRouter MODEL_CODEX_EXTRACTION
 *  codexCompaction      gpt-4o-mini                  no         OpenRouter MODEL_CODEX_COMPACTION
 *  protagonistDerive    gpt-4o-mini                  no         OpenRouter MODEL_PROTAGONIST_DERIVE
 *  embedding            text-embedding-3-small       —          OpenAI     MODEL_EMBEDDING
 *  image                bytedance-seed/seedream-4.5  —          OpenRouter IMAGE_MODEL
 *  authoring            google/gemini-2.5-flash-lite —          OpenRouter AUTHORING_MODEL
 *  tts                  hexgrad/kokoro-82m           —          OpenRouter TTS_MODEL
 */
export const AI_MODELS = {
  /** Main story narration, SFW. Streamed token-by-token (TTFT-critical). Prose only. */
  narrationSfw: env.NARRATION_SFW_MODEL,

  /** Main story narration, NSFW / uncensored. Streamed. Prose only. */
  narrationNsfw: env.NARRATION_NSFW_MODEL,

  /** Makes the hidden English copy of a non-English turn (the witness). One
   *  retry goes to `metadata`; see `worker/lib/witness-copy.ts`. Defaults to the
   *  SFW narrator, which already writes fluent Portuguese and Spanish. */
  witnessCopy: env.MODEL_WITNESS_COPY || env.NARRATION_SFW_MODEL,

  /** Alternate prose models, used only for a primary model's pre-stream 429. */
  narrationSfwFallbacks: env.NARRATION_SFW_FALLBACK_MODELS,

  /** Mature-narration alternatives; intentionally separate from the SFW list. */
  narrationNsfwFallbacks: env.NARRATION_NSFW_FALLBACK_MODELS,

  /** Adult group messages have their own writer chain. Heat, not explicitness (owner,
   *  2026-11-29, after Play rejected 1.0.15): chosen blind over 342 hostile replies, DeepSeek
   *  named no anatomy and kept every body straight; Euryale copied its examples and played
   *  along with cold probes. New variable names, so an old Euryale override can't survive. */
  groupNsfw: process.env.GROUP_ADULT_MODEL || 'deepseek/deepseek-v4.1-flash-1017',
  groupNsfwFallbacks: (process.env.GROUP_ADULT_FALLBACK_MODELS ?? 'google/gemini-3.1-flash-lite')
    .split(',').map(model => model.trim()).filter(Boolean),

  /** Derives stat/flag mutations, scene tag, and tone from finished prose (NSFW path). */
  metadata: process.env.MODEL_METADATA || 'gpt-4o-mini',

  /** Writes the tap-to-play buttons. Fast and cheap; one retry goes to `metadata`. */
  choices: env.MODEL_CHOICES,

  /** Who died or came back this turn: a decision model (pick-one answers with
   *  probabilities, no text). Owner, 2026-11-29: replaces gpt-4o-mini for the
   *  deaths check. Tested 21/21 deaths, 0 false on 93 turns (report in
   *  .agents/reports/deaths-decision-2026-11-29/). */
  deathsDecision: process.env.MODEL_DEATHS_DECISION || 'openai/gpt-6-luna-decisions',
  /** The backup when the first answer is slow or fails: fastest, and 0 false. */
  deathsDecisionBackup: process.env.MODEL_DEATHS_DECISION_BACKUP || 'typesafe/jev-1.14',
  /** After-reply check on adult group lines: does a line name anatomy or describe the act? */
  heatCheck: process.env.MODEL_HEAT_CHECK || 'openai/gpt-6-luna-decisions',

  /** Extracts long-term memories from a completed turn. */
  memoryCuration: process.env.MODEL_MEMORY_CURATION || 'gpt-4o-mini',

  /** Compresses a block of turns into a 2-paragraph scene (chapter) summary. */
  sceneSummary: process.env.MODEL_SCENE_SUMMARY || 'gpt-4o-mini',

  /** Extracts emergent character-codex deltas (facts, state, disposition) from a turn. */
  codexExtraction: process.env.MODEL_CODEX_EXTRACTION || 'gpt-4o-mini',

  /** Distills an overgrown character fact list back down (compaction). */
  codexCompaction: process.env.MODEL_CODEX_COMPACTION || 'gpt-4o-mini',

  /** Derives a sentient world's locked protagonist (name/persona) from its seed prompt. */
  protagonistDerive: process.env.MODEL_PROTAGONIST_DERIVE || 'gpt-4o-mini',

  /** Embedding model for ALL vector stores (world lore + per-instance memories). */
  embedding: process.env.MODEL_EMBEDDING || 'text-embedding-3-small',

  /** Cheap judge for optional, gated signal passes: memory-recall re-ranking
   *  (RAG_RERANK_ENABLED) and borderline-NSFW intent (NSFW_INTENT_DEFER_ENABLED).
   *  Default gpt-4o-mini via OpenRouter. Keep NON-Claude for cost.
   *  Set CHEAP_RANK_MODEL. */
  cheapRank: env.CHEAP_RANK_MODEL,

  /** Image generation (world/character avatars + chat backgrounds). OpenRouter,
   *  modalities:["image","text"]. Default Seedream 4.5 — anime-strong, cheap,
   *  fast. Override via IMAGE_MODEL. See server/IMAGE_MODELS.md for alternates. */
  image: env.IMAGE_MODEL,

  /** One-shot creation autofill — drafts an entire world/character from a brief.
   *  Default gemini-2.5-flash-lite (cheap, fast, 1M ctx, strong JSON + creative).
   *  Override via AUTHORING_MODEL. */
  authoring: env.AUTHORING_MODEL,

  /** Text-to-speech for reading narration aloud. OpenRouter /audio/speech.
   *  Default Kokoro 82M — cheapest. Override via TTS_MODEL. See server/TTS_MODELS.md. */
  tts: env.TTS_MODEL,
} as const

export type AiModelKey = keyof typeof AI_MODELS
