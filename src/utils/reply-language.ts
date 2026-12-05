import { env } from '../config/env'

/**
 * The only place that knows what a reply language is.
 *
 * English is never stored: absent means English. A code that is off or unknown
 * behaves as English everywhere, including on saves that already carry it.
 */
export interface ReplyLanguageEntry {
  /** Stored on the save and exchanged with the app. */
  code: string
  /** Name handed to the model in the rule ("write in Brazilian Portuguese"). */
  name: string
  /** Name shown to the player in the Story language row. */
  label: string
  /**
   * Authored instruction for the variety of the language, e.g. Latin American
   * Spanish. Only ever given to a model that writes; never used to judge text,
   * so a player's own Spain Spanish is still read as Spanish.
   */
  variety?: string
  /** Authored form every native choice label uses, e.g. the "tú" imperative. */
  choiceLabelForm?: string
  /** Authored opening of a bond hint's draft, with the exact `{name}`
   *  placeholder, in this language; the model never writes it. */
  hintFrame?: string
}

/** English is offered to the player but never stored on a save. */
export const ENGLISH_REPLY_LANGUAGE = { code: 'en', label: 'English' } as const

const REGISTRY: readonly ReplyLanguageEntry[] = [
  {
    code: 'pt',
    name: 'Brazilian Portuguese',
    label: 'Português',
    variety: 'Brazilian Portuguese: address the player as "você", never "tu" or its verb forms',
    choiceLabelForm: 'the "você" imperative, e.g. "Pegue a mão dela"',
    hintFrame: '*Eu me viro para {name}.*',
  },
  {
    code: 'es',
    name: 'Spanish',
    label: 'Español',
    variety: 'Latin American Spanish: "ustedes" for the plural, never "vosotros" or its verb forms',
    choiceLabelForm: 'the informal "tú" imperative, e.g. "Toma su mano", "Pregúntale por el bento"',
    hintFrame: '*Me vuelvo hacia {name}.*',
  },
]

/**
 * The rule a creation draft carries when the creator's app is in this language.
 * English adds nothing, so its prompts stay byte for byte as they were.
 * `english` names the fields the server or the painter reads, never a person.
 */
export function draftLanguageRule(entry: ReplyLanguageEntry | undefined, english: readonly string[] = []): string[] {
  if (!entry) return []
  return [
    `LANGUAGE: write every value a person reads in ${entry.name}, whatever language the form is in.${entry.variety ? ` Use ${entry.variety}.` : ''} Names the form gives you stay exactly as written, and the JSON keys stay as given.${english.length ? ` Keep ${english.map((field) => `"${field}"`).join(' and ')} in English.` : ''}`,
  ]
}

export function enabledReplyLanguages(
  enabledCodes: readonly string[] = env.REPLY_LANGUAGES || [],
): ReplyLanguageEntry[] {
  const enabled = new Set(enabledCodes)
  return REGISTRY.filter((entry) => enabled.has(entry.code))
}

/** The registry entry for an effective code, or undefined for English/off/unknown. */
export function effectiveReplyLanguage(
  code?: string | null,
  enabledCodes: readonly string[] = env.REPLY_LANGUAGES || [],
): ReplyLanguageEntry | undefined {
  if (!code || code === ENGLISH_REPLY_LANGUAGE.code) return undefined
  return enabledReplyLanguages(enabledCodes).find((entry) => entry.code === code)
}

/**
 * The languages a group chat may use: enabled for solo (`REPLY_LANGUAGES`) AND
 * for groups (`GROUP_REPLY_LANGUAGES`). This is the only read of the group
 * switch; a group save in any other language behaves as English everywhere.
 */
export function enabledGroupReplyLanguages(
  groupCodes: readonly string[] = env.GROUP_REPLY_LANGUAGES || [],
  enabledCodes: readonly string[] = env.REPLY_LANGUAGES || [],
): ReplyLanguageEntry[] {
  const group = new Set(groupCodes)
  return enabledReplyLanguages(enabledCodes).filter((entry) => group.has(entry.code))
}

/**
 * The one place a group chat's language is decided. Undefined means English:
 * no rule, no detection, no witness, no translated openings, no app row.
 */
export function effectiveGroupReplyLanguage(
  instance?: { reply_language?: string | null } | null,
  groupCodes?: readonly string[],
  enabledCodes?: readonly string[],
): ReplyLanguageEntry | undefined {
  const code = instance?.reply_language
  if (!code || code === ENGLISH_REPLY_LANGUAGE.code) return undefined
  return enabledGroupReplyLanguages(groupCodes, enabledCodes).find((entry) => entry.code === code)
}

/**
 * A save starts in the player's chosen language, else the language a save of
 * theirs last settled in by writing, else English. An explicit `en` setting
 * beats the written memory and yields no code. The phone's language is never
 * read.
 */
export function startingLanguage(params: {
  preference?: string | null
  written?: string | null
  enabledCodes?: readonly string[]
}): string | undefined {
  const enabledCodes = params.enabledCodes ?? env.REPLY_LANGUAGES ?? []
  const preference =
    typeof params.preference === 'string' ? params.preference.trim() : ''
  if (preference) return effectiveReplyLanguage(preference, enabledCodes)?.code
  const written = typeof params.written === 'string' ? params.written.trim() : ''
  if (written) return effectiveReplyLanguage(written, enabledCodes)?.code
  return undefined
}

