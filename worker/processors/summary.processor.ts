import { withGroupMemoryLease, loadGroupBatch, groupWitnessMessages, groupEventsLive, advanceGroupWatermark, groupSummarySources, validGroupThread } from '../../src/services/group-chat/memory'
import { loadGroupMembers } from '../../src/services/group-chat/instance'
import { ensureGroupWitness } from '../../src/services/group-chat/witness'
import { effectiveGroupReplyLanguage } from '../../src/utils/reply-language'
import { runBackgroundLLMTrace } from '../../src/services/llm-trace.service'
import { ObjectId } from 'mongodb'
import { Job } from 'bullmq'
import { mongoColl } from '../../src/config/mongo'
import { vectorStore } from '../../src/services/vector-store'
import { callLLM, embed, AI_MODELS } from '../../src/ai'
import { parseObjectId, idString } from '../../src/utils/mongo-id'
import { liveInstanceExists } from '../../src/utils/live-instance'
import { getSceneSummaryQueue, QUEUE_RETENTION } from '../../src/queues'
import { log } from '../../src/utils/logger'
import { witnessOf } from '../../src/utils/witness'

/** Roll up a fixed block of consecutive scene summaries into one chapter. */
const CHAPTER_SCENE_BLOCK = 8
/** Roll up a fixed block of consecutive chapters into one arc. */
const ARC_CHAPTER_BLOCK = 4

/**
 * Embed a summary into Pinecone for semantic summary retrieval. The vector id is
 * deterministic per range/tier (`<tier>_<start>_<end>`) so a rebuild for the
 * same span overwrites in place — no orphan vectors. Best-effort: an embedding
 * failure leaves the Mongo summary intact (just not retrievable until rebuilt).
 */
async function embedSummary(
  instanceOid: ReturnType<typeof parseObjectId>,
  tier: 'scene' | 'chapter' | 'arc',
  startSequence: number,
  endSequence: number,
  text: string,
): Promise<string | null> {
  const vecId = `${tier}_${startSequence}_${endSequence}`
  try {
    const values = await embed(text, 'embedding_summary')
    await vectorStore.upsert({ kind: 'sum', instanceId: idString(instanceOid) }, [{
      id: vecId,
      values,
      metadata: { tier, text, start_sequence: startSequence, end_sequence: endSequence },
    }])
    return vecId
  } catch (err) {
    log.warn('summary.embed_failed', { tier, startSequence, endSequence, error: (err as Error).message })
    return null
  }
}

/** The recap's source text for a story save: the hidden English copy on a
 *  non-English turn, else the event's own fields (§4, §9). Group threads build
 *  their text from `lines` and never reach this. */
export function storySummarySource(events: Array<{ sequence: number }>): string {
  return events
    .map((e) => { const view = witnessOf(e); return `[Turn ${e.sequence}] Player: ${view.player_input}\nWorld: ${view.ai_response}` })
    .join('\n\n')
}

