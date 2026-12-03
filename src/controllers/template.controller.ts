import { requireIdentity } from '../services/guest-policy'
import { rateLimit } from '../middleware/rate-limit'
import type { AuthUser } from '../middleware/auth'
import { templateService } from '../services/template.service'
import { deletionService } from '../services/deletion.service'
import { finishImagePrompt, imageService } from '../services/image.service'
import { autofillService } from '../services/autofill.service'
import type { Static } from '@sinclair/typebox'
import type { CreateTemplateBody, GroupDraftBody, UpdateTemplateBody } from '../schemas/template.schema'
import { HttpError } from '../utils/http-error'
import { BadIdError, idString } from '../utils/mongo-id'
import { billingService } from '../services/billing.service'
import { canForge } from '../utils/can-forge'
import { isWorldListed } from '../utils/world-review'
import { canReadTemplateAuthoring } from '../utils/template-public-projection'
import { publicGroupTemplate } from '../services/group-chat/public'
import { appLanguageEntry, localizeWorldTemplates, warmWorldLanguage } from '../services/world-language.service'
import { enabledReplyLanguages } from '../utils/reply-language'
import type { Genre } from '../utils/genre'

type CreateBody = Static<typeof CreateTemplateBody>
type GroupDraftPayload = Static<typeof GroupDraftBody>
type UpdateBody = Static<typeof UpdateTemplateBody>

