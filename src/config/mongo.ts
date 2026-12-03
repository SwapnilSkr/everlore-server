import { MongoClient, Db, type Collection, type Document, type WithoutId } from 'mongodb'
import { env } from './env'
import { ensureEverloreIndexes } from './mongo-indexes'
import { COLLECTIONS } from '../models/collections'
import type { WebEventDoc } from '../models/web-event.model'
import type { WebTrafficDailyDoc } from '../models/web-traffic-daily.model'
import type { UserDoc } from '../models/user.model'
import type { WorldTemplateDoc } from '../models/world-template.model'
import type { WorldInstanceDoc } from '../models/world-instance.model'
import type { WorldEventDoc } from '../models/world-event.model'
import type { MemoryDoc } from '../models/memory.model'
import type { SceneSummaryDoc } from '../models/scene-summary.model'
import type { ChapterSummaryDoc } from '../models/chapter-summary.model'
import type { ArcSummaryDoc } from '../models/arc-summary.model'
import type { CharacterProfileDoc } from '../models/character-profile.model'
import type { EntityDoc } from '../models/entity.model'
import type { EntityEdgeDoc } from '../models/entity-edge.model'
import type { StoryCalendarDoc, TimelineBranchDoc } from '../models/time.model'
import type { PersonaDoc } from '../models/persona.model'
import type { DeadLetterJobDoc } from '../models/dead-letter-job.model'
import type { GenerationLogDoc } from '../models/generation-log.model'
import type { ExtractorRawDoc } from '../models/extractor-raw.model'
import type { NsfwTermDoc } from '../models/nsfw-term.model'
import type { ProjectionAnomalyDoc } from '../models/projection-anomaly.model'
import type { SignalLedgerDoc } from '../models/signal-ledger.model'
import type { ProjectionCheckpointChunkDoc, ProjectionCheckpointDoc } from '../models/projection-checkpoint.model'
import type { LocationStatsDoc } from '../models/location-stats.model'
import type { RelationCandidateDoc } from '../models/relation-candidate.model'
import type {
  BillingConfigDoc,
  InkLedgerDoc,
  BillingEntitlementDoc,
  StorePurchaseDoc,
} from '../models/billing.model'
import type { PostProcessOutboxDoc } from '../models/post-process-outbox.model'
import type { ContentReportDoc } from '../models/content-report.model'
import { APP_RELEASE_COLLECTION, type AppReleaseDoc } from '../models/app-release.model'
import { RELEASE_NOTES_COLLECTION, type ReleaseNoteDoc } from '../models/release-note.model'
import { WORLD_DERIVATIONS_COLLECTION } from '../models/world-derivation.model'
import { WORLD_TEXT_TRANSLATIONS_COLLECTION, type WorldTextTranslationDoc } from '../models/world-text-translation.model'

let client: MongoClient | null = null
let database: Db | null = null

/** Low-level access; prefer {@link mongoColl} for typed collections. */
export function coll<T extends Document = Document>(name: string): Collection<T> {
  return getDb().collection<T>(name)
}

/**
 * Typed MongoDB collections (single source of truth with {@link COLLECTIONS}).
 * Use {@link WithoutId} for the collection schema so `insertOne` accepts valid writes;
 * reads are still full document types with `_id` (e.g. {@link UserDoc}).
 */