/**
 * The one narrator instruction. It must be the last system message before the
 * user turn and is only sent for a non-English save. An entry authored without
 * a `variety` produces exactly the text it produced before that field existed.
 * `pov` adds a point-of-view sentence for a non-sentient save; absent, the text
 * is unchanged.
 */
export function replyLanguageRule(entry: ReplyLanguageEntry, pov?: 'first' | 'third'): string {
  const variety = entry.variety ? ` Use ${entry.variety}.` : ''
  const povRule = pov
    ? pov === 'first'
      ? ` POINT OF VIEW still holds in ${entry.name}: the protagonist's own actions take first-person forms.`
      : ` POINT OF VIEW still holds in ${entry.name}: the protagonist's actions take third-person forms, never first- or second-person ones, even where ${entry.name} drops the pronoun.`
    : ''
  return `REPLY LANGUAGE (hard rule, overrides everything above about which language to write in): write the ENTIRE reply in ${entry.name}: every line of narration, dialogue and attribution. No English sentence anywhere.${variety} Keep the names of people and places exactly as given. The format is unchanged: dialogue in double quotes, every other visible word in single-asterisk italics.${povRule}`
}

/**
 * The one instruction every group writer gets, as the last paragraph of its
 * dynamic message, so the cached static prompt stays byte-identical. It names
 * the chat's language and, when the registry authors one, its variety; the heat
 * and adult rules still apply. An entry without a `variety` gives the text it
 * gave before the field existed.
 */
export function groupReplyLanguageRule(entry: ReplyLanguageEntry): string {
  const variety = entry.variety ? ` Use ${entry.variety}.` : ''
  return `REPLY LANGUAGE (hard rule): write every message in ${entry.name}, the way people really text in ${entry.name}.${variety} The example lines above show each person's voice, not the language. Keep every person's and place's name exactly as given, and keep the "Name: message" format; the name before the colon is never translated.`
}

/**
 * The authored writing style for a model-facing language name. The extractor's
 * `choiceLanguage` carries only the name (it is the registry name, by
 * definition), so the style is looked up here rather than threaded through every
 * caller; an unknown name yields none and the write prompts read as before.
 */
export function replyLanguageWriteStyle(name: string): Pick<ReplyLanguageEntry, 'variety' | 'choiceLabelForm'> {
  return REGISTRY.find((entry) => entry.name === name) ?? {}
}

/**
 * The enabled language most people speak where the player connects from, or
 * null. It only decides whether the app shows its one neutral note listing every
 * language (an English phone in Spain says nothing about Spanish); it never sets
 * a language and is never shown to the player.
 */
export function suggestedAppLanguage(
  country: string | null | undefined,
  enabledCodes: readonly string[] = env.REPLY_LANGUAGES || [],
): string | null {
  if (!country || !/^[A-Za-z]{2}$/.test(country)) return null
  const spoken = new Intl.Locale(`und-${country}`).maximize().language
  return effectiveReplyLanguage(spoken, enabledCodes)?.code ?? null
}

/** Story language row: empty hides it, otherwise English comes first. */
export function replyLanguageOptions(
  enabledCodes: readonly string[] = env.REPLY_LANGUAGES || [],
): Array<{ code: string; label: string }> {
  const enabled = enabledReplyLanguages(enabledCodes)
  if (enabled.length === 0) return []
  return [ENGLISH_REPLY_LANGUAGE, ...enabled.map(({ code, label }) => ({ code, label }))]
}

/**
 * The Story language fields the app reads on a load frame (`reply-language.md`
 * §10): the effective code (`'en'` when absent) and the offered list. One
 * helper, used by `getById` and the live-chat load frame alike, so the two can
 * never drift; the list is `replyLanguageOptions()`, never a second list.
 */
export function liveFrameLanguage(instance: { reply_language?: string | null }): {
  reply_language: string
  reply_languages: Array<{ code: string; label: string }>
} {
  return {
    reply_language: effectiveReplyLanguage(instance.reply_language)?.code ?? ENGLISH_REPLY_LANGUAGE.code,
    reply_languages: replyLanguageOptions(),
  }
}

/** A settings PATCH accepts `en` or an enabled code; everything else is invalid. */
export function isReplyLanguageSetting(
  value: unknown,
  enabledCodes: readonly string[] = env.REPLY_LANGUAGES || [],
): value is string {
  if (typeof value !== 'string') return false
  if (value === ENGLISH_REPLY_LANGUAGE.code) return true
  return enabledReplyLanguages(enabledCodes).some((entry) => entry.code === value)
}

interface ChatMessageLike {
  role: string
  content: string
}

/**
 * Replay splices its directive in before the user turn. The reply-language rule
 * must still be the LAST system message there, so it moves after the directive.
 */
export function spliceReplayDirective(
  messages: ChatMessageLike[],
  directive: string,
  entry?: ReplyLanguageEntry,
): ChatMessageLike[] {
  const last = messages[messages.length - 1]
  const head = messages.slice(0, -1)
  const rule = entry ? replyLanguageRule(entry) : null
  const headWithoutRule = rule
    ? head.filter((message) => !(message.role === 'system' && message.content === rule))
    : head
  return [
    ...headWithoutRule,
    { role: 'system', content: directive },
    ...(rule ? [{ role: 'system', content: rule }] : []),
    last,
  ]
}
