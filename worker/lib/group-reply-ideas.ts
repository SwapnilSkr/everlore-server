import { AI_MODELS, callLLMWithFallback } from '../../src/ai'
import { runWithLLMTrace, snapshotLLMTrace } from '../../src/ai/usage'
import { mongoColl } from '../../src/config/mongo'
import { getRedisClient } from '../../src/config/redis'
import { env } from '../../src/config/env'
import { NSFW_MODE } from '../../src/utils/chat-modes'
import type { WorldEventDoc } from '../../src/models/world-event.model'
import type { WorldTemplateDoc } from '../../src/models/world-template.model'
import { GROUP_IDEA_MAX_CHARS, GROUP_IDEAS_MAX } from '../../src/services/group-chat/ideas'
import { SPEAKER_PREFIX } from '../../src/services/group-chat/lines'
import type { GroupMember } from '../../src/services/group-chat/types'
import { flushLLMTracesLater } from '../../src/services/llm-trace.service'
import { idString } from '../../src/utils/mongo-id'
import { log } from '../../src/utils/logger'
import type { ReplyLanguageEntry } from '../../src/utils/reply-language'
import { playerGenderWording } from '../../src/utils/prompt-builder'
import type { EffectivePlayerGender } from '../../src/models/player-gender'
import { classifyChoiceGrounding, computeGroundingContext } from './choice-grounding'
import { cacheIntent, intentCacheKey, judgeSexualIntent } from './intent-router'

/** A separate call after the lines are saved, so it never holds the reply. */
export const GROUP_IDEAS_TIMEOUT_MS = 8000
export const GROUP_IDEAS_MAX_TOKENS = 200
/** How long a pre-asked idea's answer is kept. Solo asks for 1800 s before a
 *  button tap; an idea is tapped within the same window, so the same TTL. */
export const GROUP_IDEA_INTENT_TTL_S = 1800
/** How many of the turn's own lines the writer is shown. */
const GROUP_IDEAS_HISTORY = 8
const GROUP_IDEA_MESSAGE_CHARS = 500

export const GROUP_IDEAS_PROMPT = `You write what the player sends next in an online group chat. Write up to three different short messages the player could send next, in the player's own voice, as themselves, the way they really text. One to ${GROUP_IDEA_MAX_CHARS} characters each. Never write a character's message, and never start a message with a name and a colon. No numbering and no quotation marks. Say something new: never repeat a message already in the chat. Return only JSON: {"ideas":["...","..."]}`

/** The player's own next words may be explicit only in a scene that already is. */
export const GROUP_IDEAS_ADULT_RULE = `Everyone here is a consenting adult and the conversation is heated, so the player's next message can be too: wanting, teasing, suggestive, never naming body parts or spelling out sex.`

export const GROUP_IDEAS_SCHEMA: object = {
  type: 'object', additionalProperties: false, required: ['ideas'],
  properties: { ideas: { type: 'array', maxItems: GROUP_IDEAS_MAX,
    items: { type: 'string', minLength: 1, maxLength: GROUP_IDEA_MAX_CHARS } } },
}

/** A non-English chat gets the same idea in both languages, the player reads `local`. */
export const GROUP_IDEAS_PAIRS_SCHEMA: object = {
  type: 'object', additionalProperties: false, required: ['ideas'],
  properties: { ideas: { type: 'array', maxItems: GROUP_IDEAS_MAX,
    items: { type: 'object', additionalProperties: false, required: ['en', 'local'],
      properties: { en: { type: 'string', minLength: 1, maxLength: GROUP_IDEA_MAX_CHARS },
        local: { type: 'string', minLength: 1, maxLength: GROUP_IDEA_MAX_CHARS } } } } },
}

