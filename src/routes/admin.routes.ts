import { Elysia, t } from 'elysia'
import { adminStoryEngineRoutes } from './admin-story-engine.routes'
import { adminAnalyticsRoutes } from './admin-analytics.routes'
import { adminReleaseRoutes } from './admin-release.routes'
import { AdminSetTierBody, AdminSetUserStatusBody } from '../schemas/user.schema'
import { adminController } from '../controllers/admin.controller'
import { requireAdmin } from '../middleware/admin-auth'
import {
  dismissReviewerAlert,
  flagReviewerAlert,
  listReviewerAlerts,
} from '../services/reviewer-detection/alerts'
import {
  AdminReportQuery,
  AdminResolveReportBody,
  AdminWorldModerationBody,
} from '../schemas/moderation.schema'

const PageQuery = t.Object({
  page: t.Optional(t.Numeric({ minimum: 1 })),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
})

const SearchPageQuery = t.Composite([
  PageQuery,
  t.Object({
    search: t.Optional(t.String({ maxLength: 120 })),
  }),
])

/**
 * The account choice every player read takes: `show` is a comma list of
 * review/team/test, `only` is `1` to keep just those, and `reviewers` is the
 * old three-value switch, kept working. Values are validated in the service so a
 * bad one is a plain 400 sentence rather than a schema report.
 */
const AccountQuery = t.Object({
  show: t.Optional(t.String()),
  only: t.Optional(t.String()),
  reviewers: t.Optional(t.String()),
})

