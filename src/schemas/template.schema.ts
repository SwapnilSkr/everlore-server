import { t } from 'elysia'
import { GENRES } from '../utils/genre'
import { NARRATIVE_STYLE_PRESETS } from '../utils/narrative-styles'

// Built from the one genre constant so a new shelf needs no second list.
const GenreLiterals = GENRES.map(({ key }) => t.Literal(key))
export const GenreSchema = t.Union(
  GenreLiterals as [typeof GenreLiterals[number], ...typeof GenreLiterals[number][]],
)

// Comma-separated narration voices. Built from the preset keys, which are all
// plain identifiers, so the pattern cannot be confused by regex metacharacters.
const Voice = `(?:${NARRATIVE_STYLE_PRESETS.map(({ key }) => key).join('|')})`
export const STYLE_LIST_PATTERN = `^${Voice}(?:,${Voice})*$`

const StatDefinition = t.Object({
  default: t.Number(),
  min: t.Number(),
  max: t.Number(),
  description: t.String(),
})

const FlagDefinition = t.Object({
  type: t.Union([t.Literal('boolean'), t.Literal('integer'), t.Literal('string')]),
  default: t.Any(),
  description: t.String(),
})

// ── Field length caps (characters) ──────────────────────────────────────────
// Single source of truth shared with the frontend field caps and the autofill
// clamps. Kept deliberately lean so the world/character static prompt prefix
// stays small and cacheable (healthy TTFT). Storage caps carry a little headroom
// above the per-field UI caps because character creation COMPOSES several fields
// (seed = "You are {name}. {tagline}.\n\n{persona}"; backstory -> global_lore;
// greeting -> opening_line), so the stored value can be a bit longer than any
// single field the creator typed.
export const FIELD_LIMITS = {
  title: 80, // UI cap 60 (name/world name) + headroom
  description: 600, // UI cap 400 (world) / 120 (tagline) + headroom
  seedPrompt: 2500, // UI cap 1500 (world seed / character persona) + composition headroom
  globalLore: 3000, // UI cap 2500 (lore / backstory) + headroom
  openingLine: 600, // UI cap 400 (opening / greeting) + headroom
  styleNotes: 500,
  imagePrompt: 1400, // decorated prompt (visual core ≤500 + style/composition suffix)
  protagonistName: 80,
  protagonistText: 400,
} as const

export const CreateTemplateBody = t.Object({
  title: t.String({ minLength: 1, maxLength: FIELD_LIMITS.title }),
  description: t.String({ minLength: 1, maxLength: FIELD_LIMITS.description }),
  kind: t.Optional(t.Union([t.Literal('world'), t.Literal('character'), t.Literal('group')])),
  genre: t.Optional(GenreSchema),
  is_sentient: t.Boolean(),
  is_nsfw_capable: t.Boolean(),
  seed_prompt: t.String({ minLength: 10, maxLength: FIELD_LIMITS.seedPrompt }),
  global_lore: t.String({ maxLength: FIELD_LIMITS.globalLore }),
  narrative_style: t.Optional(t.String({ maxLength: 50 })),
  style_notes: t.Optional(t.String({ maxLength: FIELD_LIMITS.styleNotes })),
  image_url: t.Optional(t.String({ maxLength: 600 })),
  image_prompt: t.Optional(t.String({ maxLength: FIELD_LIMITS.imagePrompt })),
  opening_line: t.Optional(t.String({ maxLength: FIELD_LIMITS.openingLine })),
  topics: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 1000 }), { minItems: 1, maxItems: 100 })),
  opening_lines: t.Optional(t.Array(t.Object({ name: t.String({ minLength: 1, maxLength: 80 }), text: t.String({ minLength: 1, maxLength: 1000 }) }), { minItems: 1, maxItems: 30 })),
  seed_cast: t.Optional(t.Array(t.Object({
    name: t.String({ minLength: 1, maxLength: 80 }),
    role: t.Optional(t.String({ maxLength: 400 })),
    persona: t.Optional(t.String({ maxLength: 2500 })),
    appearance: t.Optional(t.String({ maxLength: 1000 })),
    aliases: t.Optional(t.Array(t.String({ maxLength: 80 }))),
    immutable_facts: t.Optional(t.Array(t.String({ maxLength: 1000 }))),
    // Written lines the draft mints and the owner edits; validateGroup judges
    // their content, this only keeps them through the route.
    identity_kind: t.Optional(t.String({ maxLength: 40 })),
    first_texts: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 300 }), { minItems: 3, maxItems: 3 })),
    statuses: t.Optional(t.Object({
      morning: t.Optional(t.String({ minLength: 1, maxLength: 300 })),
      afternoon: t.Optional(t.String({ minLength: 1, maxLength: 300 })),
      evening: t.Optional(t.String({ minLength: 1, maxLength: 300 })),
      night: t.Optional(t.String({ minLength: 1, maxLength: 300 })),
    }, { additionalProperties: false })),
    group: t.Object({ age: t.Number({ minimum: 18 }), gender: t.Optional(t.Union([t.Literal('male'), t.Literal('female'), t.Literal('non_binary')])), talkativeness: t.Number({ minimum: 0, maximum: 1 }), speech: t.String({ minLength: 1, maxLength: 2000 }), wants: t.String({ minLength: 1, maxLength: 2500 }), start_bond: t.String({ minLength: 1 }), intimacy: t.Optional(t.String({ minLength: 1 })), voice: t.Optional(t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: 8 })) }, { additionalProperties: false }),
  }), { minItems: 2, maxItems: 6 })),
  protagonist: t.Optional(
    t.Object({
      name: t.String({ minLength: 1, maxLength: FIELD_LIMITS.protagonistName }),
      persona: t.Optional(t.String({ maxLength: FIELD_LIMITS.protagonistText })),
      appearance: t.Optional(t.String({ maxLength: FIELD_LIMITS.protagonistText })),
    }),
  ),
  // Optional: Character-kind templates may have zero stats. Worlds still require
  // at least one (enforced in templateService for kind 'world').
  base_stats_template: t.Optional(t.Record(t.String(), StatDefinition)),
  flag_definitions: t.Optional(t.Record(t.String(), FlagDefinition)),
  scene_tags: t.Optional(t.Array(t.String({ maxLength: 24 }), { maxItems: 8 })),
  model_preferences: t.Optional(t.Object({
    logic: t.Optional(t.String()),
    narration_nsfw: t.Optional(t.String()),
    narration_sfw: t.Optional(t.String()),
    summary: t.Optional(t.String()),
  })),
  max_context_memories: t.Optional(t.Number({ minimum: 5, maximum: 50 })),
  max_lore_results: t.Optional(t.Number({ minimum: 3, maximum: 20 })),
})