/**
 * One line added to the ideas request for a non-English chat (the adult writer
 * takes no schema, so it reads the shape here). English never sees it. The
 * registry's variety is named when the entry authors one; without one the line
 * is byte-identical to what it said before the field existed. The player's own
 * `local` half carries their gender, as solo's buttons do (the same sentence
 * `choiceGenderInstruction` uses, first person kept, no gendered words when
 * unknown); the English half is the extractors' bookkeeping and is left alone.
 */
export function groupIdeasPairsInstruction(entry: ReplyLanguageEntry, gender: EffectivePlayerGender = 'unknown'): string {
  const lead = entry.variety
    ? `This chat writes in ${entry.name}. Use ${entry.variety}. Return`
    : `This chat writes in ${entry.name}: return`
  return `${lead} every idea as a pair, {"ideas":[{"en":"the idea in English","local":"the same idea in ${entry.name}"}]}, instead of plain strings.\n${playerGenderWording(gender, 'local')} The English en stays as the rules teach.`
}

/** Names and words only: the writer is given and returns no id. */
export function groupIdeaMessages(event: WorldEventDoc, members: Pick<GroupMember, 'id' | 'name'>[], player: string) {
  const names = new Map(members.map(member => [member.id, member.name]))
  const lines = (event.data.lines || []).flatMap(line => {
    const name = names.get(line.character_id)
    return name && line.text?.trim() ? [{ from: name, text: line.text.slice(0, GROUP_IDEA_MESSAGE_CHARS) }] : []
  }).slice(-GROUP_IDEAS_HISTORY)
  const previous = event.data.player_input?.trim()
  return previous ? [{ from: player, text: previous.slice(0, GROUP_IDEA_MESSAGE_CHARS) }, ...lines] : lines
}

/** Strict: anything malformed, spoken as a character, invented or repeated is dropped. */
export function groupIdeaTexts(raw: string, input: {
  members: Pick<GroupMember, 'name'>[]; player: string; playerLines: string[]; worldText?: string
}): string[] {
  let parsed: unknown
  // A writer with no schema may wrap the object in words of its own.
  const object = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)
  try { parsed = JSON.parse(object) } catch { return [] }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const list = (parsed as { ideas?: unknown }).ideas
  if (!Array.isArray(list)) return []
  // The same structural guards normal chat applies to a player's words: a kin
  // reference the cast cannot support, or one they would not say about themselves.
  const grounding = computeGroundingContext(input.members.map(member => member.name), input.playerLines.join('\n'),
    undefined, input.worldText, { isSentient: false })
  const kept: string[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    if (typeof entry !== 'string') continue
    const text = entry.replace(/\s+/gu, ' ').trim()
    const length = Array.from(text).length
    if (length < 1 || length > GROUP_IDEA_MAX_CHARS) continue
    // The line parser's rule: `Name: words` is a character speaking, not the player.
    if (SPEAKER_PREFIX.test(text)) continue
    if (classifyChoiceGrounding(text, grounding).length) continue
    const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    kept.push(text)
    if (kept.length >= GROUP_IDEAS_MAX) break
  }
  return kept
}

/**
 * Non-English ideas. The grounding guard and the repeat key read the English
 * half; the player only ever receives `local`. A pair whose `local` is the
 * English verbatim (three words or more) was not translated and goes.
 */
export function groupIdeaPairTexts(raw: string, input: {
  members: Pick<GroupMember, 'name'>[]; player: string; playerLines: string[]; worldText?: string
}): string[] {
  let parsed: unknown
  const object = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)
  try { parsed = JSON.parse(object) } catch { return [] }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const list = (parsed as { ideas?: unknown }).ideas
  if (!Array.isArray(list)) return []
  const grounding = computeGroundingContext(input.members.map(member => member.name), input.playerLines.join('\n'),
    undefined, input.worldText, { isSentient: false })
  const key = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const kept: string[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const pair = entry as { en?: unknown; local?: unknown }
    if (typeof pair.en !== 'string' || typeof pair.local !== 'string') continue
    const en = pair.en.replace(/\s+/gu, ' ').trim()
    const local = pair.local.replace(/\s+/gu, ' ').trim()
    if (!en || !local) continue
    const length = (text: string) => Array.from(text).length
    if (length(en) > GROUP_IDEA_MAX_CHARS || length(local) > GROUP_IDEA_MAX_CHARS) continue
    if (SPEAKER_PREFIX.test(en) || SPEAKER_PREFIX.test(local)) continue
    const enKey = key(en)
    if (!enKey || seen.has(enKey)) continue
    if (enKey.split(' ').length >= 3 && enKey === key(local)) continue
    if (classifyChoiceGrounding(en, grounding).length) continue
    seen.add(enKey)
    kept.push(local)
    if (kept.length >= GROUP_IDEAS_MAX) break
  }
  return kept
}