export async function summaryProcessor(job: Job) {
  return runBackgroundLLMTrace({ instance_id: job.data.instanceId, player_id: job.data.playerId,
    sequence: job.data.endSequence, ...(job.data.groupSummary ? { event_id: job.data.eventId } : {}) }, () => job.data.groupSummary ? withGroupMemoryLease(job.data.instanceId, 'summary', () => summaryWork(job)) : summaryWork(job))
}
async function summaryWork(job: Job) {
  // The 'scene-summary' worker handles both tiers; chapter jobs are discriminated
  // by `kind` so we don't need a second queue/worker registration.
  if (job.data.kind === 'chapter') {
    return chapterRollup(job)
  }
  if (job.data.kind === 'arc') {
    return arcRollup(job)
  }

  const { instanceId, sceneTag } = job.data
  const groupBatch = job.data.groupSummary ? await loadGroupBatch(parseObjectId(instanceId), parseObjectId(job.data.eventId), 'summarized_through_sequence') : null
  if (job.data.groupSummary && !groupBatch) return { skipped: 'group_batch_obsolete' }
  const startSequence = groupBatch ? groupBatch.events[0].sequence : job.data.startSequence
  const endSequence = groupBatch ? groupBatch.through : job.data.endSequence
  const instanceOid = parseObjectId(instanceId)
  if (!(await liveInstanceExists(instanceOid))) {
    return { skipped: 'instance_deleted' }
  }
  log.info('scene_summary.started', {
    jobId: job.id,
    instanceId,
    sceneTag,
    startSequence,
    endSequence,
  })

  const events = groupBatch ? groupBatch.events : await mongoColl.events()
    .find({
      instance_id: instanceOid,
      sequence: { $gte: startSequence, $lte: endSequence },
    })
    .sort({ sequence: 1 })
    .toArray()

  if (events.length < 6) {
    await mongoColl.worldInstances().updateOne(
      { _id: instanceOid },
      { $set: { 'current_scene.summary_pending': false } },
    )
    log.warn('scene_summary.skipped', {
      jobId: job.id,
      instanceId,
      sceneTag,
      startSequence,
      endSequence,
      eventsFound: events.length,
      reason: 'insufficient_events',
    })
    return { skipped: true }
  }

  const groupInstance = groupBatch?.instance || (events.some(event => event.data.lines !== undefined) ? await mongoColl.worldInstances().findOne({ _id: instanceOid, group_state: { $exists: true } }) : null)
  const members = groupInstance ? await loadGroupMembers(groupInstance) : []
  // §7 ensure-before-read: a group summary decides what happened, so it reads the
  // hidden English copy of every non-English event, made here first if the
  // background job has not stored it yet.
  if (groupInstance) {
    const language = effectiveGroupReplyLanguage(groupInstance)
    if (language) for (const event of events) await ensureGroupWitness(event, { language, memberNames: members.map(member => member.name),
      player: groupInstance.group_context!.player, premise: groupInstance.group_context?.static_prompt })
  }
  const conversationText = groupInstance ? events.filter(event => event.data.dm_with === groupBatch?.thread).map(event => `[Turn ${event.sequence}]\n${groupWitnessMessages([event], groupInstance.group_context!.player, members, groupBatch?.thread).map(line => `${line.name}: ${line.text}`).join('\n')}`).join('\n\n') : storySummarySource(events)

  const summaryResult = await callLLM({
    purpose: 'scene_summary',
    model: AI_MODELS.sceneSummary,
    messages: [
      {
        role: 'system',
        content: `Compress the following scene into exactly 2 paragraphs. Preserve: key decisions, emotional shifts, promises made/broken, state changes, and any NSFW content descriptors (but do not write explicit content in the summary — just note "an intimate scene occurred" or similar). The summary must be self-contained and understandable without the original text.`,
      },
      { role: 'user', content: conversationText },
    ],
    temperature: 0.3,
    maxTokens: 400,
  })

  if (groupBatch && (!summaryResult.trim() || !await groupEventsLive(events))) throw new Error('Group summary failed or source events changed')

  const pineconeId = await embedSummary(
    instanceOid,
    'scene',
    startSequence,
    endSequence,
    summaryResult,
  )

  const summary = {
    _id: new ObjectId(),
    instance_id: instanceOid,
    scene_tag: sceneTag,
    ...(groupBatch?.thread === undefined ? {} : { private_to: groupBatch.thread }),
    event_range: { start_sequence: startSequence, end_sequence: endSequence },
    summary_text: summaryResult,
    key_facts_extracted: [],
    model_used: AI_MODELS.sceneSummary,
    tokens_consumed: 0,
    pinecone_id: pineconeId,
    status: 'active' as const,
    created_at: new Date(),
  }

  if (groupBatch && !await groupEventsLive(events)) {
    if (pineconeId) await vectorStore.deleteIds({ kind: 'sum', instanceId }, [pineconeId])
    throw new Error('Group summary source events changed')
  }
  // Replace, don't accumulate: a rebuild for the same range (e.g. after an
  // event edit staled the original) supersedes the previous summary row.
  await mongoColl.sceneSummaries().deleteMany({
    instance_id: instanceOid,
    ...(groupInstance ? { private_to: groupBatch?.thread ?? { $exists: false } } : {}),
    'event_range.start_sequence': startSequence,
    'event_range.end_sequence': endSequence,
  })
  await mongoColl.sceneSummaries().insertOne(summary)
  if (groupBatch) {
    if (!await groupEventsLive(events)) {
      await mongoColl.sceneSummaries().deleteOne({ _id: summary._id })
      if (pineconeId) await vectorStore.deleteIds({ kind: 'sum', instanceId }, [pineconeId])
      throw new Error('Group summary source events changed')
    }
    await advanceGroupWatermark(events, 'summarized_through_sequence')
    log.info('group.summary_batch', { instanceId, events: events.length, startSequence, endSequence, summary_calls: 1 })
  }

  await mongoColl.worldInstances().updateOne(
    { _id: instanceOid },
    { $set: { 'current_scene.summary_pending': false } },
  )

  log.info('scene_summary.succeeded', {
    jobId: job.id,
    instanceId,
    sceneTag,
    startSequence,
    endSequence,
    summaryId: summary._id.toString(),
  })

  // A completed scene may close out a chapter's worth of scenes.
  await maybeQueueChapter(instanceOid, groupBatch?.thread)

  return { summaryId: summary._id }
}

