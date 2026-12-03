import { listGroupChats } from '../services/group-chat/chats'
import { openPendingDirect } from '../services/group-chat/notifications'
import { listGroupActions } from '../services/group-chat/actions'
import { getGroupBonds, setGroupBonds } from '../services/group-chat/bonds'
import { listGroupThreads } from '../services/group-chat/threads'
import { publicGroupData, publicGroupTemplate } from '../services/group-chat/public'
import { groupFrameLanguageFields, localizeGroupPayload } from '../services/group-chat/authored-language'
import { effectiveGroupReplyLanguage } from '../utils/reply-language'
import type { AuthUser } from '../middleware/auth'
import { instanceService } from '../services/instance.service'
import { deletionService } from '../services/deletion.service'
import { HttpError } from '../utils/http-error'
import { canReadTemplateAuthoring, publicTemplate } from '../utils/template-public-projection'
import { appLanguageEntry, localizeTemplateRows } from '../services/world-language.service'

export const instanceController = {
  openDirect: async ({ user, params }: { user: AuthUser | null; params: { id: string; characterId: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return openPendingDirect(params.id, user.id, params.characterId)
  },
  actions: async ({ user, params, query }: { user: AuthUser | null; params: { id: string }; query: { before?: unknown; limit?: unknown } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return listGroupActions(params.id, user.id, query)
  },
  bonds: async ({ user, params }: { user: AuthUser | null; params: { id: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return getGroupBonds(params.id, user.id)
  },
  setBonds: async ({ user, params, body }: { user: AuthUser | null; params: { id: string; characterId: string }; body: unknown }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return setGroupBonds(params.id, user.id, params.characterId, body)
  },
  threads: async ({ user, params }: { user: AuthUser | null; params: { id: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return listGroupThreads(params.id, user.id)
  },
  groupChats: async ({ user, headers }: { user: AuthUser | null; headers: Record<string, string | undefined> }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return listGroupChats(user.id, new Date(), appLanguageEntry(headers?.['x-app-language']))
  },

  // The four list/status handlers below carry a world's template summary ("Your
  // Realms", the realm's stories, a world's play status), so each overlays it in
  // the app's language from the one header — the same overlay as the world page.
  list: async ({
    user,
    query,
    headers,
  }: {
    user: AuthUser | null
    query: { include_archived?: boolean }
    headers: Record<string, string | undefined>
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    const entry = appLanguageEntry(headers?.['x-app-language'])
    return localizeTemplateRows(await instanceService.list(user.id, query.include_archived === true), { entry, requesterId: user.id })
  },

  listRealms: async ({
    user,
    query,
    headers,
  }: {
    user: AuthUser | null
    query: { page?: number; limit?: number; include_archived?: boolean; search?: string }
    headers: Record<string, string | undefined>
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    const entry = appLanguageEntry(headers?.['x-app-language'])
    const out = await instanceService.listRealms(
      user.id,
      query.include_archived === true,
      Number(query.page) || 1,
      Number(query.limit) || 12,
      query.search,
      entry,
    )
    if (!entry) return out
    return { ...out, realms: await localizeTemplateRows(out.realms, { entry, requesterId: user.id }) }
  },

  playStatus: async ({
    user,
    params,
    headers,
  }: {
    user: AuthUser | null
    params: { templateId: string }
    headers: Record<string, string | undefined>
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    const entry = appLanguageEntry(headers?.['x-app-language'])
    const result = await instanceService.getPlayStatus(user.id, params.templateId)
    // The status carries a template summary; the service's own type does not
    // name it yet, so it is read structurally here.
    const row = result as typeof result & { template?: unknown }
    if (!entry || !row.template || typeof row.template !== 'object') return result
    const [shown] = await localizeTemplateRows([row], { entry, requesterId: user.id })
    return shown
  },

  listByTemplate: async ({
    user,
    params,
    headers,
  }: {
    user: AuthUser | null
    params: { templateId: string }
    headers: Record<string, string | undefined>
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    const entry = appLanguageEntry(headers?.['x-app-language'])
    const result = await instanceService.listByTemplate(user.id, params.templateId)
    const row = result as typeof result & { template?: unknown }
    if (!entry || !row.template || typeof row.template !== 'object') return result
    const [shown] = await localizeTemplateRows([row], { entry, requesterId: user.id })
    return shown
  },

  getById: async ({ user, params }: { user: AuthUser | null; params: { id: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    const instance = await instanceService.getById(params.id, user.id)
    if (!instance) throw new HttpError(404, 'That story could not be found.')
    return instance
  },

  create: async ({ user, body }: { user: AuthUser | null; body: { template_id: string; persona_id?: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    // The phone's language is never part of the story. An older client that
    // still sends `device_locale` has it stripped by the create schema and
    // ignored here.
    const result = await instanceService.create(user.id, body.template_id, user.tier, body.persona_id)
    if (result.template.kind === 'group') {
      // §8: the group's authored text (description, member roles, statuses)
      // travels in the chat's language, read cache-first with one batch read: a
      // miss is English and never waits. An English chat and a chat whose group
      // language is off make no call and change nothing.
      const entry = effectiveGroupReplyLanguage(result.instance)
      const { template } = await localizeGroupPayload({ template: publicTemplate(result.template), entry })
      // §9: every group create carries the pair the app reads to draw its "Chat
      // language" row, an English group included. `groupFrameLanguageFields` is
      // null while the group switch is off, so today's frame does not grow.
      return publicGroupData({ ...result, template, ...(groupFrameLanguageFields(result.instance) ?? {}) })
    }
    return canReadTemplateAuthoring(result.template, user)
      ? result
      : { ...result, template: publicTemplate(result.template) }
  },

  archive: async ({ user, params }: { user: AuthUser | null; params: { id: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return instanceService.archive(params.id, user.id)
  },

  reset: async ({ user, params }: { user: AuthUser | null; params: { id: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return deletionService.resetInstance(params.id, user.id)
  },

  delete: async ({ user, params }: { user: AuthUser | null; params: { id: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return deletionService.deleteInstance(params.id, user.id)
  },

  setProtagonist: async ({
    user,
    params,
    body,
  }: {
    user: AuthUser | null
    params: { id: string }
    body: { name?: string; identity?: string; reuse_from_instance_id?: string }
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return instanceService.setPlayerProtagonist(params.id, user.id, body)
  },

  reusableProtagonists: async ({ user, params }: { user: AuthUser | null; params: { id: string } }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return instanceService.listReusableProtagonists(params.id, user.id)
  },

  updateSettings: async ({
    user,
    params,
    body,
  }: {
    user: AuthUser | null
    params: { id: string }
    body: {
      narration_pov?: 'first' | 'third'
      mode?: string
      message_length?: 'short' | 'medium' | 'long'
      narrative_style_override?: string | null
      narration_tone?: string
      focus_character_id?: string | null
      persona_id?: string | null
      reply_language?: string
    }
  }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return instanceService.updateSettings(params.id, user.id, body)
  },
}