/**
 * The turn's settled language, handed over by the group turn. Kept off the event
 * and out of the database: the ideas must match the reply that was written, and
 * nothing new may be stored on the event for this.
 */
const ideaLanguage = new WeakMap<object, ReplyLanguageEntry>()

export function noteGroupIdeaLanguage(event: WorldEventDoc, language?: ReplyLanguageEntry): void {
  if (language) ideaLanguage.set(event, language)
}

/**
 * The player's one effective gender for this turn, handed over like the language
 * and the intent gate: off the event, never stored. The ideas are the player's
 * own first-person lines, so a known gender means masculine/feminine forms and
 * an unknown one means no gendered words at all.
 */
const ideaGender = new WeakMap<object, EffectivePlayerGender>()

export function noteGroupIdeaGender(event: WorldEventDoc, gender: EffectivePlayerGender): void {
  ideaGender.set(event, gender)
}

/** The pre-ask gate, handed over the same way: the player's adult toggle as the
 *  turn read it and the save's mode. Kept off the event, never stored. */
const ideaIntentGate = new WeakMap<object, { consented: boolean; mode?: string }>()

export function noteGroupIdeaIntentGate(event: WorldEventDoc, gate: { consented: boolean; mode?: string }): void {
  ideaIntentGate.set(event, gate)
}

/**
 * Solo asks each button's own `send` ahead of the tap, gated exactly like the
 * turn's router (adult-capable, player opted in, not the authored adult mode).
 * A group's ideas are the same tap, so they are pre-asked under the exact text
 * the app sends — the player's half (`local` in a pt/es chat, the English text
 * in English), which is what is stored and what `sendIdea` puts in the message.
 * Never awaited and every error swallowed: a miss is only the router's usual
 * work. A failure of one idea never stops the rest.
 */
export function precomputeGroupIdeaIntents(ideas: string[], input: {
  playerId: string; instanceId: string; isNsfwCapable: boolean; enabled: boolean; mode?: string
}, deps: {
  judge?: (text: string) => Promise<boolean | undefined>
  cache?: (key: string, sexual: boolean) => Promise<void>
} = {}): void {
  if (env.NSFW_INTENT_CACHE !== 'on') return
  if (!input.isNsfwCapable || !input.enabled || input.mode === NSFW_MODE) return
  const judge = deps.judge ?? judgeSexualIntent
  // Resolved at write time, never up front: a turn with no idea or a gate that
  // said no never needs the cache, and the audit injects its own.
  const cache = deps.cache ?? ((key: string, sexual: boolean) => cacheIntent(getRedisClient(), key, sexual, GROUP_IDEA_INTENT_TTL_S))
  for (const idea of ideas) {
    if (typeof idea !== 'string' || idea.trim().length === 0) continue
    void judge(idea)
      .then((answer) => answer === undefined ? undefined : cache(intentCacheKey(input.playerId, input.instanceId, idea), answer))
      .catch(() => {})
  }
}

