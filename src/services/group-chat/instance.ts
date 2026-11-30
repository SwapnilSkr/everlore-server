import { seedGroupBonds } from './bonds'
import { ObjectId } from 'mongodb'
import { mongoColl } from '../../config/mongo'
import { getRedisClient } from '../../config/redis'
import type { WorldInstanceDoc } from '../../models/world-instance.model'
import type { WorldTemplateDoc } from '../../models/world-template.model'
import type { WorldEventDoc } from '../../models/world-event.model'
import { buildGroupStatic } from './prompt'
import { timeLines } from './lines'
import type { GroupLine, GroupMember, NamedLine } from './types'
import { generationLockKey } from '../../utils/generation-lock'
import { log } from '../../utils/logger'
import { idString } from '../../utils/mongo-id'
import { effectiveGroupReplyLanguage, type ReplyLanguageEntry } from '../../utils/reply-language'
import type { GroupWitness } from '../../utils/witness'
import {
  authoredItemKey,
  memberGender,
  runAuthoredBackground,
  translateAuthoredItems,
  translateGroupAuthored,
} from './authored-language'

export interface GroupContext {
  static_prompt: string
  player: string
  topics: string[]
  opening_lines: NamedLine[]
}

export async function loadGroupMembers(instance: WorldInstanceDoc): Promise<GroupMember[]> {
  const cards = await mongoColl.characters().find({ instance_id: instance._id }).toArray()
  return (instance.seed_cast_snapshot || []).map(member => {
    const card = cards.find(card => card.canonical_name.toLowerCase() === member.name.toLowerCase())
    if (!card || !member.group) throw new Error('The group is still getting ready. Try again in a moment.')
    return { id: idString(card._id), name: member.name, role: member.role, persona: member.persona, group: member.group, relationship: card.relationship,
      ...(member.first_texts?.length ? { first_texts: member.first_texts } : {}), ...(member.statuses ? { statuses: member.statuses } : {}) }
  })
}

/** A group's opening in the chat's language, and the witness a seed event gets. */
export interface GroupOpeningShown {
  /** The authored lines, exactly as the template holds them (English). */
  authored: NamedLine[]
  /** What the chat shows: the authored lines themselves for an English chat. */
  shown: NamedLine[]
  /** The seed event's witness fields: `witness`, `witness_status` or neither. */
  witnessFields: { witness?: GroupWitness; witness_status?: 'failed' }
}

/**
 * The ONE builder of a group's shown opening lines and their witness (§8), used
 * by create, reset and a language change so the three can never drift. One batch
 * call for every line; a line whose translation fails stays as authored. Names
 * are never translated. English makes no call and is byte for byte what the
 * template holds.
 *
 * The witness is the authored English when at least one line changed, and
 * `witness_status: 'failed'` when every line failed (nothing is copied then,
 * because the player reads the authored text too).
 */
export async function groupOpeningShown(
  authored: NamedLine[],
  members: GroupMember[],
  entry: ReplyLanguageEntry | null | undefined,
): Promise<GroupOpeningShown> {
  if (!entry) return { authored, shown: authored, witnessFields: {} }
  const people = authored.map(line => line.name)
  // A line a member speaks carries that member's authored gender (§8): the same
  // English line spoken by a woman and by a man is two items, two keys and two
  // renderings. A line by nobody in the cast carries no gender, exactly as before.
  const items = authored.map(line => {
    const gender = memberGender(members.find(member => member.name === line.name))
    return gender ? { text: line.text, gender } : { text: line.text }
  })
  const translated = await translateAuthoredItems({ entry, items, people })
  const shown = authored.map((line, index) => ({ ...line, text: translated.get(authoredItemKey(items[index])) ?? line.text }))
  if (shown.every((line, index) => line.text === authored[index].text)) {
    return {
      authored, shown,
      witnessFields: authored.length && shown.length ? { witness_status: 'failed' } : {},
    }
  }
  return {
    authored, shown,
    witnessFields: {
      witness: {
        lang: entry.code,
        player_input: '',
        lines: authored.map(line => ({ character_id: members.find(member => member.name === line.name)!.id, text: line.text })),
      },
    },
  }
}

