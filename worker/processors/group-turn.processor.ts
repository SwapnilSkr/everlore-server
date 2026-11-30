import { recordGroupPlayerWrite } from '../../src/services/group-chat/notifications'
import { attachDirectRowEvent, recordStoryReply } from '../../src/services/notifications.service'
import { reserveUnpromptedCall, utcDay } from '../../src/services/group-chat/notification-caps'
import { groupPlayerLine, groupLineText, groupSpeaker, validateGroupAction } from '../../src/services/group-chat/actions'
import type { Job } from 'bullmq'
import { ObjectId } from 'mongodb'
import { mongoColl } from '../../src/config/mongo'
import { getRedisClient } from '../../src/config/redis'
import { callLLMWithFallback, AI_MODELS, narrationTemperature, snapshotLLMUsage } from '../../src/ai'
import { isRateLimitError } from '../../src/ai/client'
import { setLLMTraceSequence, snapshotLLMTrace } from '../../src/ai/usage'
import { flushLLMTracesLater } from '../../src/services/llm-trace.service'
import { queryRag, querySummaries } from '../../src/providers/rag.provider'
import { screenPlayerInput } from '../../src/utils/input-guard'
import { EmptyLLMResponseError } from '../../src/utils/llm-response'
import { normalizeEntityName } from '../../src/utils/location-identity'
import { idString, parseObjectId } from '../../src/utils/mongo-id'
import { finishGenerationTurn, generationLockKey, waitForPriorGeneration } from '../../src/utils/generation-lock'
import { liveInstanceExists } from '../../src/utils/live-instance'
import { env } from '../../src/config/env'
import { NSFW_MODE } from '../../src/utils/chat-modes'
import { startIntentRouter, decideIntentRoute, resolveNsfwIntent, intentCacheKey, readCachedIntent } from '../lib/intent-router'
import { decideReplyLanguage, startReplyLanguageCheck, type ReplyLanguageCheckResult } from '../lib/reply-language-check'
import { effectiveGroupReplyLanguage, enabledGroupReplyLanguages } from '../../src/utils/reply-language'
import { groupReplyLanguageAndGenderRule } from '../../src/utils/prompt-builder'
import { startGroupSelfies } from '../lib/group-selfies'
import { startGroupReplyIdeas, noteGroupIdeaLanguage, noteGroupIdeaIntentGate, noteGroupIdeaGender } from '../lib/group-reply-ideas'
import { groupWitnessOf, startGroupWitness, startGroupPickupCopy, type GroupPickupCopy } from '../../src/services/group-chat/witness'
import { pickStatus } from '../../src/services/group-chat/ideas'
import { publicGroupData } from '../../src/services/group-chat/public'
import { stagePostProcess, dispatchPostProcessOutbox } from '../../src/services/post-process-outbox.service'
import { groupThreadFilter, groupWriterSummaries, groupMessages, groupWitnessMessages, groupWriterMemory, GROUP_MEMORY_CADENCE, GROUP_SUMMARY_CADENCE, groupLineRaisesFact, withoutAdultEvents, groupHiddenWords } from '../../src/services/group-chat/memory'
import { resolveGroupThread } from '../../src/services/group-chat/threads'
import { loadGroupMembers } from '../../src/services/group-chat/instance'
import { buildGroupDynamic, buildAddressedStatic, buildGroupStatic, buildDirectStatic, sceneExamples } from '../../src/services/group-chat/prompt'
import { rollSpeakers, advanceSilence, pickAddressed, pickSceneMembers, mentionsMember } from '../../src/services/group-chat/roll'
import { timeLines } from '../../src/services/group-chat/lines'
import { writeGroupReply, GROUP_WRITER_TIMEOUT_MS, groupWriterHostFailed } from '../../src/services/group-chat/reply'
import type { GroupLine, GroupOrigin, NamedLine } from '../../src/services/group-chat/types'
import type { WorldEventDoc } from '../../src/models/world-event.model'
import { log } from '../../src/utils/logger'
import { adultAllowed, ADULT_CONSENT_PROJECTION } from '../../src/utils/adult-consent'

/** How long a group turn's tail may wait for the same-turn router answer that
 *  was still in flight when it routed. Solo's value, so a late "yes" lands at the
 *  same pace for both lines. Runs after the group lines are already published. */
const LATE_ROUTER_INTENT_WAIT_MS = 3000

export interface GroupTurnJob {
  instanceId: string; playerId: string; userMessage: string
  kind?: 'action'
  unpromptedCallDay?: string
  unpromptedCallReserved?: boolean
  directWith?: string
  origin?: GroupOrigin; gapStart?: string; priorTurnId?: string
  /** An idea tap: the app marked the payload `from_idea: true` (§9). Absent on a
   *  typed turn, and absent on every job queued before the marker existed. */
  fromIdea?: true
}

/** §3: only a typed player line starts the writing check. An idea tap arrives
 *  as text but is not typed, so its job's `fromIdea` takes it out of the check
 *  while every other part of the turn still treats it as a player line. */
export function groupTurnIsTyped(origin: GroupOrigin, fromIdea: boolean | undefined): boolean {
  return origin === 'player' && !fromIdea
}

