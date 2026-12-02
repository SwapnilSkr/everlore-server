import { ObjectId } from 'mongodb'
import { GUEST_TURN_LIMIT, signInRequired } from './guest-policy'
import { mongoColl } from '../config/mongo'
import type { UserTier } from '../models/user.model'
import { HttpError } from '../utils/http-error'
import { StoryRestingError } from '../utils/story-resting-error'
import { idString, parseObjectId } from '../utils/mongo-id'
import { env } from '../config/env'
import { googlePlayService, type VerifiedGooglePurchase } from './google-play.service'
import { BILLING_CATALOG, type BillableAction } from './billing-catalog'
import {
  effectiveBilling,
  resolveProfile,
  type UserBillingOverrides,
} from './billing-config.service'

export { BILLING_CATALOG } from './billing-catalog'
export type { BillableAction } from './billing-catalog'

const ledger = () => mongoColl.inkLedger()
const entitlements = () => mongoColl.billingEntitlements()
const purchases = () => mongoColl.storePurchases()
const users = () => mongoColl.users()
export const MAX_ADMIN_INK_ADJUSTMENT = Number.MAX_SAFE_INTEGER



const PLAY_PRODUCTS = {
  everlore_premium: { kind: 'subscription' as const, tier: 'premium' as const },
  everlore_creator: { kind: 'subscription' as const, tier: 'creator' as const },
  everlore_ink_100: { kind: 'consumable' as const, ink: 100 },
  everlore_ink_350: { kind: 'consumable' as const, ink: 350 },
  everlore_ink_900: { kind: 'consumable' as const, ink: 900 },
} as const


/**
 * The limits in force for one account, narrowest source winning: a per-account
 * override, else the administrator's tier default, else the compiled-in
 * constant. Async because the defaults are now data rather than code.
 */
async function profileForPlayer(tier: string, playerOid?: ObjectId) {
  const config = await effectiveBilling()
  let overrides: UserBillingOverrides | null = null
  if (playerOid) {
    const player = await users().findOne(
      { _id: playerOid },
      { projection: { billing_overrides: 1 } },
    )
    overrides = (player?.billing_overrides as UserBillingOverrides) || null
  }
  return resolveProfile(config, tier, overrides)
}

/** Tier defaults only, for surfaces that describe plans rather than a person. */
async function profileForTier(tier: string) {
  return resolveProfile(await effectiveBilling(), tier, null)
}

async function balanceFor(playerId: ObjectId): Promise<number> {
  const [row] = await ledger().aggregate<{ balance: number }>([
    { $match: { player_id: playerId } },
    { $group: { _id: null, balance: { $sum: '$delta' } } },
  ]).toArray()
  return row?.balance ?? 0
}