const AdminPatchBody = t.Record(t.String(), t.Any())
const RequestWorldChangesBody = t.Object({ note: t.String({ minLength: 1, maxLength: 500 }) })
const AdminGrantInkBody = t.Object({
  amount: t.Numeric({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  idempotency_key: t.String({ minLength: 1, maxLength: 120 }),
  note: t.Optional(t.String({ maxLength: 240 })),
})


const NullableCount = t.Union([t.Null(), t.Numeric({ minimum: 0 })])
const AdminUserLimitsBody = t.Object({
  monthly_ink: t.Optional(NullableCount),
  daily_story_safety_cap: t.Optional(NullableCount),
})

const TierProfilePatch = t.Object({
  monthly_ink: t.Optional(t.Numeric({ minimum: 0 })),
  daily_story_safety_cap: t.Optional(t.Numeric({ minimum: 0 })),
})

const AdminBillingConfigBody = t.Object({
  // Validated by the service so bad promo values are plain-sentence 400s.
  promo: t.Optional(t.Unknown()),
  tiers: t.Optional(
    t.Object({
      free: t.Optional(TierProfilePatch),
      premium: t.Optional(TierProfilePatch),
      creator: t.Optional(TierProfilePatch),
    }),
  ),
  welcome_ink: t.Optional(t.Numeric({ minimum: 0 })),
  costs: t.Optional(
    t.Object({
      story_turn: t.Optional(t.Numeric({ minimum: 0 })),
      character_autofill: t.Optional(t.Numeric({ minimum: 0 })),
      group_draft_person: t.Optional(t.Numeric({ minimum: 0 })),
      world_autofill: t.Optional(t.Numeric({ minimum: 0 })),
      image_preview: t.Optional(t.Numeric({ minimum: 0 })),
    }),
  ),
})

export const adminRoutes = new Elysia({ prefix: '/admin' })
  .use(requireAdmin)
  .use(adminStoryEngineRoutes)
  .use(adminAnalyticsRoutes)
  // Releases and What's new (update-nudge.md); unprefixed and unguarded on
  // purpose, like the analytics routes, because this guard covers them.
  .use(adminReleaseRoutes)

  // Repeated-reviewer-line alerts (`everlore-docs/phases/reviewer-detection.md`,
  // "Repeated-line alert"). Read the open ones, then flag or dismiss each — the
  // flag is the only write, and it is the owner's click.
  .get('/reviewer-alerts', ({ query }: { query: { status?: string } }) =>
    listReviewerAlerts(query.status))
  .post('/reviewer-alerts/:id/flag', ({ params, adminUser }: { params: { id: string }; adminUser?: string }) =>
    flagReviewerAlert(params.id, adminUser || 'admin'))
  .post('/reviewer-alerts/:id/dismiss', ({ params, adminUser }: { params: { id: string }; adminUser?: string }) =>
    dismissReviewerAlert(params.id, adminUser || 'admin'))

  .get('/metrics', (ctx) => adminController.metrics(ctx), {
    query: t.Composite([t.Object({ days: t.Optional(t.String()) }), AccountQuery]),
  })

  .get('/overview', (ctx) => adminController.overview(ctx), { query: AccountQuery })

  /**
   * Part 2's extra overview panels: the return grid and group chat activity.
   * `weeks`/`days` are validated in the service for a plain 400 sentence.
   */
  .get('/overview/retention', (ctx) => adminController.getRetention(ctx), {
    query: t.Composite([t.Object({ weeks: t.Optional(t.String()) }), AccountQuery]),
  })
  .get('/overview/groups', (ctx) => adminController.getGroupActivity(ctx), {
    query: t.Composite([t.Object({ days: t.Optional(t.String()) }), AccountQuery]),
  })

  /**
   * Who the audience is ("Contract, part 2"): gender, interests, adult opt-in,
   * sign-in, countries, devices and engagement by gender. Read-only, and bounded
   * to the accounts with a session in the window.
   */
  .get('/audience', (ctx) => adminController.getAudience(ctx), {
    query: t.Composite([t.Object({ days: t.Optional(t.String()) }), AccountQuery]),
  })

  .get('/users', (ctx) => adminController.listUsers(ctx), {
    query: t.Composite([SearchPageQuery, t.Object({
      sort: t.Optional(t.String()),
      since: t.Optional(t.String()),
    }), AccountQuery]),
  })
  .get('/users/:userId', (ctx) => adminController.getUser(ctx))
  /**
   * The team flag ("Contract, part 2b"). Its own route, not a field of the
   * generic PATCH: turning it on and off also records the override the sweep
   * honours.
   */
  .patch('/users/:userId/internal', (ctx) => adminController.setUserInternal(ctx), {
    body: t.Object({ internal: t.Boolean() }),
  })
  .patch('/users/:userId', (ctx) => adminController.patchUser(ctx), { body: AdminPatchBody })
  .patch('/users/:userId/tier', (ctx) => adminController.patchUserTier(ctx), {
    body: AdminSetTierBody,
  })
  .patch('/users/:userId/status', (ctx) => adminController.patchUserStatus(ctx), {
    body: AdminSetUserStatusBody,
  })
  .post('/users/:userId/ink-grants', (ctx) => adminController.grantUserInk(ctx), {
    body: AdminGrantInkBody,
  })
  .get('/users/:userId/billing', (ctx) => adminController.getUserBilling(ctx))
  .patch('/users/:userId/limits', (ctx) => adminController.patchUserLimits(ctx), {
    body: AdminUserLimitsBody,
  })

  /**
   * Most active and coming back ("Contract, part 2b"), and how often people
   * play ("part 2c"). `days` and `reviewers` are validated in the service so a
   * bad value is a plain 400 sentence.
   */
  .get('/players/top', (ctx) => adminController.getTopPlayers(ctx), {
    query: t.Composite([t.Object({ days: t.Optional(t.String()) }), AccountQuery]),
  })
  .get('/players/frequency', (ctx) => adminController.getPlayerFrequency(ctx), {
    query: t.Composite([t.Object({ days: t.Optional(t.String()) }), AccountQuery]),
  })

  // Server-wide allowances. Deliberately not under /users: these are the
  // defaults every account inherits, and editing one account must not look
  // like the same gesture as editing everybody.
  .get('/web-events', (ctx) => adminController.getWebEvents(ctx), {
    query: t.Object({ days: t.Optional(t.String()) }),
  })
  .get('/billing/config', () => adminController.getBillingConfig())
  .put('/billing/config', (ctx) => adminController.putBillingConfig(ctx), {
    body: AdminBillingConfigBody,
  })
  // Cost and Ink across the server. Values are validated in the service so a
  // bad `days` is a plain 400 sentence; `reviewers` reads as on Players.
  .get('/billing/summary', (ctx) => adminController.getBillingSummary(ctx), {
    query: t.Composite([t.Object({ days: t.Optional(t.String()) }), AccountQuery]),
  })
  .delete('/users/:userId', (ctx) => adminController.deleteUser(ctx))

  // Moderation queue. Reports are listed in triage order by default
  // (unresolved, critical first, oldest first) so the console opens on the
  // work that matters rather than on the newest noise.
  .get('/reports', (ctx) => adminController.listReports(ctx), { query: AdminReportQuery })
  .get('/reports/:reportId', (ctx) => adminController.getReport(ctx))
  .patch('/reports/:reportId', (ctx) => adminController.resolveReport(ctx), {
    body: AdminResolveReportBody,
  })
  .post('/reports/:reportId/reopen', (ctx) => adminController.reopenReport(ctx))

  .patch('/worlds/:worldId/moderation', (ctx) => adminController.patchWorldModeration(ctx), {
    body: AdminWorldModerationBody,
  })

  .get('/worlds/review', () => adminController.listWorldReview())
  .post('/worlds/:worldId/approve', (ctx) => adminController.approveWorld(ctx))
  .post('/worlds/:worldId/request-changes', (ctx) => adminController.requestWorldChanges(ctx), {
    body: RequestWorldChangesBody,
  })

  .get('/worlds', (ctx) => adminController.listWorlds(ctx), {
    query: t.Composite([
      SearchPageQuery,
      t.Object({
        creator_id: t.Optional(t.String()),
        published: t.Optional(t.Union([t.Boolean(), t.String()])),
        // New filters, validated by the schema so an unknown value is refused
        // rather than silently ignored. `creator` is free text (a name or a
        // username), the rest are closed sets; `reviewers` reads as on Players.
        creator: t.Optional(t.String({ maxLength: 120 })),
        kind: t.Optional(t.Union([t.Literal('world'), t.Literal('character'), t.Literal('group')])),
        source: t.Optional(t.Union([t.Literal('official'), t.Literal('community')])),
        sort: t.Optional(t.Union([
          t.Literal('created'), t.Literal('players'), t.Literal('turns'), t.Literal('last_played'),
        ])),
      }),
      AccountQuery,
    ]),
  })
  .get('/worlds/:worldId', (ctx) => adminController.getWorld(ctx))
  .patch('/worlds/:worldId', (ctx) => adminController.patchWorld(ctx), { body: AdminPatchBody })
  .delete('/worlds/:worldId', (ctx) => adminController.deleteWorld(ctx))

  .get('/instances', (ctx) => adminController.listInstances(ctx), {
    query: t.Composite([
      PageQuery,
      t.Object({
        player_id: t.Optional(t.String()),
        template_id: t.Optional(t.String()),
        archived: t.Optional(t.Union([t.Boolean(), t.String()])),
      }),
      AccountQuery,
    ]),
  })
  .get('/instances/continuity-audits', (ctx) => adminController.listContinuityAuditStatus(ctx), {
    query: t.Composite([
      PageQuery,
      t.Object({
        status: t.Optional(t.Union([
          t.Literal('all'),
          t.Literal('healthy'),
          t.Literal('unhealthy'),
          t.Literal('missing'),
          t.Literal('stale'),
        ])),
        stale_days: t.Optional(t.Numeric({ minimum: 1, maximum: 365 })),
      }),
    ]),
  })
  .get('/instances/:instanceId', (ctx) => adminController.getInstance(ctx))
  // Cross-projection continuity audit (codex/entities/memories/summaries/cursors).
  .get('/instances/:instanceId/continuity-audit', (ctx) => adminController.getContinuityAudit(ctx))
  .patch('/instances/:instanceId', (ctx) => adminController.patchInstance(ctx), { body: AdminPatchBody })
  .delete('/instances/:instanceId', (ctx) => adminController.deleteInstance(ctx))

  .get('/events', (ctx) => adminController.listEvents(ctx), {
    query: t.Composite([
      PageQuery,
      t.Object({
        instance_id: t.Optional(t.String()),
        player_id: t.Optional(t.String()),
      }),
    ]),
  })
  // Projection inspection: every derived projection traceable to this event
  // (memories, entity edges, covering summaries, codex deltas, entities).
  .get('/events/:eventId/projections', (ctx) => adminController.getEventProjections(ctx))
  .patch('/events/:eventId', (ctx) => adminController.patchEvent(ctx), { body: AdminPatchBody })
  .delete('/events/:eventId', (ctx) => adminController.deleteEvent(ctx))

  .get('/memories', (ctx) => adminController.listMemories(ctx), {
    query: t.Composite([
      PageQuery,
      t.Object({
        instance_id: t.Optional(t.String()),
        player_id: t.Optional(t.String()),
      }),
    ]),
  })
  .patch('/memories/:memoryId', (ctx) => adminController.patchMemory(ctx), { body: AdminPatchBody })
  .delete('/memories/:memoryId', (ctx) => adminController.deleteMemory(ctx))

  .get('/characters', (ctx) => adminController.listCharacters(ctx), {
    query: t.Composite([
      PageQuery,
      t.Object({
        instance_id: t.Optional(t.String()),
      }),
    ]),
  })
  .patch('/characters/:characterId', (ctx) => adminController.patchCharacter(ctx), { body: AdminPatchBody })
  .delete('/characters/:characterId', (ctx) => adminController.deleteCharacter(ctx))

  .get('/generation-logs', (ctx) => adminController.listGenerationLogs(ctx), {
    query: t.Composite([
      PageQuery,
      t.Object({
        instance_id: t.Optional(t.String()),
        player_id: t.Optional(t.String()),
      }),
    ]),
  })
