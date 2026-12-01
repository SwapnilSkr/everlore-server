import './polyfill-v8-snapshot'
import { mediaRoutes } from './routes/media.routes'
import { Elysia, ValidationError, ParseError, NotFoundError } from 'elysia'
import { cors } from '@elysiajs/cors'
import { connectMongo } from './config/mongo'
import { connectRedis } from './config/redis'
import { env } from './config/env'
import { authRoutes } from './routes/auth.routes'
import { templateRoutes } from './routes/template.routes'
import { moderationRoutes } from './routes/moderation.routes'
import { instanceRoutes } from './routes/instance.routes'
import { notificationRoutes } from './routes/notifications.routes'
import { personaRoutes } from './routes/persona.routes'
import { chronicleRoutes } from './routes/chronicle.routes'
import { adminRoutes } from './routes/admin.routes'
import { adminPersonaRoutes } from './routes/admin-persona.routes'
import { adminOverviewRoutes } from './routes/admin-overview.routes'
import { adminSessionRoutes } from './routes/admin-session.routes'
import { wsRoutes } from './routes/ws.routes'
import { billingRoutes } from './routes/billing.routes'
import { webEventRoutes } from './routes/web-event.routes'
import { telemetryRoutes } from './routes/telemetry.routes'
import { appReleaseRoutes } from './routes/app-release.routes'
import { setupRedisPubSub } from './services/play-ws.service'
import { loadCountryLookup } from './services/geo-country.service'
import { loadPublicVersion, startPublicVersionReload } from './services/reviewer-detection/public-version'
import { HttpError } from './utils/http-error'
import { httpLoggerPlugin } from './plugins/http-logger.plugin'
import { validationResponse } from './utils/validation-response'
import { internalErrorResponse } from './utils/internal-error-response'
import { log } from './utils/logger'

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error) {
    const m = (error as { message: unknown }).message
    if (typeof m === 'string') return m
  }
  return String(error)
}

async function main() {
  await connectMongo()
  await connectRedis()
  setupRedisPubSub()
  // Read once here so requests never pay for the file; a missing file only
  // disables country capture and leaves the API running.
  loadCountryLookup()

  // The unreleased-build gate reads the public version from memory, so load it
  // before the server serves a request and keep it fresh every minute. An absent
  // or unreadable value means no gate (reviewer-detection.md, I2).
  await loadPublicVersion()
  startPublicVersionReload()

  const app = new Elysia()
    .use(cors({ origin: env.CLIENT_ORIGINS }))
    .use(httpLoggerPlugin)
    .onError(({ error, code, set, route, request }) => {
      const internal = internalErrorResponse(error)
      if (internal) {
        set.status = internal.status
        log.error('http.llm_empty_response', {
          route: route ?? '(unmatched)', method: request.method, error: { message: errorMessage(error) },
        })
        return internal.body
      }

      if (error instanceof HttpError) {
        set.status = error.statusCode
        return { error: error.message, ...(error.details || {}) }
      }

      if (error instanceof ValidationError) {
        set.status = error.status
        const mapped = validationResponse(error)
        log.warn('http.validation', { route: route ?? '(unmatched)', method: request.method, ...mapped.details })
        return mapped.response
      }

      if (code === 'VALIDATION') {
        set.status = 422
        const mapped = validationResponse(error)
        log.warn('http.validation', { route: route ?? '(unmatched)', method: request.method, ...mapped.details })
        return mapped.response
      }

      if (error instanceof ParseError) {
        set.status = 400
        return { error: 'Invalid request body' }
      }

      if (code === 'PARSE') {
        set.status = 400
        return { error: 'Invalid request body' }
      }

      if (error instanceof NotFoundError) {
        set.status = 404
        return { error: error.message }
      }

      if (code === 'NOT_FOUND') {
        set.status = 404
        return { error: errorMessage(error) }
      }

      const msg = errorMessage(error)
      if (msg === 'Unauthorized') {
        set.status = 401
        return { error: 'Unauthorized' }
      }

      if (msg.includes('Invalid credentials')) {
        set.status = 401
        return { error: msg }
      }

      if (msg.includes('not found') || msg.includes('Not found')) {
        set.status = 404
        return { error: msg }
      }

      if (
        msg.includes('Creator or premium tier required') ||
        msg.includes('do not have access') ||
        msg.includes('Instance limit reached')
      ) {
        set.status = 403
        return { error: msg }
      }

      if (msg.includes('already registered') || msg.includes('Username taken')) {
        set.status = 409
        return { error: msg }
      }

      if (msg.includes('limit') || msg.includes('Rate') || msg.includes('Too many')) {
        set.status = 429
        return { error: msg }
      }

      console.error('Unhandled error:', error)
      set.status = 500
      return { error: 'Internal server error' }
    })
    .get('/', () => 'Everlore API')
    .get('/health', () => ({ ok: true, timestamp: new Date().toISOString() }))
    .use(authRoutes)
    .use(adminSessionRoutes)
    .use(adminRoutes)
    .use(adminPersonaRoutes)
    .use(adminOverviewRoutes)
    .use(templateRoutes)
    .use(moderationRoutes)
    .use(instanceRoutes)
    .use(notificationRoutes)
    .use(mediaRoutes)
    .use(personaRoutes)
    .use(chronicleRoutes)
    .use(billingRoutes)
    .use(webEventRoutes)
    .use(telemetryRoutes)
    .use(appReleaseRoutes)
    .use(wsRoutes)
    .listen(env.PORT)

  console.log(`Everlore API running on port ${env.PORT}`)
}

main().catch((err) => {
  console.error('Server startup failed:', err)
  process.exit(1)
})