/**
 * Enqueue a chapter rollup when CHAPTER_SCENE_BLOCK active scene summaries have
 * accumulated beyond the last chapter's coverage. Each scene completion rolls at
 * most one chapter, which keeps the cost flat as a playthrough grows.
 */
async function maybeQueueChapter(instanceOid: ObjectId, thread?: string): Promise<void> {
  const audience = await rollupAudience(instanceOid, thread)
  const lastChapter = await mongoColl.chapterSummaries().findOne(
    { instance_id: instanceOid, ...audience },
    { sort: { 'event_range.end_sequence': -1 } },
  )
  const coveredThrough = lastChapter?.event_range.end_sequence ?? 0

  const pending = await mongoColl.sceneSummaries()
    .find({
      instance_id: instanceOid,
      status: { $ne: 'stale' },
      'event_range.end_sequence': { $gt: coveredThrough },
      ...audience,
    })
    .sort({ 'event_range.end_sequence': 1 })
    .toArray()

  if (pending.length < CHAPTER_SCENE_BLOCK) return

  const block = pending.slice(0, CHAPTER_SCENE_BLOCK)
  const queue = getSceneSummaryQueue()
  await queue.add(
    'summarize',
    {
      kind: 'chapter',
      ...(thread === undefined ? {} : { privateTo: thread }),
      instanceId: idString(instanceOid),
      chapterIndex: (lastChapter?.chapter_index ?? 0) + 1,
      startSequence: block[0].event_range.start_sequence,
      endSequence: block[block.length - 1].event_range.end_sequence,
      sceneSummaryIds: block.map((s) => idString(s._id)),
    },
    {
      jobId: `chapter-summary-${idString(instanceOid)}-${thread === undefined ? '' : `${thread}-`}${block[0].event_range.start_sequence}-${block[block.length - 1].event_range.end_sequence}`,
      priority: 16,
      attempts: 5,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: QUEUE_RETENTION.sceneSummary.removeOnComplete,
      removeOnFail: QUEUE_RETENTION.sceneSummary.removeOnFail,
    },
  )
}

/** Existing story jobs retain their queries; group jobs carry a code-owned audience. */
async function rollupAudience(instanceOid: ObjectId, thread?: string) {
  const instance = await mongoColl.worldInstances().findOne({ _id: instanceOid })
  if (!instance?.group_state) return {}
  if (!validGroupThread(thread)) throw new Error('Invalid group summary audience')
  return { private_to: thread ?? { $exists: false } }
}

async function groupRollupSources(instanceOid: ObjectId, start: number, end: number, children: Array<{
  private_to?: string; event_range: { start_sequence: number; end_sequence: number }
}>, thread?: string) {
  const instance = await mongoColl.worldInstances().findOne({ _id: instanceOid })
  if (!instance?.group_state) return null
  // Recheck the actual stored children before constructing any model request.
  if (!validGroupThread(thread) || children.some(child => child.private_to !== thread)) throw new Error('Mixed group summary audiences')
  const events = await groupSummarySources(instanceOid, start, end, thread)
  if (!events.length) throw new Error('Group summary source events changed')
  for (const child of children) {
    if (!(await groupSummarySources(instanceOid, child.event_range.start_sequence, child.event_range.end_sequence, thread)).length)
      throw new Error('Group summary source events changed')
  }
  return events
}