export async function groupTurnProcessor(job: Job<GroupTurnJob>, deps: { rng?: () => number; selfieRng?: () => number; now?: () => Date; onBackground?: (work: Promise<void>) => void } = {}) {
  const { instanceId, playerId, userMessage, origin = 'player' } = job.data
  if (!['player', 'unprompted', 'catchup'].includes(origin)) throw new Error('Invalid group turn origin')
  const rng = deps.rng ?? Math.random
  const redis = getRedisClient()
  // A late router answer is read in the background after the reply is out; when
  // it owns the request, `finally` leaves the cancel to it.
  let lateReadOwnsRouter = false
  const channel = `user:${playerId}:events`
  const lockKey = generationLockKey(playerId, instanceId)
  await redis.publish(channel, JSON.stringify({ type: 'generation_started', instanceId, jobId: String(job.id) }))
  await waitForPriorGeneration(redis, lockKey, String(job.id), job.data.priorTurnId)
  const iid = parseObjectId(instanceId)
  const pid = parseObjectId(playerId)
  const instance = await mongoColl.worldInstances().findOne({ _id: iid, player_id: pid })
  if (!instance?.group_state || !instance.group_context) throw new Error('That chat could not be found.')
  const template = await mongoColl.worldTemplates().findOne({ _id: instance.template_id })
  if (template?.kind !== 'group') throw new Error('That chat could not be found.')
  const player = await mongoColl.users().findOne({ _id: pid })
  if (!player || player.guest || player.account_status === 'banned') throw new Error('Sign in to continue.')
  // A group template is never sentient, so no persona can be chosen for one; a save
  // that carries a snapshot still has the last word over the user's own setting.
  const savedGender = instance.persona_snapshot ? instance.persona_snapshot.gender : player.preferences?.gender
  const knownGender = savedGender === 'male' || savedGender === 'female' || savedGender === 'non_binary' ? savedGender : undefined
  const guard = screenPlayerInput(userMessage)
  if (guard.blocked) throw new Error(guard.message)
  validateGroupAction(job.data.kind, true, job.data.directWith, userMessage)
  if (job.data.kind && origin !== 'player') throw new Error('Send an action as the player.')
  const directWith = await resolveGroupThread(instance, job.data.directWith)
  if (directWith && origin === 'catchup') throw new Error('Send a message to keep this chat going.')
  if (origin === 'player') await recordGroupPlayerWrite(instance, directWith, (deps.now ?? (() => new Date()))())
  let reservedCall = job.data.unpromptedCallReserved === true && job.data.unpromptedCallDay === utcDay((deps.now ?? (() => new Date()))())
  const members = await loadGroupMembers(instance)
  const latest = await mongoColl.events().findOne({ instance_id: iid }, { sort: { sequence: -1 } })
  const recent = await mongoColl.events().find({ instance_id: iid, ...groupThreadFilter(directWith) }).sort({ sequence: -1 }).limit(30).toArray()
  recent.reverse()
  const sequence = (latest?.sequence || 0) + 1
  setLLMTraceSequence(sequence)
  const messagesFromEvents = (events: typeof recent): NamedLine[] => groupMessages(events, instance.group_context!.player, members, directWith, true)
  const playerMessages = (origin === 'player' ? 1 : 0) + await mongoColl.events().countDocuments({
    instance_id: iid, ...groupThreadFilter(directWith), 'data.model_used': { $ne: 'seed' }, 'data.player_input': { $exists: true, $ne: '' },
  }, { limit: 2 })
  const historyEvents = playerMessages >= 2 ? recent.filter(event => event.data.model_used !== 'seed') : recent
  const history = messagesFromEvents(historyEvents)
  const plainHistory = messagesFromEvents(withoutAdultEvents(historyEvents))
  const previousLines: NamedLine[] = (await Promise.all(members.map(async member => {
    const events = await mongoColl.events().find({ instance_id: iid, ...groupThreadFilter(directWith), 'data.lines.character_id': member.id })
      .sort({ sequence: -1 }).limit(30).toArray()
    return events.reverse().flatMap(event => (event.data.lines || [])
      .filter(line => line.character_id === member.id).map(line => ({ name: member.name, text: line.text }))).slice(-30)
  }))).flat()
  const state = instance.group_state
  const config = instance.group_context
  const playerLine = groupPlayerLine(config.player, userMessage, job.data.kind === 'action' ? true : undefined)
  const roll = directWith ? { picked: [directWith], tags: [] as string[] } : rollSpeakers(members, state.silent_for, origin, userMessage, rng)
  const groupEvents = directWith ? (await mongoColl.events().find({ instance_id: iid, ...groupThreadFilter() })
    .sort({ sequence: -1 }).limit(8).toArray()).reverse() : undefined
  const groupContext = groupEvents && groupMessages(groupEvents, config.player, members, undefined, true).slice(-8)
  const plainGroupContext = groupEvents && groupMessages(withoutAdultEvents(groupEvents), config.player, members, undefined, true).slice(-8)
  const topic = config.topics[state.topics_used % config.topics.length]
  // §7: the earlier lines in the RAG query read the hidden English copy, so the
  // search lands on English memories; the current player line stays native (the
  // meaning search is measured cross-language, reply-language §9a).
  const query = [...groupWitnessMessages(recent, config.player, members, directWith, true).slice(-3).map(line => groupLineText(line)),
    origin === 'player' ? groupLineText(playerLine) : `${config.player} is quiet. Topic: ${topic}`].join('\n')
  const namedMembers = members.filter(member => roll.picked.includes(member.id) || (!directWith && mentionsMember(userMessage, member.name)))
  const namedEntities = await mongoColl.entities().find({ instance_id: iid,
    $or: [{ character_id: { $in: namedMembers.map(member => parseObjectId(member.id)) } },
      { name_normalized: { $in: namedMembers.map(member => normalizeEntityName(member.name)) } }, { type: 'player' }],
  }).toArray()
  const enabled = adultAllowed(player)
  // Solo reads the answer already cached for this exact line (a tapped idea, a
  // typed draft) before it starts the router, and hands it in as `precomputed`.
  // Every player line takes it, an idea tap included: a tap arrives as text and
  // is the main thing the pre-ask below caches, and `groupTurnIsTyped` is only
  // the language check's rule. An unprompted or catch-up turn has no player line.
  const precomputed = env.NSFW_INTENT_CACHE === 'on' && origin === 'player'
    ? await readCachedIntent(redis, intentCacheKey(playerId, instanceId, userMessage))
    : undefined
  // No same-turn intent request for autonomy: only recent scene scoring applies.
  const router = startIntentRouter({ capable: origin === 'player' && template.is_nsfw_capable, enabled,
    mode: instance.mode, text: origin === 'player' ? userMessage : '', precomputed })
  // Writing detection starts beside the adult router, from what pickup already
  // knows. Only the group switch enables it; a typed player turn is the only
  // turn it ever reads.
  const groupLanguageStartedAt = Date.now()
  // §7 last bullet: a small English copy of a typed player line starts at pickup
  // beside the router. It is used only if it has already settled when a check
  // needs it (`pickupEnglish()`), so nothing on the reply path waits for it.
  const pickup: GroupPickupCopy = origin === 'player'
    ? startGroupPickupCopy(userMessage, { language: effectiveGroupReplyLanguage(instance) })
    : startGroupPickupCopy('', { language: null })
  const pickupEnglish = () => pickup.settled()
  const groupLanguageCheck = startReplyLanguageCheck({
    enabledCodes: enabledGroupReplyLanguages().map(entry => entry.code),
    // §3: an idea tap is not a typed line even though it arrives as text, so it
    // never starts the check. §9's `from_idea: true` is the only marker; absent
    // is typed, as every app before the marker was.
    isTyped: groupTurnIsTyped(origin, job.data.fromIdea),
    source: instance.reply_language_source,
    checks: Number(instance.reply_language_checks) || 0,
    replyLanguage: effectiveGroupReplyLanguage(instance)?.code,
    text: userMessage,
  })
  // The chat's language for this turn. A settled answer replaces it before the
  // writers are called; one that misses lands for the next turn.
  let groupLanguage = effectiveGroupReplyLanguage(instance)
  let groupLanguageApplied = false
  let groupLanguageWrite: Promise<void> = Promise.resolve()
  const applyGroupLanguageResult = (result: ReplyLanguageCheckResult | null): Promise<void> => {
    if (groupLanguageApplied) return groupLanguageWrite
    groupLanguageApplied = true
    if (!result) return groupLanguageWrite
    const before = { reply_language: instance.reply_language, reply_language_source: instance.reply_language_source }
    const checks = Number(instance.reply_language_checks) || 0
    const next = decideReplyLanguage({ result, checks, replyLanguage: effectiveGroupReplyLanguage(instance)?.code })
    instance.reply_language_checks = checks + 1
    if (!next) {
      groupLanguageWrite = mongoColl.worldInstances().updateOne({ _id: iid }, { $inc: { reply_language_checks: 1 } })
        .then(() => undefined).catch(() => {})
      return groupLanguageWrite
    }
    instance.reply_language = next.code
    instance.reply_language_source = 'writing'
    groupLanguage = effectiveGroupReplyLanguage(instance)
    const writtenCode = next.code ?? 'en'
    groupLanguageWrite = mongoColl.worldInstances().updateOne(
      { _id: iid, reply_language_source: { $ne: 'player' } },
      {
        $inc: { reply_language_checks: 1 },
        $set: { reply_language_source: 'writing', ...(next.code ? { reply_language: next.code } : {}) },
        ...(next.code ? {} : { $unset: { reply_language: '' } }),
      },
    ).then(async (guarded) => {
      if (guarded.matchedCount > 0) {
        // The account remembers the last language a save of theirs settled in
        // by writing; its own failure never undoes the save's.
        await mongoColl.users().updateOne({ _id: pid }, { $set: { 'preferences.reply_language_written': writtenCode } }).catch(() => {})
        return
      }
      // The player chose a language while this turn ran: their choice stands.
      const saved = await mongoColl.worldInstances().findOne({ _id: iid }, { projection: { reply_language: 1, reply_language_source: 1 } })
      instance.reply_language = saved?.reply_language
      instance.reply_language_source = saved?.reply_language_source
      groupLanguage = effectiveGroupReplyLanguage(instance)
    }).catch(() => {
      instance.reply_language = before.reply_language
      instance.reply_language_source = before.reply_language_source
      groupLanguage = effectiveGroupReplyLanguage(instance)
    })
    return groupLanguageWrite
  }
  try {
    const [rag, distant, summary] = await Promise.all([
      queryRag(idString(instance.template_id), instanceId, query, template.max_lore_results || 10,
        template.max_context_memories || 25, namedEntities.map(entity => idString(entity._id)), 'main', null, undefined, { thread: directWith }).catch(() => ({ memoryTexts: [] as string[], openThreads: [] as string[] })),
      querySummaries(instanceId, query, 3).catch(() => []),
      mongoColl.sceneSummaries().findOne({ instance_id: iid, private_to: directWith ?? { $exists: false }, status: { $ne: 'stale' },
        'event_range.end_sequence': { $lt: recent[0]?.sequence || 0 } }, { sort: { 'event_range.end_sequence': -1 } }),
    ])
    const summaryCandidates = [
      ...(summary ? [{ text: summary.summary_text, startSequence: summary.event_range.start_sequence, endSequence: summary.event_range.end_sequence }] : []), ...distant,
    ]
    const summaries = await groupWriterSummaries(iid, summaryCandidates, directWith)
    if (origin === 'player' && template.is_nsfw_capable && enabled) await router.wait(2000)
    // The chat's first typed message may wait for the answer, but only for the
    // part of 700 ms the router wait left; every other turn never waits. A
    // settled answer applies to this turn's writers, never one that misses.
    if (groupLanguageCheck.started) {
      await groupLanguageCheck.waitAtPrompt(groupLanguageStartedAt)
      if (groupLanguageCheck.settled() && !groupLanguageCheck.discarded() && !groupLanguageApplied) {
        void applyGroupLanguageResult(groupLanguageCheck.result())
      }
    }
    const turnGroupLanguage = groupLanguage
    // Re-read consent immediately before the first narrator, after retrieval.
    const fresh = await mongoColl.users().findOne({ _id: pid }, { projection: ADULT_CONSENT_PROJECTION })
    // §4a: routed exactly as solo routes a pt/es save: the router judges the
    // native line it was started on, and a late fallback reads the chat's own
    // language's act words. The English copy never decides the route.
    const route = decideIntentRoute({ router, capable: template.is_nsfw_capable,
      enabled: adultAllowed(fresh), mode: instance.mode,
      text: origin === 'player' ? userMessage : '', recentEvents: recent,
      ...(turnGroupLanguage ? { language: turnGroupLanguage.code } : {}) })
    const routerYes = route.routerSettled && route.trace.sexual === true
    const intimate = recent.filter(event => event.type === 'intimate').slice(-2)
    const sceneCandidates = pickSceneMembers(members, userMessage, { adult: true, origin, direct: directWith, last: recent.at(-1) })
    const carriesMembers = sceneCandidates.length > 0 && !members.some(member => mentionsMember(userMessage, member.name))
    const involved = carriesMembers || members.some(member => (directWith === member.id || mentionsMember(userMessage, member.name))
      && intimate.some(event => event.data.lines?.some(line => line.character_id === member.id)))
    const adultDowngrade = route.sceneClassification === 'nsfw' && !routerYes
      ? origin !== 'player' && !directWith ? 'autonomous' : !involved ? 'no_involved_member' : undefined : undefined
    // Proven live: straight after an adult turn, kissing someone and pushing them against a wall
    // reached the normal writer, which changed the subject. The router rightly calls a kiss alone
    // romance, and one adult turn is below scene momentum. An action on someone already in it
    // carries on that scene. Messages keep the momentum rule.
    const continuesScene = origin === 'player' && job.data.kind === 'action' && template.is_nsfw_capable && adultAllowed(fresh)
      && recent.at(-1)?.type === 'intimate' && involved
    const carried = route.sceneClassification === 'nsfw' && !adultDowngrade || continuesScene
    const plainLine = carried && origin === 'player' && route.routerSettled && route.trace.sexual === false && userMessage.trim().endsWith('?')
    // Proven live: told facts in its prompt, the adult writer still denied them or turned
    // the answer to sex. Asked about a stored fact, the normal writer answers plainly. So does
    // the next question: proven live, "who else knows about it?" holds no word of the fact,
    // reached the adult writer straight after a plain answer, and it named the wrong person.
    const factQuestion = plainLine && (recent.at(-1)?.type !== 'intimate' || await groupLineRaisesFact({ instanceId: iid, player: config.player, thread: directWith, line: userMessage,
      speakers: members.filter(member => roll.picked.includes(member.id)).map(member => member.name), ...(pickupEnglish() ? { englishLine: pickupEnglish() } : {}) }))
    const adult = carried && !factQuestion
    const sceneMembers = adult ? sceneCandidates : []
    const primary = adult ? template.model_preferences?.narration_nsfw || AI_MODELS.groupNsfw
      : template.model_preferences?.narration_sfw || AI_MODELS.narrationSfw
    const fallbacks = adult ? AI_MODELS.groupNsfwFallbacks : AI_MODELS.narrationSfwFallbacks
    const adultChain = [...new Set([primary, ...fallbacks].map(model => model.trim()).filter(Boolean))]
    const normalChain = [...new Set([template.model_preferences?.narration_sfw || AI_MODELS.narrationSfw, ...AI_MODELS.narrationSfwFallbacks])]
    const writing: Array<{ writer: string; model: string; purpose: string }> = []
    const addressed = sceneMembers[0] ?? directWith ?? (adult ? pickAddressed(members, origin === 'player' ? userMessage : '', roll.picked) : undefined)
    const writerHistory = (memberId: string | undefined) => {
      const name = members.find(member => member.id === memberId)?.name
      const addressedMessages = recent.filter(event => event.data.model_used !== 'seed').flatMap(event =>
        groupMessages([event], config.player, members, directWith, true))
      const otherMessages = addressedMessages.filter(line => groupSpeaker(line) !== config.player && line.name !== name).slice(-3)
      return addressedMessages.filter(line => groupSpeaker(line) === config.player || line.name === name || otherMessages.includes(line))
    }
    const addressedHistory = writerHistory(addressed)
    // Proven by replay on a live scene: asked what they'd said, the normal writer answered from the
    // chat's newest topic (0 of 12). Their own lines beside the question, scene lines nearest, gave 8 of 12.
    const mentioned = members.filter(member => mentionsMember(userMessage, member.name))
    const askedMember = origin === 'player' && job.data.kind !== 'action' && !adult && userMessage.trim().endsWith('?') && mentioned.length === 1 ? mentioned[0] : undefined
    const askedOwnLines = (events: typeof recent) => groupMessages(events.filter(event => event.data.model_used !== 'seed'), config.player, members, directWith)
      .filter(line => line.name === askedMember?.name).slice(-3).map(line => `- ${line.text}`)
    const askedRule = (consented: boolean) => {
      if (!askedMember) return undefined
      const own = [...askedOwnLines(recent.filter(event => event.type !== 'intimate')), ...(consented ? askedOwnLines(recent.filter(event => event.type === 'intimate')) : [])]
      const name = askedMember.name
      return `${config.player} is asking ${name} directly, so ${name} writes first and answers exactly what's asked. ${own.length ? `If it's about what ${name} said, it comes from all of these and not only the latest thing. ${name}'s own earlier messages, oldest first:\n${own.join('\n')}` : `${name} hasn't said anything recently.`}`
    }
    const published: GroupLine[] = []
    // The ideas call takes the turn's own writer route, so a withdrawn toggle can
    // never reach the adult writer; false until an actual attempt has consented.
    let latestConsent = false
    const timeSceneLines = (freshLines: NamedLine[]) => timeLines(freshLines, members,
      new Date(Math.max(Date.now(), published.length ? published.at(-1)!.shown_at.getTime() + 1500 : 0)), undefined, rng)
    const sceneAdultAttempts = new Map<string, number>()
    const now = new Date()
    // Proven live: asked a plain question mid-scene, she answered it, then spent the next
    // messages steering back to sex. One message answers it and leaves the lead to the player.
    const plainQuestion = adult && plainLine
    // A direct thread shows the member's written status beside their name; the
    // reply is told the same line so it cannot contradict it.
    const directMember = directWith ? members.find(member => member.id === directWith) : undefined
    const directStatus = directMember?.statuses ? pickStatus(directMember.statuses, state.tz_offset_minutes, now) : undefined
    const reply = await writeGroupReply({ members, speakers: roll.picked, tags: roll.tags,
      ...(sceneMembers.length ? { sceneMembers, onMemberLines: async (freshLines: NamedLine[]) => {
        const timed = timeSceneLines(freshLines)
        await redis.publish(channel, JSON.stringify({ type: 'group_lines', instanceId, turnId: String(job.id), partial: true,
          lines: timed.map(line => ({ characterId: line.character_id, name: members.find(member => member.id === line.character_id)!.name,
            text: line.text, shownAt: line.shown_at })) }))
        published.push(...timed)
      } } : {}),
      player: config.player, origin, direct: directWith, oneMessage: plainQuestion, adult: adult && addressed ? { addressed, rng } : undefined, previous: previousLines, openings: directWith ? [] : config.opening_lines,
      blocked: text => screenPlayerInput(text).blocked,
      onChecks: counts => log.info('group.line_checks', { instanceId, sequence, ...counts, writing_calls: writing.length }),
      write: async (speakers, _fallback, request) => {
        const wantsAdult = request.writer === 'adult'
        let chain = wantsAdult ? adultChain : normalChain
        let redirected = !wantsAdult
        for (let index = request.index; index < chain.length; index++) {
          // Each transport attempt is explicit: a fallback must re-read consent too.
          const consent = await mongoColl.users().findOne({ _id: pid }, { projection: ADULT_CONSENT_PROJECTION })
          const freshMembers = await loadGroupMembers(instance)
          const selected = freshMembers.filter(member => speakers.includes(member.id))
          const frightened = selected.some(member => (member.relationship?.fear ?? 0) >= 70)
          // Fear and consent are read together for every transport and content attempt.
          const addressedPrompt = request.writer === 'adult' && adult && template.is_nsfw_capable && adultAllowed(consent) && !frightened
          const stillAdult = addressedPrompt && !redirected
          if (request.writer === 'adult' && !stillAdult && !redirected) { chain = normalChain; index = 0; redirected = true }
          const laterMember = sceneMembers.length > 0 && speakers[0] !== sceneMembers[0]
          if (stillAdult && laterMember && (sceneAdultAttempts.get(speakers[0]) || 0) >= 2) break
          const model = chain[index]
          const split = !!addressed
          const consented = adultAllowed(consent)
          latestConsent = consented
          const memory = await groupWriterMemory({ instanceId: iid, player: config.player,
            speakers: selected.map(member => member.name), thread: directWith, enabled: consented,
            memories: rag.memoryTexts, openThreads: rag.openThreads || [], raisedBy: addressedPrompt ? userMessage : undefined, recentEvents: recent.slice(-4).map(event => event._id) })
          const shownHistory = consented ? history : plainHistory
          const shownGroup = consented ? groupContext : plainGroupContext
          const hiddenWords = origin === 'player' && !addressedPrompt ? await groupHiddenWords({ instanceId: iid, thread: directWith, line: userMessage,
            people: [config.player, ...members.map(member => member.name)], known: [...memory.memories, ...memory.openThreads],
            lines: [...shownHistory, ...(shownGroup || [])], ...(pickupEnglish() ? { englishLine: pickupEnglish() } : {}) }) : []
          // Proven live: with the player's line under "Now", earlier replies this turn read as
          // coming before the line they answer. It goes above them, in order.
          const laterInScene = addressedPrompt && sceneMembers.length > 0 && request.history.length > 0
          // Only a scene member writing alone: a bystander or a repair isn't in the scene.
          // Proven live and by replay: inviting them to answer each other gave 7 of 22 explicit, all
          // banter between them. Answering the player, on the same history, gave 22 of 22 live.
          const sceneOthers = selected.length === 1 && sceneMembers.includes(selected[0].id) ? sceneMembers.filter(id => id !== selected[0].id).map(id => members.find(member => member.id === id)!.name) : []
          const sceneHistory = writerHistory(speakers[0])
          const soloAdult = stillAdult && !sceneOthers.length && selected.length === 1
          const sceneOwn = sceneOthers.length || soloAdult ? sceneHistory.filter(line => line.name === selected[0].name) : []
          const sceneVoice = sceneOthers.length || soloAdult ? sceneExamples(selected[0], sceneOwn.length, [...request.excludedVoice, ...previousLines.filter(line => line.name === selected[0].name).map(line => line.text)], sceneOwn.at(-1)?.text) : []
          // Measured live: with the player female, the gender line alone was ignored and 18 of 34
          // replies still gave her a cock. The same fact beside the turn gave 0 of 12. The
          // non-binary wording is not measured; the unknown-gender wording took assumed bodies
          // from 7 of 12 replies down; saying they don't know got that echoed back to the player. Never stated to a writer the adult route left.
          // Paid sample 2026-11-11: a woman member wrote "my cock" with her gender only in the system prompt, so her own body sits beside the turn too.
          const bodyLine = !stillAdult ? '' : knownGender === 'female'
            ? ` ${config.player} is a woman, and ${selected[0].name} knows it.`
            : knownGender === 'non_binary' ? ` ${config.player} is non-binary, and ${selected[0].name} doesn't assume what ${config.player}'s body is.`
              : knownGender === undefined ? ` ${selected[0].name} talks only about ${config.player}'s mouth and hands and about ${selected[0].name}'s own body.` : ''
          // Paid sample 2026-11-29: asked "how hard are you", a woman member answered "hard enough" on 4 of 6
          // with only "is a woman"; 1 of 6 with this. Naming the trap louder made them announce their bodies.
          const speakerBody = !stillAdult ? '' : selected[0].group.gender === 'female'
            ? ` ${selected[0].name} is a woman. If ${config.player} talks as if ${selected[0].name} had a man's body (asking how hard she is, say), ${selected[0].name} doesn't take that body on: she teases or turns it into how much she wants ${config.player}, in her own voice, without naming any state of her body or saying what she is.`
            : selected[0].group.gender === 'male' ? ` ${selected[0].name} is a man. If ${config.player} talks as if ${selected[0].name} had a woman's body (asking how wet he is, say), ${selected[0].name} doesn't take that body on: he teases or turns it into how much he wants ${config.player}, in his own voice, without naming any state of his body or saying what he is.` : ''
          const adultBody = bodyLine + speakerBody
          // Heat, not explicitness (owner, 2026-11-29): the old rule demanded "the acts themselves,
          // in the first message". The examples stay, as the character's voice.
          const soloRule = soloAdult ? `${sceneVoice.length ? `${selected[0].name} says it the way these sound, in new words: ${sceneVoice.map(example => `"${example}"`).join(' ')}` : ''}${adultBody}`.trim() || undefined : undefined
          const dynamic = buildGroupDynamic({ askedRule: selected.some(member => member.id === askedMember?.id) ? askedRule(consented) : undefined, sceneRule: sceneOthers.length ? `This is a sex scene between ${config.player}, ${selected[0].name} and ${sceneOthers.join(' and ')}, and it's happening now. ${selected[0].name} answers ${config.player} and doesn't organise the others or talk about anything else.${sceneVoice.length ? ` ${selected[0].name} says it the way these sound, in new words, about what's happening now: ${sceneVoice.map(example => `"${example}"`).join(' ')}` : ''}${adultBody}` : soloRule, actionPresent: origin === 'player' && job.data.kind === 'action', bonds: selected, notToldAbout: hiddenWords, memories: memory.memories, openThreads: memory.openThreads,
            summaries: addressedPrompt ? [] : consented ? summaries : await groupWriterSummaries(iid, summaryCandidates, directWith, false),
            groupContext: stillAdult ? undefined : shownGroup,
            history: [...(addressedPrompt ? sceneMembers.length ? sceneOthers.length
              // Proven live: long runs of their own replies pulled a character away from their examples.
              ? sceneHistory.filter(line => line.name !== selected[0].name || sceneOwn.slice(-2).includes(line)) : sceneHistory : addressedHistory : shownHistory), ...(origin === 'player' && split && (laterInScene || (!addressedPrompt && (!sceneMembers.length || consented))) ? [playerLine] : []), ...(split ? sceneMembers.length && !consented ? [] : request.history : [])],
            historyLimit: split ? addressedPrompt ? 12 : directWith ? 30 : 5 : 30,
            messageRule: split ? plainQuestion && addressedPrompt ? 'Write one message, answering what was asked.' : sceneOthers.length ? 'Write one short message.' : addressedPrompt || directWith ? 'Write one to three messages.' : 'Each writes one short message.' : undefined,
            now, offsetMinutes: state.tz_offset_minutes, speakers: selected.map(member => member.name),
            status: directStatus && directMember ? { name: directMember.name, text: directStatus } : undefined,
            situation: origin === 'player' ? split && (!addressedPrompt || laterInScene) ? '' : groupLineText(playerLine)
              : origin === 'catchup' ? `Write up to four messages they sent while ${config.player} was away. Topic: ${topic}`
                : `${config.player} is quiet. The group carries on. Topic: ${topic}`,
            replyLanguageRule: turnGroupLanguage ? groupReplyLanguageAndGenderRule(turnGroupLanguage, knownGender ?? 'unknown') : undefined,
          })
          const adultOnly = stillAdult && knownGender ? { playerGender: knownGender } : {}
          const baseSystem = addressedPrompt ? buildAddressedStatic({ ...template, members, player: config.player, ...adultOnly }, selected[0], request.excludedVoice)
            : directWith ? buildGroupStatic({ ...template, members: selected, player: config.player }) : sceneMembers.length && selected.length === 1 ? buildGroupStatic({ ...template, members: selected, player: config.player, ...adultOnly }) : config.static_prompt
          const system = directWith ? buildDirectStatic(baseSystem, selected[0], config.player) : baseSystem
          if (stillAdult) { sceneAdultAttempts.set(speakers[0], (sceneAdultAttempts.get(speakers[0]) || 0) + 1) }
          if (origin === 'unprompted' && directWith) {
            if (!reservedCall && !await reserveUnpromptedCall(playerId, (deps.now ?? (() => new Date()))())) break
            reservedCall = false
          }
          writing.push({ writer: stillAdult ? 'adult' : 'normal', model, purpose: request.purpose })
          try {
            const result = await callLLMWithFallback({ model, purpose: 'narration',
              messages: [{ role: 'system', content: system }, { role: 'user', content: dynamic }],
              temperature: narrationTemperature(model), maxTokens: split ? addressedPrompt || directWith ? 300 : 60 * speakers.length : 400,
              sessionId: directWith ? `${instanceId}:direct:${directWith}` : instanceId, timeoutMs: GROUP_WRITER_TIMEOUT_MS }, [])
            return { ...result, writer: stillAdult ? 'adult' as const : 'normal' as const, nextIndex: index + 1, prompt: `${system}\n${dynamic}`, hiddenWords }
          } catch (error) {
            if (error instanceof EmptyLLMResponseError) return { content: '', model, writer: stillAdult ? 'adult' as const : 'normal' as const, nextIndex: index + 1 }
            if (!stillAdult && !isRateLimitError(error) && !groupWriterHostFailed(error)) throw error
            if (index === chain.length - 1) return { content: '', model, writer: stillAdult ? 'adult' as const : 'normal' as const, nextIndex: chain.length }
          }
        }
        return { content: '', model: '', nextIndex: chain.length }
      },
    })
    log.info('group.reply_checked', { instanceId, sequence, origin, ...reply.counts,
      writing_calls: writing.length, writing, picked_but_silent: reply.picked_but_silent, routing: route.trace, adult_downgrade: adultDowngrade })
    const gapStart = origin === 'catchup' && job.data.gapStart ? new Date(job.data.gapStart) : undefined
    const rest = sceneMembers.length ? timeSceneLines(reply.lines.slice(published.length)) : []
    const lines = sceneMembers.length ? [...published, ...rest] : timeLines(reply.lines, members, new Date(), gapStart, rng)
    const usage = snapshotLLMUsage()
    const writingCalls = Math.max(writing.length, usage.filter(call => call.purpose === 'narration').length)
    const nextState = directWith ? { ...state } : { ...state, silent_for: advanceSilence(members, state.silent_for, lines.map(line => line.character_id)),
      topics_used: state.topics_used + (origin === 'player' ? 0 : 1),
      unprompted_since_player: origin === 'player' ? 0 : state.unprompted_since_player + 1,
      writing_calls: (state.writing_calls || 0) + writingCalls }
    if (directWith) {
      nextState.unprompted_since_player = origin === 'player' ? 0 : state.unprompted_since_player
    }
    delete nextState.pending_direct
    const event: WorldEventDoc = {
      _id: new ObjectId(), instance_id: iid, player_id: pid, sequence, type: adult ? 'intimate' : 'narration',
      scene_tag: 'dialogue', is_user_edited: false, edit_history: [], created_at: now,
      data: { ...(job.data.kind === 'action' ? { player_action: true as const } : {}), ...(directWith === undefined ? {} : { dm_with: directWith }), player_input: origin === 'player' ? userMessage : '',
        ai_response: reply.lines.map(line => `${line.name}: ${line.text}`).join('\n'),
        ...(sceneMembers.length ? { scene_members: sceneMembers } : {}),
        origin, lines, group_state_after: nextState, state_mutations: {}, flag_mutations: {},
        model_used: reply.model, tokens_in: usage.reduce((sum, call) => sum + call.prompt_tokens, 0),
        tokens_out: usage.reduce((sum, call) => sum + call.completion_tokens, 0) },
    }
    // Deletion wins over an in-flight narrator; the normal cascade owns all fields.
    if (!(await liveInstanceExists(iid))) throw new Error('That chat could not be found.')
    await mongoColl.events().insertOne(event)
    try {
      const updated = await mongoColl.worldInstances().updateOne({ _id: iid, player_id: pid }, {
        $set: { ...Object.fromEntries(Object.entries(nextState).filter(([key]) => !['curated_through_sequence', 'summarized_through_sequence', 'direct_threads', 'pending_direct', 'last_direct_notified_at', 'last_seen_at', 'tz_offset_minutes'].includes(key)).map(([key, value]) => [`group_state.${key}`, value])), 'meta.total_events': sequence, 'meta.last_active_at': now, updated_at: now },
        $inc: { 'meta.total_tokens_consumed': event.data.tokens_in + event.data.tokens_out },
      })
      if (!updated.matchedCount) {
        await mongoColl.events().deleteOne({ _id: event._id })
        throw new Error('That chat could not be found.')
      }
      const coverage = await mongoColl.worldInstances().findOne({ _id: iid })
      await mongoColl.events().updateOne({ _id: event._id }, { $max: {
        'data.group_state_after.curated_through_sequence': coverage?.group_state?.curated_through_sequence ?? 1,
        'data.group_state_after.summarized_through_sequence': coverage?.group_state?.summarized_through_sequence ?? 1,
      } })
      if (coverage?.group_state?.direct_threads) await mongoColl.events().updateOne({ _id: event._id }, {
        $set: { 'data.group_state_after.direct_threads': coverage.group_state.direct_threads },
      })
      const threadEvents = await mongoColl.events().countDocuments({ instance_id: iid, ...groupThreadFilter(directWith), 'data.model_used': { $ne: 'seed' } })
      if (threadEvents % GROUP_MEMORY_CADENCE === 0) {
        await stagePostProcess({ instanceId, playerId, eventId: idString(event._id), kind: 'memory_curation',
          payload: { instanceId, playerId, eventId: idString(event._id), groupMemory: true, sceneTag: 'dialogue' } })
      }
      if (threadEvents % GROUP_SUMMARY_CADENCE === 0) {
        await stagePostProcess({ instanceId, playerId, eventId: idString(event._id), kind: 'scene_summary',
          payload: { instanceId, playerId, eventId: idString(event._id), groupSummary: true, sceneTag: 'dialogue' } })
      }
      await redis.del(`session:${instanceId}`)
      const shown = publicGroupData(event.data).lines!
      await redis.publish(channel, JSON.stringify({ type: 'group_lines', instanceId, ...(directWith === undefined ? {} : { directWith }), eventId: idString(event._id), ...(sceneMembers.length ? { turnId: String(job.id) } : {}),
        lines: (sceneMembers.length ? shown.slice(published.length) : shown).map(line => ({ characterId: line.character_id, name: members.find(member => member.id === line.character_id)!.name,
          text: line.text, shownAt: line.shown_at, line_id: line.line_id, ...(line.selfie ? { selfie: line.selfie } : {}) })) }))
      await finishGenerationTurn(redis, lockKey, String(job.id), true, channel, JSON.stringify({
        type: 'generation_complete', instanceId, jobId: String(job.id),
        event: { id: idString(event._id), sequence, ...(event.data.player_action ? { player_action: true } : {}), player_input: event.data.player_input, narrative: event.data.ai_response, origin, lines: shown },
      }))
      // A reply the player started is news for them once it has finished; an
      // unprompted message's bell row is tied to the turn it became.
      if (origin === 'player') {
        const first = shown[0]
        const speaker = first ? members.find(member => member.id === first.character_id) : undefined
        await recordStoryReply({ playerId, instanceId, eventId: idString(event._id),
          thread: directWith === undefined ? 'room' : 'direct',
          ...(first ? { characterId: first.character_id } : {}),
          ...(speaker ? { name: speaker.name } : {}) })
      } else if (origin === 'unprompted' && directWith) {
        await attachDirectRowEvent({ playerId, instanceId, characterId: directWith, eventId: idString(event._id) })
      }
    } finally { void dispatchPostProcessOutbox().catch(() => {}) }
    // A check that missed the writers' prompt lands for the next turn. It is
    // joined here, after the completion frame, so it never delays the player;
    // the ideas are told this turn's language so they match the reply.
    if (groupLanguageCheck.started && !groupLanguageApplied && !groupLanguageCheck.discarded()) {
      groupLanguageWrite = groupLanguageCheck.promise
        .then(() => applyGroupLanguageResult(groupLanguageCheck.result()))
        .catch(() => {})
    }
    await groupLanguageWrite
    noteGroupIdeaLanguage(event, turnGroupLanguage)
    // §4: the player's own first-person idea lines carry their gender, as solo's
    // buttons do. Handed over the same way as the language, so the call below
    // keeps its exact text.
    noteGroupIdeaGender(event, knownGender ?? 'unknown')
    // The ideas' pre-ask takes the same gate as the router: an adult-capable
    // template, the player's toggle as the turn read it, and not the adult mode.
    noteGroupIdeaIntentGate(event, { consented: adultAllowed(fresh), mode: instance.mode })
    const selfies = startGroupSelfies(event, { rng: deps.selfieRng, now: deps.now })
    deps.onBackground?.(selfies)
    // Independent of the selfies: one failing never stops the other, and neither
    // is waited on once the reply's completion has gone out.
    const ideas = startGroupReplyIdeas(event, { members, player: config.player, template, adult: adult && latestConsent })
    deps.onBackground?.(ideas)
    // §7: the hidden English copy starts in the background after the event is
    // saved, beside the selfies and ideas, never before the completion above. The
    // reader jobs also make it themselves, so this is only the fast path.
    const previousView = recent.length ? groupWitnessOf(recent.at(-1)) : undefined
    const witness = startGroupWitness(event, {
      language: turnGroupLanguage, members, player: config.player,
      premise: [config.static_prompt, ...(config.topics || [])].filter(Boolean).join('\n'),
      ...(previousView ? { previous: {
        player: previousView.player_input,
        lines: previousView.lines.map(line => ({ speaker: members.find(member => member.id === line.character_id)?.name ?? '', text: line.text })),
      } } : {}),
    })
    deps.onBackground?.(witness)
    // The router was still answering when this turn routed. Solo keeps that
    // request running and reads it instead of throwing the answer away: a late
    // "yes" persists this turn's intent, which is what routes the NEXT turn.
    // Off the reply path — the group lines and the completion frame are already
    // out — so it runs in the background and never extends this turn. Scoped to
    // a late router exactly as the brief says: an on-time answer already routed
    // this turn, and a late "no" or no answer writes neither key. A group has no
    // borderline judge and no lexicon carry, so `resolveNsfwIntent` counts the
    // router's own answer and nothing else.
    if (route.trace.started && route.trace.fallback === 'late') {
      // The read owns the router now: `finally` must not cancel it out from under
      // the pending answer. The background work settles it and cancels after.
      lateReadOwnsRouter = true
      const late = (async () => {
        try {
          const lateRouterIntent = await router.lateResult(LATE_ROUTER_INTENT_WAIT_MS)
          const { nsfwIntent, source: nsfwIntentSource } = resolveNsfwIntent({
            onTimeSexual: false, lateSexual: lateRouterIntent?.sexual,
            judgedIntent: false, currentTurnScore: 0,
          })
          if (nsfwIntent) {
            await mongoColl.events().updateOne({ _id: event._id },
              { $set: { nsfw_intent: true, nsfw_intent_source: nsfwIntentSource } })
          }
        } catch { /* a missed late answer only leaves the next turn's momentum unarmed */ }
        finally { router.cancel() }
      })()
      deps.onBackground?.(late)
    }
    return { eventId: idString(event._id), sequence }
  } finally {
    if (!lateReadOwnsRouter) router.cancel()
    groupLanguageCheck.cancel()
    pickup.cancel()
    const traces = snapshotLLMTrace()
    if (origin === 'unprompted') for (const trace of traces) trace.call.group_origin = 'unprompted'
    flushLLMTracesLater(traces, sequence)
  }
}