export const mongoColl = {
  pushDevices: () => coll<import('../models/push-device.model').PushDeviceDoc>(COLLECTIONS.push_devices),
  playerNotifications: () => coll<WithoutId<import('../models/notification.model').PlayerNotificationDoc>>(COLLECTIONS.player_notifications),
  mediaAssets: () => coll<import('../models/media.model').MediaAssetDoc>(COLLECTIONS.media_assets),
  mediaUsage: () => coll<import('../models/media.model').MediaUsageDoc>(COLLECTIONS.media_usage),
  mediaRejections: () => coll<import('../models/media.model').MediaRejectionDoc>(COLLECTIONS.media_rejections),
  guestMerges: () => coll<import('../services/telemetry/types').GuestMergeDoc>('guest_merges'),
  users: () => coll<WithoutId<UserDoc>>(COLLECTIONS.users),
  worldTemplates: () => coll<WithoutId<WorldTemplateDoc>>(COLLECTIONS.world_templates),
  worldInstances: () => coll<WithoutId<WorldInstanceDoc>>(COLLECTIONS.world_instances),
  events: () => coll<WithoutId<WorldEventDoc>>(COLLECTIONS.events),
  groupBondChanges: () => coll<import('../models/group-bond-change.model').GroupBondChangeDoc>(COLLECTIONS.group_bond_changes),
  memories: () => coll<WithoutId<MemoryDoc>>(COLLECTIONS.memories),
  sceneSummaries: () => coll<WithoutId<SceneSummaryDoc>>(COLLECTIONS.scene_summaries),
  chapterSummaries: () => coll<WithoutId<ChapterSummaryDoc>>(COLLECTIONS.chapter_summaries),
  arcSummaries: () => coll<WithoutId<ArcSummaryDoc>>(COLLECTIONS.arc_summaries),
  characters: () => coll<WithoutId<CharacterProfileDoc>>(COLLECTIONS.characters),
  entities: () => coll<WithoutId<EntityDoc>>(COLLECTIONS.entities),
  entityEdges: () => coll<WithoutId<EntityEdgeDoc>>(COLLECTIONS.entity_edges),
  storyCalendars: () => coll<WithoutId<StoryCalendarDoc>>(COLLECTIONS.story_calendars),
  timelineBranches: () => coll<WithoutId<TimelineBranchDoc>>(COLLECTIONS.timeline_branches),
  /** Content-keyed cache of world-text-only model answers; read by `_id` only. */
  worldDerivations: () =>
    coll<import('../models/world-derivation.model').WorldDerivationDoc>(WORLD_DERIVATIONS_COLLECTION),
  /** A listed world's shown text per language, for Explore search (`_id` is a string). */
  worldTextTranslations: () => coll<WorldTextTranslationDoc>(WORLD_TEXT_TRANSLATIONS_COLLECTION),
  personas: () => coll<WithoutId<PersonaDoc>>(COLLECTIONS.personas),
  deadLetterJobs: () => coll<WithoutId<DeadLetterJobDoc>>(COLLECTIONS.dead_letter_jobs),
  generationLogs: () => coll<WithoutId<GenerationLogDoc>>(COLLECTIONS.generation_logs),
  extractorRaw: () => coll<WithoutId<ExtractorRawDoc>>(COLLECTIONS.extractor_raw),
  nsfwLexicon: () => coll<WithoutId<NsfwTermDoc>>(COLLECTIONS.nsfw_lexicon),
  projectionAnomalies: () => coll<WithoutId<ProjectionAnomalyDoc>>(COLLECTIONS.projection_anomalies),
  signalLedger: () => coll<WithoutId<SignalLedgerDoc>>(COLLECTIONS.signal_ledger),
  projectionCheckpoints: () => coll<WithoutId<ProjectionCheckpointDoc>>(COLLECTIONS.projection_checkpoints),
  projectionCheckpointChunks: () => coll<WithoutId<ProjectionCheckpointChunkDoc>>(COLLECTIONS.projection_checkpoint_chunks),
  locationStats: () => coll<WithoutId<LocationStatsDoc>>(COLLECTIONS.location_stats),
  placeCandidates: () => coll<any>(COLLECTIONS.place_candidates),
  relationCandidates: () => coll<WithoutId<RelationCandidateDoc>>(COLLECTIONS.relation_candidates),
  inkLedger: () => coll<WithoutId<InkLedgerDoc>>(COLLECTIONS.ink_ledger),
  webEvents: () => coll<WithoutId<WebEventDoc>>(COLLECTIONS.web_events),
  webTrafficDaily: () => coll<WebTrafficDailyDoc>(COLLECTIONS.web_traffic_daily),
  appEvents: () => coll<WithoutId<import('../services/telemetry/types').AppEventDoc>>(COLLECTIONS.app_events),
  appSessions: () => coll<import('../services/telemetry/types').AppSessionDoc>(COLLECTIONS.app_sessions),
  appInstalls: () => coll<import('../services/telemetry/types').AppInstallDoc>(COLLECTIONS.app_installs),
  appErrors: () => coll<WithoutId<import('../services/telemetry/types').AppErrorDoc>>(COLLECTIONS.app_errors),
  appErrorGroups: () => coll<import('../services/telemetry/types').AppErrorGroupDoc>(COLLECTIONS.app_error_groups),
  appErrorCounters: () => coll<import('../services/telemetry/types').AppErrorCounterDoc>(COLLECTIONS.app_error_counters),
  appTriageCalls: () => coll<WithoutId<import('../services/telemetry/types').AppTriageCallDoc>>(COLLECTIONS.app_triage_calls),
  /** Written by the hourly rollup; its row shape belongs to that job (`_id` = the UTC day). */
  appDaily: () => coll<import('../services/telemetry/types').AppDailyDoc>(COLLECTIONS.app_daily),
  /** Reviewer detection: when an account was first seen on each app version. The
   *  natural `_id` is `<user_id>:<version>`, a string, so it is not wrapped in
   *  `WithoutId` (which assumes an ObjectId `_id`). */
  accountBuilds: () => coll<import('../models/reviewer-detection.model').AccountBuildDoc>(COLLECTIONS.account_builds),
  /** Reviewer detection: what the public Play store page has shown (`_id: 'android'`). */
  playPublic: () => coll<import('../models/reviewer-detection.model').PlayPublicDoc>(COLLECTIONS.play_public),
  /** Reviewer detection: a player line that matches a flagged reviewer's (`_id` is a string). */
  reviewerLineAlerts: () => coll<import('../models/reviewer-detection.model').ReviewerLineAlertDoc>(COLLECTIONS.reviewer_line_alerts),
  billingConfig: () => coll<BillingConfigDoc>(COLLECTIONS.billing_config),
  /** The Android release singleton (`_id: 'android'`). Named beside its accessor
   *  rather than in `COLLECTIONS`, which this change does not own. */
  appRelease: () => coll<AppReleaseDoc>(APP_RELEASE_COLLECTION),
  /** "What's new" per build (`_id` = the build number). Named beside its accessor
   *  for the same reason as `appRelease`. */
  releaseNotes: () => coll<ReleaseNoteDoc>(RELEASE_NOTES_COLLECTION),
  billingEntitlements: () => coll<WithoutId<BillingEntitlementDoc>>(COLLECTIONS.billing_entitlements),
  storePurchases: () => coll<WithoutId<StorePurchaseDoc>>(COLLECTIONS.store_purchases),
  postProcessOutbox: () => coll<WithoutId<PostProcessOutboxDoc>>(COLLECTIONS.post_process_outbox),
  contentReports: () => coll<WithoutId<ContentReportDoc>>(COLLECTIONS.content_reports),
} as const

