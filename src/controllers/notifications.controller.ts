import { listNotifications, markNotificationsRead } from '../services/notifications.service'
import { localizeWhatsNewItems } from '../services/release-notes.service'
import { effectiveReplyLanguage } from '../utils/reply-language'
import type { AuthUser } from '../middleware/auth'
import { HttpError } from '../utils/http-error'

export const notificationsController = {
  list: async ({ user, query, headers }: { user: AuthUser | null; query: { before?: unknown }; headers?: Record<string, string | undefined> }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    const page = await listNotifications(user.id, query ?? {})
    // What's new rows are stored in the owner's English; a pt/es app reads them
    // from the note's cached rendering. English is the page untouched.
    const header = headers?.['x-app-language']
    const entry = typeof header === 'string' ? effectiveReplyLanguage(header.trim().toLowerCase()) : undefined
    return entry ? { ...page, items: await localizeWhatsNewItems(page.items, entry) } : page
  },

  read: async ({ user, body }: { user: AuthUser | null; body: unknown }) => {
    if (!user) throw new HttpError(401, 'Sign in to continue.')
    return markNotificationsRead(user.id, body)
  },
}