export async function seedGroupOpening(instance: WorldInstanceDoc, template: WorldTemplateDoc, player: string) {
  await seedGroupBonds(instance)
  const members = await loadGroupMembers(instance)
  if (members.some(member => member.name.toLowerCase() === player.toLowerCase())) {
    let suffix = 0
    do { player = `Player${suffix ? ` ${suffix}` : ''}`; suffix++ }
    while (members.some(member => member.name.toLowerCase() === player.toLowerCase()))
  }
  const now = new Date()
  const group_state = { curated_through_sequence: 1, summarized_through_sequence: 1, silent_for: Object.fromEntries(members.map(member => [member.id, 0])), unprompted_since_player: 0, topics_used: 0 }
  // The authored lines, as the template holds them. The seed event's witness is
  // this exact text (the authored side); the shown side is translated below.
  const authoredLines = authoredOpeningLines(template, members)
  const entry = effectiveGroupReplyLanguage(instance)
  // §8: only the opening blocks creation. Its translation is awaited inside the
  // 8 s budget (a failure leaves the authored line); the description and the
  // member roles/statuses are filled in the background below, so a miss on the
  // first load simply serves English. The shown lines and the witness come from
  // one builder, shared with a language change (§8).
  const opening = await groupOpeningShown(authoredLines, members, entry)
  // An English chat (or one whose group language is off) keeps an existing
  // `group_context` whole, exactly as before: its own opening lines are what the
  // seed event and the `lines` block show. Only a non-English chat swaps in the
  // translated opening lines.
  const group_context: GroupContext = instance.group_context
    ? (entry ? { ...instance.group_context, opening_lines: opening.shown } : instance.group_context)
    : {
      static_prompt: buildGroupStatic({ ...template, members, player }), player,
      topics: [...template.topics!], opening_lines: opening.shown,
    }
  if (entry) {
    const fill = translateGroupAuthored({
      entry,
      description: template.description,
      seedCast: (instance.seed_cast_snapshot || []).map(member => ({
        name: member.name, role: member.role, statuses: member.statuses, first_texts: member.first_texts,
      })),
    })
    runAuthoredBackground(fill)
  }
  const lines = timeLines(group_context.opening_lines, members, now)
  const data: WorldEventDoc['data'] = { player_input: '', ai_response: group_context.opening_lines.map(line => `${line.name}: ${line.text}`).join('\n'),
    lines, group_state_after: group_state, state_mutations: {}, flag_mutations: {}, model_used: 'seed', tokens_in: 0, tokens_out: 0 }
  Object.assign(data, opening.witnessFields)
  const event: WorldEventDoc = {
    _id: new ObjectId(), instance_id: instance._id, player_id: instance.player_id,
    sequence: 1, type: 'narration', scene_tag: 'dialogue', is_user_edited: false, edit_history: [], created_at: now,
    data,
  }
  await mongoColl.events().updateOne({ instance_id: instance._id, sequence: 1 }, { $setOnInsert: event }, { upsert: true })
  await mongoColl.worldInstances().updateOne({ _id: instance._id }, { $set: { group_state, group_context, 'meta.total_events': 1 } })
  instance.group_state = group_state
  instance.group_context = group_context
  instance.meta.total_events = 1
}

/** The lines the template authored, named after the cast, exactly as the seed builds them. */
function authoredOpeningLines(template: WorldTemplateDoc, members: GroupMember[]): NamedLine[] {
  return (template.opening_lines ?? []).map(line => ({
    name: members.find(member => member.name.toLowerCase() === line.name.trim().toLowerCase())!.name,
    text: line.text,
  }))
}

/** The player-visible opening and the blocks it times, from one set of lines. */
function openingEventData(openingLines: NamedLine[], members: GroupMember[], now: Date): {
  ai_response: string
  lines: GroupLine[]
} {
  return {
    ai_response: openingLines.map(line => `${line.name}: ${line.text}`).join('\n'),
    lines: timeLines(openingLines, members, now),
  }
}