/** `readOnly` connects without creating any index, so a script's dry run writes nothing. */
export async function connectMongo(options: { readOnly?: boolean } = {}): Promise<Db> {
  client = new MongoClient(env.MONGODB_URI)
  await client.connect()
  database = client.db()
  if (options.readOnly) return database

  await ensureEverloreIndexes(database)
  await database.collection(COLLECTIONS.push_devices).createIndex({ token: 1 }, { unique: true, name: 'push_token_unique' })
  await database.collection(COLLECTIONS.push_devices).createIndex({ player_id: 1 })
  await database.collection(WORLD_TEXT_TRANSLATIONS_COLLECTION).createIndex({ lang: 1 }, { name: 'world_text_lang' })
  await database.collection(COLLECTIONS.group_bond_changes).createIndexes([
    { key: { instance_id: 1, created_at: 1, _id: 1 }, name: 'group_bond_fold' },
    { key: { instance_id: 1, character_id: 1, thread: 1, batch_end_sequence: 1 }, name: 'group_bond_chat_once', unique: true, partialFilterExpression: { reason: 'chat' } },
  ])

  console.log('MongoDB connected')
  return database
}

export function getDb(): Db {
  if (!database) throw new Error('MongoDB not connected. Call connectMongo() first.')
  return database
}

/** Standalone development Mongo cannot transact; callers keep a durable fence
 * and source row until every idempotent move has succeeded. */
export async function accountTransaction<T>(work: (session?: import('mongodb').ClientSession) => Promise<T>): Promise<T> {
  if (!client) throw new Error('MongoDB not connected')
  const topology = await getDb().admin().command({ hello: 1 })
  if (!topology.setName && topology.msg !== 'isdbgrid') return work()
  const session = client.startSession()
  try {
    return await session.withTransaction(() => work(session))
  } finally {
    await session.endSession()
  }
}
