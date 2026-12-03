import { callLLM, AI_MODELS } from '../ai'
import { decorateImagePrompt, scrubDeviceLeakage, VISUAL_CORE_MAX } from './image.service'
import { isValidStyleKey } from '../utils/narrative-styles'
import { HttpError } from '../utils/http-error'
import { draftLanguageRule, type ReplyLanguageEntry } from '../utils/reply-language'

/**
 * One-shot creation autofill. Drafts an ENTIRE world or character from a short
 * (optional) brief so the creator starts from a complete, editable draft instead
 * of a blank multi-step form. Uses the cheap/creative authoring model
 * (gemini-2.5-flash-lite by default) with JSON output. Everything it returns is
 * a suggestion the creator can freely edit before forging.
 */

/**
 * The drafted picture description. A creator using the app in another language
 * sees it alone, in that language; `finishImagePrompt` adds the style and
 * composition when the picture is made.
 */
export function draftImagePrompt(core: string, style: string, language?: ReplyLanguageEntry): string {
  if (!language) return decorateImagePrompt(core, style)
  const shown = scrubDeviceLeakage(core.replace(/^["']|["']$/g, ''))
  if (core.length < VISUAL_CORE_MAX) return shown
  // Cut at the limit, and now in plain sight: end on a whole sentence or word.
  const cut = shown.slice(0, VISUAL_CORE_MAX)
  return cut.match(/^[\s\S]*[.!?](?=\s|$)/)?.[0] ?? cut.replace(/\s+\S*$/, '')
}

/** Shared rules for the bare `visual` core (server wraps with decorateImagePrompt). */
const VISUAL_CORE_RULES = [
  'visual is a bare SUBJECT description ONLY — the server appends art style + safe 9:16 composition.',
  `Write ONE rich, detailed line (aim 250–${VISUAL_CORE_MAX} chars): concrete colors, materials, textures,`,
  'lighting direction, mood, and spatial depth. Single clear focal subject that fills most of the frame.',
  'FORBIDDEN in visual (these make the image model render a phone mockup or garbage UI):',
  'art-style words; quality adjectives (masterpiece, 8k, highly detailed, cinematic key art);',
  'composition jargon; phone, smartphone, device, screen, bezel, notch, status bar, mockup, frame,',
  'border, UI, watermark, logo, text, "phone background", "phone wallpaper", "phone screen".',
].join(' ')

const VALID_STYLE_KEYS = [
  'default', 'modern_casual', 'anime', 'tsundere', 'romcom', 'flirty', 'noir',
  'slice_of_life', 'whimsical', 'epic_fantasy', 'grimdark',
  'yandere', 'dark_romance', 'shonen', 'cyberpunk', 'kdrama', 'cozy_comfort',
  'dark_academia', 'regency', 'horror', 'litrpg', 'chaotic_comedy',
]

/**
 * Per-field draft caps (characters). These MUST match the frontend field caps
 * exactly so a draft that re-seeds a capped TextField never exceeds the visible
 * counter. They sit at or below the storage caps in template.schema.ts and are
 * kept lean to keep the cacheable prompt prefix small (healthy TTFT).
 */
const DRAFT = {
  // world
  title: 60,
  description: 400,
  seedPrompt: 1500,
  globalLore: 2500,
  openingLine: 400,
  visualCore: VISUAL_CORE_MAX,
  statName: 32,
  statDesc: 120,
  flagName: 32,
  flagDesc: 120,
  sceneTag: 24,
  // character
  name: 60,
  tagline: 120,
  persona: 1500,
  greeting: 400,
  backstory: 2500,
  // shared
  styleNotes: 500,
} as const

export interface WorldDraft {
  title: string
  description: string
  seed_prompt: string
  global_lore: string
  narrative_style: string
  style_notes: string
  opening_line: string
  scene_tags: string[]
  stats: Array<{ name: string; default: number; min: number; max: number; description: string }>
  flags: Array<{ name: string; type: 'boolean' | 'integer' | 'string'; default: boolean | number | string; description: string }>
  image_prompt: string
}

export interface CharacterDraft {
  name: string
  tagline: string
  persona: string
  greeting: string
  backstory: string
  narrative_style: string
  style_notes: string
  image_prompt: string
}

interface AutofillInput {
  brief?: string
  isSentient: boolean
  isNsfwCapable: boolean
  narrativeStyle?: string
  /** The creator's app language; absent is English. */
  language?: ReplyLanguageEntry
}

// ── helpers ───────────────────────────────────────────────────────────────

/** Parse model output as JSON, tolerating code fences / surrounding prose. */
function parseJson(raw: string): Record<string, any> {
  let s = (raw || '').trim()
  // strip ```json … ``` fences if present
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()
  // fall back to the outermost {...}
  if (!s.startsWith('{')) {
    const a = s.indexOf('{')
    const b = s.lastIndexOf('}')
    if (a >= 0 && b > a) s = s.slice(a, b + 1)
  }
  try {
    return JSON.parse(s)
  } catch {
    throw new HttpError(502, 'The author returned an unreadable draft. Please try again.')
  }
}

const str = (v: any, max: number, fallback = ''): string => {
  const out = typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim()
  return (out || fallback).slice(0, max)
}

const num = (v: any, fallback: number): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

function cleanStyle(v: any, fallback = ''): string {
  const k = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return k && isValidStyleKey(k) ? k : fallback
}

function cleanTags(v: any): string[] {
  if (!Array.isArray(v)) return []
  return v
    .map((t) => String(t).trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, ''))
    .filter((t) => t.length > 0 && t.length <= DRAFT.sceneTag)
    .slice(0, 8)
}

function cleanStats(v: any): WorldDraft['stats'] {
  const arr = Array.isArray(v) ? v : []
  const out = arr
    .map((s) => {
      const name = str(s?.name, DRAFT.statName)
      if (!name) return null
      const min = num(s?.min, 0)
      const max = num(s?.max, 100)
      const lo = Math.min(min, max)
      const hi = Math.max(min, max, lo + 1)
      const def = Math.max(lo, Math.min(hi, num(s?.default, Math.round((lo + hi) / 2))))
      return { name, default: def, min: lo, max: hi, description: str(s?.description, DRAFT.statDesc) }
    })
    .filter((s): s is WorldDraft['stats'][number] => s !== null)
    .slice(0, 6)
  // Worlds require at least one stat — guarantee a sensible default.
  if (out.length === 0) {
    out.push({ name: 'Resolve', default: 50, min: 0, max: 100, description: 'Inner strength and determination.' })
  }
  return out
}

function cleanFlags(v: any): WorldDraft['flags'] {
  const arr = Array.isArray(v) ? v : []
  return arr
    .map((f) => {
      const name = str(f?.name, DRAFT.flagName)
      if (!name) return null
      let type: 'boolean' | 'integer' | 'string' = 'boolean'
      if (f?.type === 'integer' || f?.type === 'string') type = f.type
      let def: boolean | number | string
      if (type === 'integer') def = Math.round(num(f?.default, 0))
      else if (type === 'string') def = str(f?.default, 80)
      else def = Boolean(f?.default)
      return { name, type, default: def, description: str(f?.description, DRAFT.flagDesc) }
    })
    .filter((f): f is WorldDraft['flags'][number] => f !== null)
    .slice(0, 4)
}

function styleGuidance(isNsfw: boolean): string {
  return [
    'Pick the narrative_style key that best fits the concept from this exact set:',
    `${VALID_STYLE_KEYS.join(', ')}.`,
    isNsfw
      ? 'Mature themes are permitted; you may lean flirty/romantic where it fits, but keep the draft itself non-explicit.'
      : 'Keep everything strictly safe-for-work.',
  ].join(' ')
}

// ── world ───────────────────────────────────────────────────────────────

export const autofillService = {
  async autofillWorld(input: AutofillInput): Promise<WorldDraft> {
    const lockedStyle = cleanStyle(input.narrativeStyle)
    const kind = input.isSentient
      ? 'a CONSCIOUS world — it has its own AI persona that thinks, feels and speaks AS a character inside the story'
      : 'a GAME-MASTER world — the AI is a neutral narrator orchestrating events while the player acts freely'

    const system = [
      `You are a world-design assistant for an immersive AI roleplay app. Draft ${kind}.`,
      'Return ONLY a JSON object (no markdown, no prose) with EXACTLY these keys:',
      '{',
      `"title": short evocative world name, 2-5 words (max ${DRAFT.title} chars),`,
      `"description": one compelling paragraph, 2-3 sentences shown in the browser (max ${DRAFT.description} chars),`,
      `"seed_prompt": the core system premise the AI runs on — who/what the world is, its central situation, what the player does, 3-6 sentences, second person where natural (max ${DRAFT.seedPrompt} chars),`,
      `"global_lore": key facts, factions, places, rules, history the AI must always know, one rich paragraph (max ${DRAFT.globalLore} chars),`,
      '"narrative_style": one key from the allowed set,',
      `"style_notes": one short sentence of extra voice guidance, may be empty string (max ${DRAFT.styleNotes} chars),`,
      `"opening_line": the very first line the world says to open the scene, immersive and in-voice (max ${DRAFT.openingLine} chars),`,
      `"scene_tags": 3-6 short lowercase_snake tags describing settings/moods (each max ${DRAFT.sceneTag} chars),`,
      `"stats": 3-5 player attributes, each {name (max ${DRAFT.statName} chars), default(0-100), min, max, description (max ${DRAFT.statDesc} chars)},`,
      `"flags": 0-3 world state flags, each {name (max ${DRAFT.flagName} chars), type("boolean"|"integer"|"string"), default, description (max ${DRAFT.flagDesc} chars)},`,
      `"visual": ONE rich establishing-scene line — focal place/object, materials, colors, lighting, atmosphere, depth (max ${DRAFT.visualCore} chars)`,
      '}',
      VISUAL_CORE_RULES,
      'World visual example (match this density — invent a NEW scene for THIS world, do not copy):',
      '"A long polished mahogany dining table in a dimly lit high-ceilinged room, warm chandelier light glinting off untouched silverware and crystal glasses, one empty high-backed chair pushed slightly back as if someone just left, deep shadows pooling in the corners and under the folded tablecloth"',
      lockedStyle
        ? `The narrative_style MUST be "${lockedStyle}" (the creator locked it).`
        : styleGuidance(input.isNsfwCapable),
      'Stay within every field\'s character limit — be vivid but concise; do not pad to fill space.',
      'Make it vivid, specific, and genuinely fun to play — avoid generic medieval filler unless the brief asks for it.',
      ...draftLanguageRule(input.language, ['narrative_style']),
    ].join('\n')

    const user = input.brief?.trim()
      ? `Creator's brief: ${input.brief.trim().slice(0, 1500)}`
      : 'No brief given — invent something fresh, original and immediately engaging.'

    const raw = await callLLM({
      model: AI_MODELS.authoring,
      temperature: 0.9,
      maxTokens: 2000,
      responseFormat: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    })

    const j = parseJson(raw)
    const style = lockedStyle || cleanStyle(j.narrative_style)
    return {
      title: str(j.title, DRAFT.title, 'Untitled World'),
      description: str(j.description, DRAFT.description),
      seed_prompt: str(j.seed_prompt, DRAFT.seedPrompt),
      global_lore: str(j.global_lore, DRAFT.globalLore),
      narrative_style: style,
      style_notes: str(j.style_notes, DRAFT.styleNotes),
      opening_line: str(j.opening_line, DRAFT.openingLine),
      scene_tags: cleanTags(j.scene_tags),
      stats: cleanStats(j.stats),
      flags: cleanFlags(j.flags),
      image_prompt: draftImagePrompt(str(j.visual, DRAFT.visualCore, str(j.title, DRAFT.title)), style, input.language),
    }
  },

  async autofillCharacter(input: AutofillInput): Promise<CharacterDraft> {
    const lockedStyle = cleanStyle(input.narrativeStyle)
    const system = [
      'You design vivid, talkable AI roleplay characters. Draft ONE character the user will chat with.',
      'Return ONLY a JSON object (no markdown, no prose) with EXACTLY these keys:',
      '{',
      `"name": the character's name (max ${DRAFT.name} chars),`,
      `"tagline": one short line capturing who they are at a glance (max ${DRAFT.tagline} chars),`,
      `"persona": how they think, talk, and treat the user — mood, quirks, speech patterns, relationship dynamic, one rich paragraph, second person to the user where natural (max ${DRAFT.persona} chars),`,
      `"greeting": the first thing they say when the chat opens, in their voice (max ${DRAFT.greeting} chars),`,
      `"backstory": their past, world, and relationships the AI should always know, one paragraph (max ${DRAFT.backstory} chars),`,
      '"narrative_style": one key from the allowed set,',
      `"style_notes": one short sentence of extra voice guidance, may be empty string (max ${DRAFT.styleNotes} chars),`,
      `"visual": ONE rich portrait line — face, eyes, hair, build, clothing colors/materials, expression, pose, setting, lighting (max ${DRAFT.visualCore} chars)`,
      '}',
      VISUAL_CORE_RULES,
      'Character visual example (match this density — invent a NEW look for THIS character, do not copy):',
      '"Young woman with sharp cat-like amber eyes and a perpetual half-lidded glare, glossy black hair in a messy short ponytail with loose strands across her cheek, slim build in an oversized charcoal hoodie and ripped dark jeans, white high-top sneakers scuffed at the toe, standing in a rain-wet neon-lit campus courtyard at night with pink and teal reflections on the pavement, hands shoved in her pockets, slight pout"',
      lockedStyle
        ? `The narrative_style MUST be "${lockedStyle}" (the creator locked it).`
        : styleGuidance(input.isNsfwCapable),
      'Stay within every field\'s character limit — be vivid but concise; do not pad to fill space.',
      'Give them a distinct, memorable voice — not a generic assistant.',
      ...draftLanguageRule(input.language, ['narrative_style']),
    ].join('\n')

    const user = input.brief?.trim()
      ? `Creator's brief: ${input.brief.trim().slice(0, 1500)}`
      : 'No brief given — invent a fresh, original, immediately engaging character.'

    const raw = await callLLM({
      model: AI_MODELS.authoring,
      temperature: 0.9,
      maxTokens: 1500,
      responseFormat: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    })

    const j = parseJson(raw)
    const style = lockedStyle || cleanStyle(j.narrative_style)
    return {
      name: str(j.name, DRAFT.name, 'Unnamed'),
      tagline: str(j.tagline, DRAFT.tagline),
      persona: str(j.persona, DRAFT.persona),
      greeting: str(j.greeting, DRAFT.greeting),
      backstory: str(j.backstory, DRAFT.backstory),
      narrative_style: style,
      style_notes: str(j.style_notes, DRAFT.styleNotes),
      image_prompt: draftImagePrompt(str(j.visual, DRAFT.visualCore, str(j.name, DRAFT.name)), style, input.language),
    }
  },
}
