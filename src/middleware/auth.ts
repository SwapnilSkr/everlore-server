import { beginGuestRequest, endGuestRequest } from '../services/guest-requests'
import { Elysia } from 'elysia'
import { jwt } from '@elysiajs/jwt'
import { env } from '../config/env'
import { recordLastActive } from '../services/last-active.service'
import { recordClientBuild, parseClientHeader, VERSION_HEADER, BUILD_HEADER } from '../services/reviewer-detection/client-build'
import { authService } from '../services/auth.service'

export interface AuthUser {
  id: string
  email: string
  username: string
  tier: string
}

function payloadToUser(payload: unknown): AuthUser | null {
  if (payload === false || !payload || typeof payload !== 'object') return null
  const rec = payload as Record<string, unknown>
  const id = rec.id
  if (typeof id !== 'string') return null
  return {
    id,
    email: typeof rec.email === 'string' ? rec.email : '',
    username: typeof rec.username === 'string' ? rec.username : '',
    tier: typeof rec.tier === 'string' ? rec.tier : 'free',
  }
}

export const authPlugin = new Elysia({ name: 'auth-plugin' })
  .use(jwt({ name: 'jwt', secret: env.JWT_SECRET }))
  .derive({ as: 'global' }, async ({ jwt, headers, request }) => {
    const auth = headers.authorization
    if (!auth?.startsWith('Bearer ')) {
      return { user: null as AuthUser | null, guestRequestLease: null as { id: string; lease: string } | null }
    }

    const token = auth.slice(7)
    const payload = await jwt.verify(token)
    const user = payloadToUser(payload)
    if (!user) return { user: null as AuthUser | null, guestRequestLease: null as { id: string; lease: string } | null }

    // Tier and ban state are read live so an admin change takes effect without
    // waiting for the user's existing JWT to expire.
    const live = await authService.getLiveAccess(user.id)
    if (!live || live.account_status === 'banned') return { user: null as AuthUser | null, guestRequestLease: null as { id: string; lease: string } | null }
    let guestRequestLease: { id: string; lease: string } | null = null
    const identitySignIn = request.method === 'POST' && /\/auth\/(google|otp\/verify)$/.test(new URL(request.url).pathname)
    if (live.guest && !identitySignIn) {
      const lease = await beginGuestRequest(user.id)
      if (!lease) return { user: null as AuthUser | null, guestRequestLease: null }
      guestRequestLease = { id: user.id, lease }
    }
    recordLastActive(user.id)
    // The app carries its version and build on every request; an authenticated
    // one records them for the unreleased-build gate (reviewer-detection.md).
    // Invalid or missing headers are ignored, never rejected.
    const client = parseClientHeader(headers[VERSION_HEADER], headers[BUILD_HEADER])
    if (client) recordClientBuild(user.id, client)
    return { user: { ...user, tier: live.tier }, guestRequestLease }
  })
  .onAfterResponse({ as: 'global' }, async ({ guestRequestLease }) => {
    if (guestRequestLease) await endGuestRequest(guestRequestLease.id, guestRequestLease.lease).catch(() => {})
  })

/** Chain after `authPlugin` to reject unauthenticated requests (optional helper). */
export const requireAuth = new Elysia({ name: 'require-auth' })
  .use(authPlugin)
  .onBeforeHandle((ctx) => {
    const user = (ctx as typeof ctx & { user: AuthUser | null }).user
    if (!user) {
      ctx.set.status = 401
      return { error: 'Unauthorized' }
    }
  })

export async function verifyWsToken(
  jwtApi: { verify: (jwt: string) => Promise<unknown> },
  token: string,
): Promise<AuthUser | null> {
  try {
    const raw = await jwtApi.verify(token)
    return payloadToUser(raw)
  } catch {
    return null
  }
}