/** Started after the selfies and independent of them; a failure changes nothing. */
export async function startGroupReplyIdeas(event: WorldEventDoc, input: {
  members: GroupMember[]; player: string; template: WorldTemplateDoc; adult: boolean
}): Promise<void> {
  const playerId = idString(event.player_id), instanceId = idString(event.instance_id), eventId = idString(event._id)
  try {
    const messages = groupIdeaMessages(event, input.members, input.player)
    if (!messages.length) return
    const language = ideaLanguage.get(event)
    const gender = ideaGender.get(event) ?? 'unknown'
    const model = input.adult
      ? input.template.model_preferences?.narration_nsfw || AI_MODELS.groupNsfw
      : input.template.model_preferences?.narration_sfw || AI_MODELS.narrationSfw
    let content = ''
    let failure: unknown
    // Its own background trace: the turn's trace is already flushed by now, and an
    // unprompted turn's ideas have to count toward the same daily caps.
    const traces = await runWithLLMTrace({ instance_id: instanceId, player_id: playerId, sequence: event.sequence, background: true }, async () => {
      try {
        content = (await callLLMWithFallback({
          model, purpose: 'group_reply_ideas',
          messages: [{ role: 'system', content: [GROUP_IDEAS_PROMPT, ...(input.adult ? [GROUP_IDEAS_ADULT_RULE] : []),
            ...(language ? [groupIdeasPairsInstruction(language, gender)] : [])].join('\n') },
            { role: 'user', content: JSON.stringify({ player: input.player, messages }) }],
          maxTokens: GROUP_IDEAS_MAX_TOKENS, timeoutMs: GROUP_IDEAS_TIMEOUT_MS,
          // The adult writer's hosts refuse a schema or a reasoning switch with a
          // 404, so it gets plain words and the prompt's JSON instruction alone.
          ...(input.adult ? {} : {
            noReasoning: true, responseSchema: GROUP_IDEAS_SCHEMA,
            // English keeps the exact request it sent before; only a non-English
            // chat replaces the schema with the pair shape.
            ...(language ? { responseSchema: GROUP_IDEAS_PAIRS_SCHEMA } : {}),
            responseFormat: { type: 'json_schema', json_schema: { name: 'group_reply_ideas', strict: true } },
          }),
        }, [])).content
      } catch (error) { failure = error }
      return snapshotLLMTrace()
    })
    if (event.data.origin === 'unprompted') for (const trace of traces) trace.call.group_origin = 'unprompted'
    flushLLMTracesLater(traces, event.sequence)
    if (failure !== undefined) { log.warn('group.ideas_call_failed', { instanceId, eventId, error: String(failure) }); return }
    const ideaInput = { members: input.members, player: input.player,
      playerLines: event.data.player_input ? [event.data.player_input] : [],
      worldText: [input.template.seed_prompt, input.template.global_lore].filter(Boolean).join('\n') }
    const ideas = language ? groupIdeaPairTexts(content, ideaInput) : groupIdeaTexts(content, ideaInput)
    if (!ideas.length) return
    // Fenced to the event: a rewound or deleted turn is never recreated.
    const saved = await mongoColl.events().updateOne({ _id: event._id, instance_id: event.instance_id, player_id: event.player_id },
      { $set: { 'data.reply_ideas': ideas } })
    if (!saved.matchedCount) return
    const directWith = event.data.dm_with
    await getRedisClient().publish(`user:${playerId}:events`, JSON.stringify({ type: 'group_ideas', instanceId,
      ...(directWith === undefined ? {} : { directWith }), eventId, ideas }))
    // Solo asks each button's own `send` once the buttons are published; the
    // ideas are the group's buttons. Only after they reached the player, never
    // awaited, and only where a tap's answer can actually be used.
    const gate = ideaIntentGate.get(event)
    precomputeGroupIdeaIntents(ideas, { playerId, instanceId,
      isNsfwCapable: input.template.is_nsfw_capable === true, enabled: gate?.consented === true, mode: gate?.mode })
  } catch (error) {
    log.warn('group.ideas_failed', { instanceId, eventId, error: String(error) })
  }
}