export const templateController = {
  listPublished: async ({
    query,
    user,
    headers,
  }: {
    query: {
      page?: number
      limit?: number
      search?: string
      kind?: 'world' | 'character' | 'group'
      genre?: Genre
      styles?: string
      sort?: 'foryou' | 'new'
    }
    user: AuthUser | null
    headers: Record<string, string | undefined>
  }) => {
    const entry = appLanguageEntry(headers?.['x-app-language'])
    const result = await templateService.listPublished(
      Number(query.page) || 1,
      Number(query.limit) || 20,
      query.search,
      user?.id,
      {
        kind: query.kind,
        genre: query.genre,
        styles: query.styles ? query.styles.split(',') : undefined,
        sort: query.sort,
        searchLanguage: entry,
      },
    )
    const templates = result.templates.map(publicGroupTemplate)
    return {
      ...result,
      templates: entry
        ? await localizeWorldTemplates(templates, { entry, requesterId: user?.id, sources: result.templates })
        : templates,
    }
  },

  listGenres: async ({ user }: { user: AuthUser | null }) => {
    return templateService.listGenres(user?.id)
  },

  getById: async ({
    params,
    user,
    headers,
  }: {
    params: { id: string }
    user: AuthUser | null
    headers: Record<string, string | undefined>
  }) => {
    const template = await templateService.getById(params.id)
    if (!template) throw new HttpError(404, 'That world could not be found.')
    // A retired group is closed: the same answer as one that never existed.
    if (template.retired_at) throw new HttpError(404, 'That group could not be found.')

    const isOwner = Boolean(user && idString(template.creator_id) === user.id)

    if (!isOwner && !isWorldListed(template)) {
      throw new HttpError(404, 'That world could not be found.')
    }

    const entry = appLanguageEntry(headers?.['x-app-language'])
    if (template.kind !== 'group' && canReadTemplateAuthoring(template, user)) {
      // The authoring read only gains stat names; its own text goes back to the edit form.
      return entry ? (await localizeWorldTemplates([template], { entry, requesterId: user?.id, statsOnly: true }))[0] : template
    }
    const shown = publicGroupTemplate(template)
    return entry ? (await localizeWorldTemplates([shown], { entry, requesterId: user?.id, sources: [template] }))[0] : shown
  },

  // A group's owner reads it back with every field the edit form needs. An
  // unknown id, another player's group and an ordinary world all answer the
  // same 404, so the route never tells a caller which ids exist.
  groupAuthoring: async ({
    params,
    user,
  }: {
    params: { id: string }
    user: AuthUser | null
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    const notFound = () => new HttpError(404, 'That group could not be found.')
    let template
    try {
      template = await templateService.getById(params.id)
    } catch (error) {
      if (error instanceof BadIdError) throw notFound()
      throw error
    }
    if (!template || template.kind !== 'group' || template.retired_at || idString(template.creator_id) !== user.id) {
      throw notFound()
    }
    // Loaded lazily for the same reason as the draft and the face route: the
    // projection loads the media module with it, and audits that stub the env
    // import this controller.
    const { groupAuthoringView } = await import('../services/group-chat/authoring')
    return groupAuthoringView(template)
  },

  // Generate a preview image from a (creator-edited) prompt → returns CDN url.
  // Creator may call this repeatedly to re-roll until satisfied.
  generateImage: async ({
    user,
    body,
    headers,
  }: {
    user: AuthUser | null
    body: { prompt: string; narrative_style?: string }
    headers: Record<string, string | undefined>
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    if (!canForge(user)) {
      throw new HttpError(403, 'Forging needs a Premium or Creator membership.', { code: 'forge_needs_membership' })
    }
    const rl = await rateLimit(user.id, 'image_generate')
    if (!rl.allowed) {
      throw new HttpError(429, 'The portrait needs a moment. Try again shortly.', { code: 'try_shortly' })
    }
    const reservation = await billingService.reserve(
      user.id,
      'image_preview',
      headers['x-idempotency-key'] || crypto.randomUUID(),
    )
    try {
      return await imageService.generatePreview(
        appLanguageEntry(headers['x-app-language']) ? finishImagePrompt(body.prompt, body.narrative_style) : body.prompt,
      )
    } catch (error) {
      await billingService.release(user.id, reservation.reservation_id)
      throw error
    }
  },

  // Stores a creator-selected image using the same preview → durable-media
  // lifecycle as generated artwork. The image service validates its real bytes
  // and creates a compressed WebP derivative before it reaches object storage.
  uploadImage: async ({
    user,
    body,
  }: {
    user: AuthUser | null
    body: { image: File }
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    if (!canForge(user)) {
      throw new HttpError(403, 'Forging needs a Premium or Creator membership.', { code: 'forge_needs_membership' })
    }
    const rl = await rateLimit(user.id, 'image_upload')
    if (!rl.allowed) {
      throw new HttpError(429, 'Too many image uploads. Try again shortly.', { code: 'try_shortly' })
    }
    return imageService.uploadUserImage(body.image)
  },

  // One-shot creation autofill — drafts an entire world/character from a brief.
  autofill: async ({
    user,
    body,
    headers,
  }: {
    user: AuthUser | null
    body: {
      target: 'world' | 'character'
      brief?: string
      is_sentient?: boolean
      is_nsfw_capable?: boolean
      narrative_style?: string
    }
    headers: Record<string, string | undefined>
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    if (!canForge(user)) {
      throw new HttpError(403, 'Forging needs a Premium or Creator membership.', { code: 'forge_needs_membership' })
    }
    const rl = await rateLimit(user.id, 'autofill')
    if (!rl.allowed) {
      throw new HttpError(429, 'The draft needs a moment. Try again shortly.', { code: 'try_shortly' })
    }
    const opts = {
      brief: body.brief,
      isSentient: body.is_sentient ?? (body.target === 'character'),
      isNsfwCapable: body.is_nsfw_capable ?? false,
      narrativeStyle: body.narrative_style,
      language: appLanguageEntry(headers['x-app-language']),
    }
    const reservation = await billingService.reserve(
      user.id,
      body.target === 'character' ? 'character_autofill' : 'world_autofill',
      headers['x-idempotency-key'] || crypto.randomUUID(),
    )
    try {
      if (body.target === 'character') {
        return { target: 'character', draft: await autofillService.autofillCharacter(opts) }
      }
      return { target: 'world', draft: await autofillService.autofillWorld(opts) }
    } catch (error) {
      await billingService.release(user.id, reservation.reservation_id)
      throw error
    }
  },

  // Drafts a whole group from the create-a-group form. One call for the group,
  // then one per person. Ink is reserved per person before any model call and
  // released whole if the draft fails; nothing is written to the database.
  groupDraft: async ({
    user,
    body,
    headers,
  }: {
    user: AuthUser | null
    body: GroupDraftPayload
    headers: Record<string, string | undefined>
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    if (!canForge(user)) {
      throw new HttpError(403, 'Forging needs a Premium or Creator membership.', { code: 'forge_needs_membership' })
    }
    const names = new Set<string>()
    for (const person of body.people) {
      const name = person.name.trim().toLowerCase()
      if (names.has(name)) throw new HttpError(400, 'Each person needs a different name.', { code: 'names_must_differ' })
      names.add(name)
    }
    const rl = await rateLimit(user.id, 'group_draft')
    if (!rl.allowed) {
      throw new HttpError(429, 'The draft needs a moment. Try again shortly.', { code: 'try_shortly' })
    }
    const key = headers['x-idempotency-key'] || crypto.randomUUID()
    const reservations: Array<string | null> = []
    try {
      for (let index = 0; index < body.people.length; index++) {
        const reservation = await billingService.reserve(
          user.id,
          'group_draft_person',
          `${key}:${index}`,
        )
        reservations.push(reservation.reservation_id)
      }
    } catch (error) {
      for (const reservation of reservations) await billingService.release(user.id, reservation)
      throw error
    }
    try {
      // Loaded lazily: audits that stub `src/ai` or the env load this controller.
      const { draftGroup } = await import('../services/group-chat/draft')
      return { draft: await draftGroup({ ...body, language: appLanguageEntry(headers['x-app-language']) }, user.id) }
    } catch (error) {
      for (const reservation of reservations) await billingService.release(user.id, reservation)
      throw error
    }
  },

  // Paints one person of a player-made group. The same answers as the media
  // portrait route: ready, queued, or resting with its own body.
  castPortrait: async ({
    user,
    params,
    query,
    set,
  }: {
    user: AuthUser | null
    params: { id: string; index: string }
    query?: { repaint?: string }
    set: { status?: unknown }
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    if (!canForge(user)) {
      throw new HttpError(403, 'Forging needs a Premium or Creator membership.', { code: 'forge_needs_membership' })
    }
    // Loaded lazily, for the same reason as the draft: audits that stub `src/ai`
    // or the env load this controller, and the face service loads the media
    // pipeline (and the image provider) with it.
    const { requestGroupFace } = await import('../services/group-chat/faces')
    // A retired group is closed to its own face route too: same 404 body.
    let stored
    try {
      stored = await templateService.getById(params.id)
    } catch (error) {
      if (!(error instanceof BadIdError)) throw error
    }
    if (stored?.retired_at) throw new HttpError(404, 'That group could not be found.')
    try {
      const result = await requestGroupFace(user.id, params.id, Number(params.index), {
        repaint: query?.repaint === 'true',
      })
      set.status = result.status === 'ready' ? 200 : 202
      return result
    } catch (error) {
      // The media routes' `resting` helper, copied: it is module-local there.
      if (error instanceof HttpError && (error.statusCode === 422 || error.statusCode === 429) && error.details?.status) {
        set.status = error.statusCode
        return error.details
      }
      throw error
    }
  },

  // Daily creation budget for a creator. The client can read this BEFORE the
  // creation flow (which spends real money on preview images) so it never lets
  // a creator craft a whole world only to be walled at the final submit.
  quota: async ({ user }: { user: AuthUser | null }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    const canCreate = canForge(user)
    if (!canCreate) {
      return { can_create: false, reason: 'tier', remaining: 0, retry_after: null }
    }
    const rl = await rateLimit(user.id, 'template_create', { consume: false })
    return {
      can_create: rl.allowed,
      reason: rl.allowed ? null : 'daily_limit',
      remaining: rl.remaining === Infinity ? null : rl.remaining,
      retry_after: rl.retryAfter ?? null,
    }
  },

  create: async ({ user, body }: { user: AuthUser | null; body: CreateBody }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    if (!canForge(user)) {
      throw new HttpError(403, 'Forging needs a Premium or Creator membership.', { code: 'forge_needs_membership' })
    }
    // Check the budget WITHOUT consuming it, so a create that fails validation
    // (or anything downstream) doesn't burn one of the day's slots.
    const rl = await rateLimit(user.id, 'template_create', { consume: false })
    if (!rl.allowed) {
      throw new HttpError(
        429,
        'The forge needs rest. Try again later.',
        { code: 'forge_rate_limited', retryAfter: rl.retryAfter ?? null, remaining: 0 },
      )
    }
    const template = await templateService.create(user.id, body)
    // Only now spend the slot — the world actually exists.
    await rateLimit(user.id, 'template_create')
    return template
  },

  update: async ({
    user,
    params,
    body,
  }: {
    user: AuthUser | null
    params: { id: string }
    body: UpdateBody
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return templateService.update(params.id, user.id, body)
  },

  publish: async ({ user, params, body }: { user: AuthUser | null; params: { id: string }; body?: { visibility?: 'private' | 'public' } | null }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    await requireIdentity(user.id)
    const published = await templateService.publish(params.id, user.id, body?.visibility)
    const stored = await templateService.getById(params.id)
    if (stored && stored.kind !== 'group' && stored.visibility !== 'private') warmWorldLanguage(stored, enabledReplyLanguages())
    return published
  },

  listMine: async ({
    user,
    query,
  }: {
    user: AuthUser | null
    query: { page?: number; limit?: number; search?: string; kind?: 'group' }
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return templateService.listByCreator(
      user.id,
      Number(query.page) || 1,
      Number(query.limit) || 20,
      query.search,
      query.kind,
    )
  },

  delete: async ({
    user,
    params,
  }: {
    user: AuthUser | null
    params: { id: string }
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    // A group its owner deletes is retired, not erased: chats already running
    // in it keep going. Worlds and characters keep their full removal.
    const template = await templateService.getById(params.id)
    if (template?.kind === 'group') return deletionService.deleteOwnGroup(params.id, user.id)
    return deletionService.deleteTemplate(params.id, user.id)
  },
}