/**
 * §8: a language change while the chat is still on its opening shows that
 * opening in the new language — the server must rewrite it, because the app only
 * reloads the room afterwards. The seed event's `ai_response`, its `lines`
 * (re-timed) and `group_context.opening_lines` are rewritten together, with the
 * same witness the seed gives them (one builder, `groupOpeningShown`).
 *
 *  - `entry` present: the authored lines translated, a line that fails staying
 *    authored; the witness is the authored English once some line changed, a
 *    `witness_status: 'failed'` when every line failed.
 *  - `entry` absent (English, or the group switch off): the authored lines
 *    exactly as the template holds them, and `witness`/`witness_status` unset.
 *
 * Guarded like solo's `rewriteOpeningLanguage` (§6): skipped while a generation
 * holds the save's lock or a newer event exists (checked before the translation
 * and again after it), only the seed's own unedited opening is touched, and the
 * update is fenced on the instance, the player, sequence 1 and the old text.
 * Nothing changes on failure. Returns true only when the opening was actually
 * rewritten, never throws.
 */
export async function rewriteGroupOpeningLanguage(params: {
  instance: WorldInstanceDoc
  entry: ReplyLanguageEntry | null
}): Promise<boolean> {
  const { instance, entry } = params
  const iid = instance._id
  const pid = instance.player_id
  const lockKey = generationLockKey(idString(pid), idString(iid))
  const generationHoldsSave = async () => !!(await getRedisClient().get(lockKey))
  const hasNewerEvent = async () =>
    (await mongoColl.events().countDocuments({ instance_id: iid, player_id: pid, sequence: { $gt: 1 } })) > 0
  try {
    if (await generationHoldsSave()) return false
    const seed = await mongoColl.events().findOne({ instance_id: iid, player_id: pid, sequence: 1 })
    if (!seed || seed.data?.model_used !== 'seed' || seed.is_user_edited) return false
    if (await hasNewerEvent()) return false

    const template = await mongoColl.worldTemplates().findOne({ _id: instance.template_id })
    if (!template?.opening_lines?.length) return false
    const members = await loadGroupMembers(instance)
    const authored = authoredOpeningLines(template as WorldTemplateDoc, members)

    const opening = await groupOpeningShown(authored, members, entry)
    // Every line failed: the setting stands, the opening keeps the text it had
    // (solo's §6 rule — nothing changes on failure).
    if (entry && opening.witnessFields.witness_status === 'failed') return false
    // Nothing to rewrite: the event already shows this language, and its English
    // side already matches what this language's opening gets.
    const seedText = String(seed.data?.ai_response ?? '')
    const witness = seed.data?.witness as GroupWitness | undefined
    const shownText = (entry ? opening.shown : opening.authored).map(line => `${line.name}: ${line.text}`).join('\n')
    const witnessMatches = entry
      ? witness?.lang === opening.witnessFields.witness!.lang
      : !witness && !seed.data?.witness_status
    if (seedText === shownText && witnessMatches) return false

    // The translation takes seconds, and a first message may have been sent
    // during it. Look again, so that message's turn is never overtaken.
    if (await generationHoldsSave()) return false
    if (await hasNewerEvent()) return false

    const now = new Date()
    const { ai_response, lines } = openingEventData(opening.shown, members, now)
    const unset: Record<string, ''> = {}
    if (opening.witnessFields.witness) unset['data.witness_status'] = ''
    else if (opening.witnessFields.witness_status) unset['data.witness'] = ''
    else {
      unset['data.witness'] = ''
      unset['data.witness_status'] = ''
    }
    const result = await mongoColl.events().updateOne(
      { instance_id: iid, player_id: pid, sequence: 1, is_user_edited: { $ne: true }, 'data.ai_response': seedText },
      {
        $set: {
          'data.ai_response': ai_response,
          'data.lines': lines,
          ...(opening.witnessFields.witness ? { 'data.witness': opening.witnessFields.witness } : {}),
          ...(opening.witnessFields.witness_status ? { 'data.witness_status': opening.witnessFields.witness_status } : {}),
          updated_at: now,
        },
        $unset: unset,
      } as never,
    )
    if (result.matchedCount !== 1) return false
    await mongoColl.worldInstances().updateOne(
      { _id: iid, player_id: pid },
      { $set: { 'group_context.opening_lines': opening.shown } },
    )
    return true
  } catch (err) {
    log.warn('group_opening_language.rewrite_failed', { instanceId: idString(iid), error: (err as Error).message })
    return false
  }
}