export const UpdateTemplateBody = t.Partial(CreateTemplateBody)

export const PublishTemplateBody = t.Object({
  visibility: t.Optional(t.Union([t.Literal('private'), t.Literal('public')])),
})

export const GenerateImageBody = t.Object({
  prompt: t.String({ minLength: 4, maxLength: FIELD_LIMITS.imagePrompt }),
  narrative_style: t.Optional(t.String({ maxLength: 40 })),
})

/** Image bytes are validated again from their decoded content server-side. */
export const UploadImageBody = t.Object({
  image: t.File({ maxSize: '15m' }),
})

export const AutofillBody = t.Object({
  target: t.Union([t.Literal('world'), t.Literal('character')]),
  brief: t.Optional(t.String({ maxLength: 1500 })),
  is_sentient: t.Optional(t.Boolean()),
  is_nsfw_capable: t.Optional(t.Boolean()),
  narrative_style: t.Optional(t.String({ maxLength: 50 })),
})

// One person on the create-a-group form. Only what the player types: the server
// mints the rest of the cast member from the drafted words.
export const GroupDraftPerson = t.Object({
  name: t.String({ minLength: 1, maxLength: 40 }),
  age: t.Integer({ minimum: 18, maximum: 99 }),
  look: t.String({ minLength: 1, maxLength: 300 }),
  personality: t.String({ minLength: 1, maxLength: 400 }),
  knows_player: t.String({ minLength: 1, maxLength: 200 }),
  closeness: t.Union([
    t.Literal('acquaintance'),
    t.Literal('friend'),
    t.Literal('unrequited_attraction'),
    t.Literal('rival'),
  ]),
}, { additionalProperties: false })

export const GroupDraftBody = t.Object({
  title: t.String({ minLength: 1, maxLength: 60 }),
  setting: t.String({ minLength: 1, maxLength: 300 }),
  adult: t.Boolean(),
  people: t.Array(GroupDraftPerson, { minItems: 2, maxItems: 6 }),
}, { additionalProperties: false })

export const TemplateQueryParams = t.Object({
  page: t.Optional(t.Numeric()),
  limit: t.Optional(t.Numeric()),
  search: t.Optional(t.String()),
  kind: t.Optional(t.Union([t.Literal('world'), t.Literal('character'), t.Literal('group')])),
  genre: t.Optional(GenreSchema),
  styles: t.Optional(t.String({ pattern: STYLE_LIST_PATTERN })),
  sort: t.Optional(t.Union([t.Literal('foryou'), t.Literal('new')])),
})

export const MyTemplateQueryParams = t.Object({
  page: t.Optional(t.Numeric({ minimum: 1 })),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 50 })),
  search: t.Optional(t.String({ maxLength: 100 })),
  // "Your groups" asks for them; without it the creator's list leaves groups out.
  kind: t.Optional(t.Literal('group')),
})