/** Compress a block of consecutive scene summaries into one chapter paragraph. */
async function chapterRollup(job: Job) {
  const { instanceId, chapterIndex, startSequence, endSequence } = job.data
  const instanceOid = parseObjectId(instanceId)
  if (!(await liveInstanceExists(instanceOid))) {
    return { skipped: 'instance_deleted' }
  }

  const audience = await rollupAudience(instanceOid, job.data.privateTo)
  // Fetch the child scenes by EVENT RANGE, not by stored id: scene summaries are
  // replaced (new _id) when rebuilt, so a range query stays correct across edits.
  const scenes = await mongoColl.sceneSummaries()
    .find({
      instance_id: instanceOid,
      status: { $ne: 'stale' },
      ...audience,
      'event_range.start_sequence': { $gte: startSequence },
      'event_range.end_sequence': { $lte: endSequence },
    })
    .sort({ 'event_range.start_sequence': 1 })
    .toArray()

  if (scenes.length < 2) {
    log.warn('chapter_summary.skipped', { jobId: job.id, instanceId, chapterIndex, scenesFound: scenes.length })
    return { skipped: true }
  }

  const groupSources = await groupRollupSources(instanceOid, startSequence, endSequence, scenes, job.data.privateTo)
  const body = scenes
    .map((s, i) => `Scene ${i + 1}: ${s.summary_text}`)
    .join('\n\n')

  const summaryText = await callLLM({
    purpose: 'chapter_summary',
    model: AI_MODELS.sceneSummary,
    messages: [
      {
        role: 'system',
        content: `Weave these consecutive scene summaries into a single cohesive CHAPTER summary of 2-3 paragraphs. Preserve the through-line: key decisions, relationship shifts, promises made or broken, debts, threats, and major state changes across the whole span. Keep NSFW descriptors non-explicit (e.g. "an intimate scene occurred"). The chapter must be self-contained and understandable on its own.`,
      },
      { role: 'user', content: body },
    ],
    temperature: 0.3,
    maxTokens: 500,
  })

  const pineconeId = await embedSummary(
    instanceOid,
    'chapter',
    startSequence,
    endSequence,
    summaryText,
  )

  if (groupSources && !await groupEventsLive(groupSources)) {
    if (pineconeId) await vectorStore.deleteIds({ kind: 'sum', instanceId }, [pineconeId])
    throw new Error('Group summary source events changed')
  }
  const chapter = {
    _id: new ObjectId(),
    instance_id: instanceOid,
    chapter_index: chapterIndex,
    ...(groupSources && job.data.privateTo !== undefined ? { private_to: job.data.privateTo } : {}),
    event_range: { start_sequence: startSequence, end_sequence: endSequence },
    scene_summary_ids: scenes.map((s) => s._id),
    summary_text: summaryText,
    model_used: AI_MODELS.sceneSummary,
    tokens_consumed: 0,
    pinecone_id: pineconeId,
    status: 'active' as const,
    created_at: new Date(),
  }

  // Replace-on-range, mirroring scene summaries: a rebuild for the same span
  // supersedes the prior chapter row.
  await mongoColl.chapterSummaries().deleteMany({
    instance_id: instanceOid,
    ...audience,
    'event_range.start_sequence': startSequence,
    'event_range.end_sequence': endSequence,
  })
  await mongoColl.chapterSummaries().insertOne(chapter)
  if (groupSources && !await groupEventsLive(groupSources)) {
    await mongoColl.chapterSummaries().deleteOne({ _id: chapter._id })
    if (pineconeId) await vectorStore.deleteIds({ kind: 'sum', instanceId }, [pineconeId])
    throw new Error('Group summary source events changed')
  }

  log.info('chapter_summary.succeeded', {
    jobId: job.id,
    instanceId,
    chapterIndex,
    startSequence,
    endSequence,
    chapterId: chapter._id.toString(),
  })

  // A completed chapter may close out an arc's worth of chapters.
  await maybeQueueArc(instanceOid, job.data.privateTo)

  return { chapterId: chapter._id }
}

/** Enqueue an arc rollup when ARC_CHAPTER_BLOCK chapters accumulate beyond the
 *  last arc's coverage. One arc per chapter completion keeps cost flat. */
async function maybeQueueArc(instanceOid: ObjectId, thread?: string): Promise<void> {
  const audience = await rollupAudience(instanceOid, thread)
  const lastArc = await mongoColl.arcSummaries().findOne(
    { instance_id: instanceOid, ...audience },
    { sort: { 'event_range.end_sequence': -1 } },
  )
  const coveredThrough = lastArc?.event_range.end_sequence ?? 0

  const pending = await mongoColl.chapterSummaries()
    .find({
      instance_id: instanceOid,
      status: { $ne: 'stale' },
      'event_range.end_sequence': { $gt: coveredThrough },
      ...audience,
    })
    .sort({ 'event_range.end_sequence': 1 })
    .toArray()

  if (pending.length < ARC_CHAPTER_BLOCK) return

  const block = pending.slice(0, ARC_CHAPTER_BLOCK)
  const queue = getSceneSummaryQueue()
  await queue.add(
    'summarize',
    {
      kind: 'arc',
      ...(thread === undefined ? {} : { privateTo: thread }),
      instanceId: idString(instanceOid),
      arcIndex: (lastArc?.arc_index ?? 0) + 1,
      startSequence: block[0].event_range.start_sequence,
      endSequence: block[block.length - 1].event_range.end_sequence,
    },
    {
      jobId: `arc-summary-${idString(instanceOid)}-${thread === undefined ? '' : `${thread}-`}${block[0].event_range.start_sequence}-${block[block.length - 1].event_range.end_sequence}`,
      priority: 17,
      attempts: 5,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: QUEUE_RETENTION.sceneSummary.removeOnComplete,
      removeOnFail: QUEUE_RETENTION.sceneSummary.removeOnFail,
    },
  )
}