function utcDayStart(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

/**
 * Story turns attempted today. Reservations are deliberately counted rather
 * than only settled turns: a caller cannot bypass the daily safety rail by
 * repeatedly starting work and forcing it to fail. A refunded reservation
 * still consumed provider capacity and therefore belongs in the safety cap.
 */
async function storyTurnsToday(playerId: ObjectId): Promise<number> {
  const [row] = await ledger().aggregate<{ reserved: number }>([
    {
      $match: {
        player_id: playerId,
        reason: 'reserve',
        reference: 'story_turn',
        created_at: { $gte: utcDayStart() },
      },
    },
    { $group: { _id: null, reserved: { $sum: 1 } } },
  ]).toArray()
  return Math.max(0, Math.floor(row?.reserved ?? 0))
}

async function tierFor(playerId: ObjectId, fallbackTier = 'free'): Promise<UserTier> {
  const now = new Date()
  const [active, user] = await Promise.all([
    entitlements().findOne({
      player_id: playerId,
      active: true,
      $or: [{ expires_at: { $exists: false } }, { expires_at: { $gt: now } }],
    }, { projection: { tier: 1 } }),
    users().findOne({ _id: playerId }, { projection: { tier: 1, admin_tier_override: 1 } }),
  ])
  // An explicit administrator decision always wins over a Play entitlement;
  // removing the override restores normal entitlement inheritance.
  return (user?.admin_tier_override || active?.tier || user?.tier || fallbackTier) as UserTier
}

export const billingService = {
  /** Autonomous group writing is counted even when Ink enforcement is off. */
  async reserveGroupTurn(playerId: string, requestId: string) {
    const playerOid = parseObjectId(playerId)
    const player = await users().findOne({ _id: playerOid })
    if (!player) throw new HttpError(401, 'Sign in to continue.')
    if (player.guest) throw signInRequired()
    if (!requestId.trim()) throw new HttpError(400, 'A billing request id is required')
    const key = `reserve:group_turn:${requestId}`
    await ledger().updateOne({ player_id: playerOid, idempotency_key: key }, {
      $setOnInsert: { _id: new ObjectId(), player_id: playerOid, delta: 0, reason: 'reserve',
        idempotency_key: key, reference: 'group_turn', created_at: new Date() },
    }, { upsert: true })
    return { reservation_id: key, cost: 0, balance: null }
  },
  /**
   * Keep local development opt-in, but do not let a production deployment
   * accidentally run with free billing after Play credentials are configured.
   */
  enforcementEnabled() {
    return env.BILLING_ENFORCEMENT_ENABLED ||
      (process.env.NODE_ENV === 'production' && googlePlayService.configured())
  },

  simulationEnabled() {
    // A simulated checkout is useful only on a local/internal QA deployment.
    // Refuse it at runtime in production even if an environment variable is
    // accidentally set, so a public release can never impersonate Play.
    return env.BILLING_SIMULATION_ENABLED && process.env.NODE_ENV !== 'production'
  },

  async catalog() {
    // Prices live only in Play Console. This is deliberately entitlement and
    // allowance metadata, never a client-side price source. The allowances are
    // whatever an administrator has set, so a client reading this sees the live
    // numbers without needing a new build.
    const config = await effectiveBilling()
    return {
      premium: { tier: 'premium' as const, ...config.tiers.premium },
      creator: { tier: 'creator' as const, ...config.tiers.creator },
      free: { tier: 'free' as const, ...config.tiers.free },
      welcome_ink: config.welcome_ink,
      costs: config.costs,
      purchases_enabled: googlePlayService.configured(),
      enforcement_enabled: this.enforcementEnabled(),
      simulation_enabled: this.simulationEnabled(),
      products: PLAY_PRODUCTS,
    }
  },

  async ensureWelcomeInk(playerId: string) {
    if ((await users().findOne({ _id: parseObjectId(playerId) }))?.guest) return
    const playerOid = parseObjectId(playerId)
    await ledger().updateOne(
      { player_id: playerOid, idempotency_key: 'welcome:v1' },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          player_id: playerOid,
          delta: (await effectiveBilling()).welcome_ink,
          reason: 'welcome',
          idempotency_key: 'welcome:v1',
          created_at: new Date(),
        },
      },
      { upsert: true },
    )
  },

  async wallet(playerId: string, fallbackTier: string) {
    const { promo } = await effectiveBilling()
    if (!promo.unlimited) await this.ensureWelcomeInk(playerId)
    const playerOid = parseObjectId(playerId)
    const now = new Date()
    const active = await entitlements().findOne({
      player_id: playerOid,
      active: true,
      $or: [{ expires_at: { $exists: false } }, { expires_at: { $gt: now } }],
    })
    const player = await users().findOne({ _id: playerOid }, { projection: { tier: 1, admin_tier_override: 1 } })
    const tier = player?.admin_tier_override || active?.tier || player?.tier || (fallbackTier as UserTier)
    return {
      tier,
      unlimited_ink: promo.unlimited,
      admin_tier_override: player?.admin_tier_override ?? null,
      balance: await balanceFor(playerOid),
      profile: await profileForPlayer(tier, playerOid),
      entitlement: active
        ? {
            product_id: active.product_id,
            base_plan_id: active.base_plan_id ?? null,
            expires_at: active.expires_at ?? null,
          }
        : null,
    }
  },

  async reserve(playerId: string, action: BillableAction, requestId: string) {
    const player = await users().findOne({ _id: parseObjectId(playerId) })
    if (!player) throw new HttpError(401, 'Sign in to continue.')
    if (player.guest) {
      if (action !== 'story_turn' || (player.guest_turns || 0) >= GUEST_TURN_LIMIT || player.guest_merge_target || player.guest_purging) throw signInRequired()
      // The five-turn preview remains playable with or without the Ink promo.
      // Its atomic lifetime admission is spent by generationService.
      return { reservation_id: null, cost: 0, balance: null }
    }
    const config = await effectiveBilling()
    const promo = config.promo.unlimited
    const cost = promo ? 0 : config.costs[action]
    if (!requestId.trim()) throw new HttpError(400, 'A billing request id is required')
    if (!promo && !this.enforcementEnabled()) {
      return { reservation_id: null, cost: 0, balance: null }
    }
    if (!promo) await this.ensureWelcomeInk(playerId)
    const playerOid = parseObjectId(playerId)
    const key = `reserve:${action}:${requestId}`
    const already = await ledger().findOne({ player_id: playerOid, idempotency_key: key })
    if (already) return { reservation_id: key, cost: -already.delta, balance: await balanceFor(playerOid) }

    // A daily story cap is a provider-cost safety rail, not a replacement for
    // Ink balance. It is intentionally checked after idempotency so reconnects
    // do not consume a second slot for the same request.
    if (action === 'story_turn') {
      const cap = promo
        ? config.promo.daily_turn_cap
        : (await profileForPlayer(await tierFor(playerOid), playerOid)).daily_story_safety_cap
      const used = await storyTurnsToday(playerOid)
      if (used + 1 > cap) throw new StoryRestingError()
    }

    // Mongo's single-document conditional update would require a materialized
    // balance; the ledger is intentionally authoritative. The generation lock
    // already serializes story requests per instance, while forge calls are
    // rate-limited. This balance check is followed by a unique idempotency write.
    const balance = await balanceFor(playerOid)
    if (!promo && balance < cost) throw new HttpError(402, 'Not enough Story Ink', { code: 'insufficient_ink' })
    try {
      await ledger().insertOne({
        _id: new ObjectId(),
        player_id: playerOid,
        delta: -cost,
        reason: 'reserve',
        idempotency_key: key,
        reference: action,
        created_at: new Date(),
      })
    } catch (error: any) {
      if (error?.code !== 11000) throw error
    }
    return { reservation_id: key, cost, balance: await balanceFor(playerOid) }
  },

  async release(playerId: string, reservationId: string | null) {
    if (!reservationId || (await effectiveBilling()).promo.unlimited || !this.enforcementEnabled()) return
    const playerOid = parseObjectId(playerId)
    const reservation = await ledger().findOne({ player_id: playerOid, idempotency_key: reservationId })
    if (!reservation || reservation.delta >= 0) return
    await ledger().updateOne(
      { player_id: playerOid, idempotency_key: `release:${reservationId}` },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          player_id: playerOid,
          delta: -reservation.delta,
          reason: 'release',
          idempotency_key: `release:${reservationId}`,
          reference: reservationId,
          created_at: new Date(),
        },
      },
      { upsert: true },
    )
  },

  async settle(playerId: string, reservationId: string | null) {
    if (!reservationId || (await effectiveBilling()).promo.unlimited || !this.enforcementEnabled()) return
    const playerOid = parseObjectId(playerId)
    const reservation = await ledger().findOne({ player_id: playerOid, idempotency_key: reservationId })
    if (!reservation || reservation.delta >= 0) return
    await ledger().updateOne(
      { player_id: playerOid, idempotency_key: `settle:${reservationId}` },
      {
        $setOnInsert: {
          _id: new ObjectId(), player_id: playerOid, delta: 0, reason: 'settle',
          idempotency_key: `settle:${reservationId}`, reference: reservationId, created_at: new Date(),
        },
      },
      { upsert: true },
    )
  },

  /**
   * Support / QA grant. This is deliberately independent of Play and of the
   * enforcement switch: an administrator must be able to compensate a player,
   * run a tester account, or honour a promotion while Google is unavailable.
   * A caller-provided idempotency key makes a double-click harmless.
   */
  async grantAdminInk(playerId: string, input: { amount: number; idempotencyKey: string; note?: string }) {
    const amount = Math.floor(input.amount)
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_ADMIN_INK_ADJUSTMENT) {
      throw new HttpError(400, `Ink grant amount must be a safe integer between 1 and ${MAX_ADMIN_INK_ADJUSTMENT.toLocaleString()}`)
    }
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey || idempotencyKey.length > 120) {
      throw new HttpError(400, 'An admin grant idempotency key is required')
    }

    const playerOid = parseObjectId(playerId)
    const player = await users().findOne(
      { _id: playerOid },
      { projection: { tier: 1, billing_overrides: 1 } },
    )
    if (!player) throw new HttpError(404, 'User not found')

    const key = `admin_grant:${idempotencyKey}`
    try {
      await ledger().insertOne({
        _id: new ObjectId(),
        player_id: playerOid,
        delta: amount,
        reason: 'adjustment',
        idempotency_key: key,
        reference: input.note?.trim().slice(0, 240) || 'admin_grant',
        created_at: new Date(),
      })
    } catch (error: any) {
      if (error?.code !== 11000) throw error
    }
    return this.wallet(playerId, player.tier || 'free')
  },

  /** Compact, read-only billing view for the authenticated admin dashboard. */
  async adminAccountSnapshot(playerId: string) {
    const playerOid = parseObjectId(playerId)
    const player = await users().findOne(
      { _id: playerOid },
      { projection: { tier: 1, billing_overrides: 1 } },
    )
    if (!player) throw new HttpError(404, 'User not found')
    const [wallet, recentLedger, activeEntitlements, recentPurchases] = await Promise.all([
      this.wallet(playerId, player.tier || 'free'),
      ledger().find({ player_id: playerOid }).sort({ created_at: -1 }).limit(12).toArray(),
      entitlements().find({ player_id: playerOid }).sort({ updated_at: -1 }).limit(6).toArray(),
      purchases().find({ player_id: playerOid }).sort({ updated_at: -1 }).limit(12).toArray(),
    ])
    // The console needs to distinguish a limit this account was *given* from
    // one it merely inherits, because clearing an override and setting it to
    // the tier's current number look identical in the result and behave
    // differently the moment the tier default moves.
    const config = await effectiveBilling()
    const tierDefaults = resolveProfile(config, wallet.tier, null)
    const overrides = (player.billing_overrides as UserBillingOverrides) || {}

    return {
      wallet,
      limits: {
        effective: wallet.profile,
        tier_defaults: tierDefaults,
        overrides: {
          monthly_ink: typeof overrides.monthly_ink === 'number' ? overrides.monthly_ink : null,
          daily_story_safety_cap:
            typeof overrides.daily_story_safety_cap === 'number'
              ? overrides.daily_story_safety_cap
              : null,
        },
      },
      ledger: recentLedger.map((entry) => ({
        id: idString(entry._id),
        delta: entry.delta,
        reason: entry.reason,
        reference: entry.reference || null,
        created_at: entry.created_at,
      })),
      entitlements: activeEntitlements.map((entry) => ({
        id: idString(entry._id),
        tier: entry.tier,
        source: entry.source,
        product_id: entry.product_id,
        active: entry.active,
        expires_at: entry.expires_at || null,
        updated_at: entry.updated_at,
      })),
      purchases: recentPurchases.map((entry) => ({
        id: idString(entry._id),
        product_id: entry.product_id,
        status: entry.status,
        created_at: entry.created_at,
        updated_at: entry.updated_at,
      })),
    }
  },

  /** QA-only simulated checkout. It exercises the same entitlement and Ink
   * ledger outcomes as a verified product, but has no Google token or money
   * movement and is unavailable when NODE_ENV is production. */
  async simulatePurchase(playerId: string, input: { productId: string; idempotencyKey: string }) {
    if (!this.simulationEnabled()) throw new HttpError(404, 'Billing simulation is unavailable')
    const product = PLAY_PRODUCTS[input.productId as keyof typeof PLAY_PRODUCTS]
    if (!product) throw new HttpError(400, 'Unknown Everlore product')
    const idempotencyKey = input.idempotencyKey.trim()
    if (!idempotencyKey || idempotencyKey.length > 120) {
      throw new HttpError(400, 'A test checkout idempotency key is required')
    }

    const playerOid = parseObjectId(playerId)
    const player = await users().findOne(
      { _id: playerOid },
      { projection: { tier: 1, billing_overrides: 1 } },
    )
    if (!player) throw new HttpError(404, 'User not found')

    if (product.kind === 'consumable') {
      await ledger().updateOne(
        { player_id: playerOid, idempotency_key: `simulation_purchase:${idempotencyKey}` },
        {
          $setOnInsert: {
            _id: new ObjectId(),
            player_id: playerOid,
            delta: product.ink,
            reason: 'adjustment',
            idempotency_key: `simulation_purchase:${idempotencyKey}`,
            reference: `simulation:${input.productId}`,
            created_at: new Date(),
          },
        },
        { upsert: true },
      )
      return this.wallet(playerId, player.tier || 'free')
    }

    const tier = product.tier
    const profile = await profileForTier(tier)
    await entitlements().updateOne(
      { player_id: playerOid, source: 'manual', product_id: `simulation:${input.productId}` },
      {
        $set: {
          tier,
          active: true,
          product_id: `simulation:${input.productId}`,
          expires_at: new Date(Date.now() + 31 * 24 * 60 * 60 * 1000),
          updated_at: new Date(),
        },
        $setOnInsert: { _id: new ObjectId(), player_id: playerOid, source: 'manual', created_at: new Date() },
      },
      { upsert: true },
    )
    await users().updateOne({ _id: playerOid }, { $set: { tier, updated_at: new Date() } })
    await ledger().updateOne(
      { player_id: playerOid, idempotency_key: `simulation_subscription:${idempotencyKey}` },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          player_id: playerOid,
          delta: profile.monthly_ink,
          reason: 'adjustment',
          idempotency_key: `simulation_subscription:${idempotencyKey}`,
          reference: `simulation:${input.productId}`,
          created_at: new Date(),
        },
      },
      { upsert: true },
    )
    return this.wallet(playerId, tier)
  },

  async verifyGooglePurchase(playerId: string, input: { product_id: string; purchase_token: string; kind: 'subscription' | 'consumable' }) {
    const configured = PLAY_PRODUCTS[input.product_id as keyof typeof PLAY_PRODUCTS]
    if (!configured || configured.kind !== input.kind) throw new HttpError(400, 'Unknown Everlore product')
    const verified = await googlePlayService.verify({
      productId: input.product_id,
      purchaseToken: input.purchase_token,
      kind: input.kind,
    })
    return this.applyVerifiedPurchase(playerId, verified)
  },

  async syncGoogleNotification(input: { product_id: string; purchase_token: string; kind: 'subscription' | 'consumable' }) {
    const record = await purchases().findOne({ provider: 'google_play', purchase_token: input.purchase_token })
    // The client is still responsible for first-time attribution. RTDN becomes
    // authoritative after that, and never guesses which Everlore account owns a token.
    if (!record) return { accepted: true, linked: false }
    const verified = await googlePlayService.verify({
      productId: input.product_id,
      purchaseToken: input.purchase_token,
      kind: input.kind,
    })
    await this.applyVerifiedPurchase(record.player_id.toString(), verified)
    return { accepted: true, linked: true }
  },

  /** Reconcile a refund/chargeback notification after the original client
   * verification linked the purchase token to a player. A consumed Ink pack is
   * reversed into the same ledger (which may create a negative balance); we do
   * not silently leave refunded virtual currency spendable. */
  async voidGooglePurchase(purchaseToken: string) {
    const record = await purchases().findOne({ provider: 'google_play', purchase_token: purchaseToken })
    if (!record) return { accepted: true, linked: false }

    await purchases().updateOne(
      { _id: record._id },
      { $set: { status: 'revoked', updated_at: new Date() } },
    )
    const product = PLAY_PRODUCTS[record.product_id as keyof typeof PLAY_PRODUCTS]
    if (product?.kind === 'consumable') {
      const original = await ledger().findOne({
        player_id: record.player_id,
        idempotency_key: `purchase:${purchaseToken}`,
      })
      if (original && original.delta > 0) {
        await ledger().updateOne(
          { player_id: record.player_id, idempotency_key: `voided:${purchaseToken}` },
          {
            $setOnInsert: {
              _id: new ObjectId(),
              player_id: record.player_id,
              delta: -original.delta,
              reason: 'adjustment',
              idempotency_key: `voided:${purchaseToken}`,
              reference: `voided:${record.product_id}`,
              created_at: new Date(),
            },
          },
          { upsert: true },
        )
      }
    }
    return { accepted: true, linked: true }
  },

  async applyVerifiedPurchase(playerId: string, verified: VerifiedGooglePurchase) {
    const playerOid = parseObjectId(playerId)
    const product = PLAY_PRODUCTS[verified.productId as keyof typeof PLAY_PRODUCTS]
    if (!product) throw new HttpError(400, 'Unknown Everlore product')
    const existing = await purchases().findOne({ provider: 'google_play', purchase_token: verified.purchaseToken })
    if (existing && existing.player_id.toString() !== playerOid.toString()) {
      throw new HttpError(409, 'This Google Play purchase belongs to another Everlore account', { code: 'purchase_other_account' })
    }

    await purchases().updateOne(
      { provider: 'google_play', purchase_token: verified.purchaseToken },
      {
        $set: {
          player_id: playerOid,
          product_id: verified.productId,
          base_plan_id: verified.kind === 'subscription' ? verified.basePlanId : undefined,
          status: verified.active ? 'active' : 'revoked',
          updated_at: new Date(),
        },
        $setOnInsert: { _id: new ObjectId(), provider: 'google_play', purchase_token: verified.purchaseToken, created_at: new Date() },
      },
      { upsert: true },
    )

    if (verified.kind === 'consumable') {
      const grant = (product as { ink: number }).ink
      await ledger().updateOne(
        { player_id: playerOid, idempotency_key: `purchase:${verified.purchaseToken}` },
        {
          $setOnInsert: {
            _id: new ObjectId(), player_id: playerOid, delta: grant, reason: 'purchase',
            idempotency_key: `purchase:${verified.purchaseToken}`, reference: verified.productId, created_at: new Date(),
          },
        },
        { upsert: true },
      )
      await googlePlayService.consume(verified.productId, verified.purchaseToken)
      await purchases().updateOne(
        { provider: 'google_play', purchase_token: verified.purchaseToken },
        { $set: { status: 'consumed', updated_at: new Date() } },
      )
      return this.wallet(playerId, 'free')
    }

    const tier = (product as { tier: UserTier }).tier
    const profile = await profileForTier(tier)
    await entitlements().updateOne(
      { player_id: playerOid, source: 'google_play', product_id: verified.productId },
      {
        $set: {
          tier, active: verified.active, product_id: verified.productId,
          base_plan_id: verified.basePlanId, expires_at: verified.expiresAt, updated_at: new Date(),
        },
        $setOnInsert: { _id: new ObjectId(), player_id: playerOid, source: 'google_play', created_at: new Date() },
      },
      { upsert: true },
    )
    await users().updateOne({ _id: playerOid }, { $set: { tier: verified.active ? tier : 'free', updated_at: new Date() } })
    if (verified.active) {
      const cycle = verified.expiresAt?.toISOString() || 'active'
      await ledger().updateOne(
        { player_id: playerOid, idempotency_key: `subscription:${verified.purchaseToken}:${cycle}` },
        {
          $setOnInsert: {
            _id: new ObjectId(), player_id: playerOid, delta: profile.monthly_ink,
            reason: 'subscription_cycle', idempotency_key: `subscription:${verified.purchaseToken}:${cycle}`,
            reference: verified.productId, created_at: new Date(),
          },
        },
        { upsert: true },
      )
      await googlePlayService.acknowledgeSubscription(verified.productId, verified.purchaseToken)
    }
    return this.wallet(playerId, tier)
  },
}