/** Compress a block of consecutive chapters into one arc, framed around the
 *  plot and relationship through-lines rather than a chronological recap. */
async function arcRollup(job: Job) {
  const { instanceId, arcIndex, startSequence, endSequence } = job.data
  const instanceOid = parseObjectId(instanceId)
  if (!(await liveInstanceExists(instanceOid))) {
    return { skipped: 'instance_deleted' }
  }

  const audience = await rollupAudience(instanceOid, job.data.privateTo)
  // Fetch child chapters by EVENT RANGE (robust to chapter rebuilds, which mint
  // new _ids), same as chapters fetch their scenes.
  const chapters = await mongoColl.chapterSummaries()
    .find({
      instance_id: instanceOid,
      status: { $ne: 'stale' },
      ...audience,
      'event_range.start_sequence': { $gte: startSequence },
      'event_range.end_sequence': { $lte: endSequence },
    })
    .sort({ 'event_range.start_sequence': 1 })
    .toArray()

  if (chapters.length < 2) {
    log.warn('arc_summary.skipped', { jobId: job.id, instanceId, arcIndex, chaptersFound: chapters.length })
    return { skipped: true }
  }

  const groupSources = await groupRollupSources(instanceOid, startSequence, endSequence, chapters, job.data.privateTo)
  const body = chapters
    .map((c, i) => `Chapter ${i + 1}: ${c.summary_text}`)
    .join('\n\n')

  const summaryText = await callLLM({
    purpose: 'arc_summary',
    model: AI_MODELS.sceneSummary,
    messages: [
      {
        role: 'system',
        content: `Distill these consecutive chapters into a single ARC summary of 2-3 paragraphs. Do NOT write a blow-by-blow recap. Instead trace the THROUGH-LINES: how the central plot moved, how key RELATIONSHIPS evolved (trust gained or broken, alliances, rivalries, intimacy), which promises/threats/questions opened and which paid off across the whole span, and the lasting changes to the world and the protagonist. Keep NSFW descriptors non-explicit. The arc must stand on its own as "what this stretch of the story was really about".`,
      },
      { role: 'user', content: body },
    ],
    temperature: 0.3,
    maxTokens: 600,
  })

  const pineconeId = await embedSummary(instanceOid, 'arc', startSequence, endSequence, summaryText)

  if (groupSources && !await groupEventsLive(groupSources)) {
    if (pineconeId) await vectorStore.deleteIds({ kind: 'sum', instanceId }, [pineconeId])
    throw new Error('Group summary source events changed')
  }
  const arc = {
    _id: new ObjectId(),
    instance_id: instanceOid,
    arc_index: arcIndex,
    ...(groupSources && job.data.privateTo !== undefined ? { private_to: job.data.privateTo } : {}),
    event_range: { start_sequence: startSequence, end_sequence: endSequence },
    chapter_summary_ids: chapters.map((c) => c._id),
    summary_text: summaryText,
    model_used: AI_MODELS.sceneSummary,
    tokens_consumed: 0,
    pinecone_id: pineconeId,
    status: 'active' as const,
    created_at: new Date(),
  }

  await mongoColl.arcSummaries().deleteMany({
    instance_id: instanceOid,
    ...audience,
    'event_range.start_sequence': startSequence,
    'event_range.end_sequence': endSequence,
  })
  await mongoColl.arcSummaries().insertOne(arc)
  if (groupSources && !await groupEventsLive(groupSources)) {
    await mongoColl.arcSummaries().deleteOne({ _id: arc._id })
    if (pineconeId) await vectorStore.deleteIds({ kind: 'sum', instanceId }, [pineconeId])
    throw new Error('Group summary source events changed')
  }

  log.info('arc_summary.succeeded', {
    jobId: job.id,
    instanceId,
    arcIndex,
    startSequence,
    endSequence,
    arcId: arc._id.toString(),
  })

  return { arcId: arc._id }
}
