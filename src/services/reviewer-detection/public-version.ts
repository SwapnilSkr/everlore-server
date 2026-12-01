import { mongoColl } from '../../config/mongo'
import { log } from '../../utils/logger'

/**
 * The in-memory public version the gate reads (`everlore-docs/phases/reviewer-
 * detection.md`, "The gate").
 *
 * `adultAllowed` is synchronous and runs on every turn, so it cannot await a
 * read; each process (the main server and the worker) loads
 * `play_public.public_version` once before it starts serving, then reloads it
 * every 60 seconds. Not loaded, or absent, means no gate at all (I2): a store
 * check that has never succeeded must never shut mature content off.
 *
 * The store job is what writes `public_version`; this module only mirrors it.
 */

const RELOAD_MS = 60_000

let publicVersion: string | null = null
let timer: ReturnType<typeof setInterval> | null = null

/** The version the public store page shows, or null when it is not known. */
export function currentPublicVersion(): string | null {
  return publicVersion
}

/**
 * Read `play_public.public_version` into memory. A failed read keeps the version
 * already held rather than clearing it: a database hiccup is not the store page
 * going away, and clearing would lift the gate mid-review.
 */
export async function loadPublicVersion(): Promise<void> {
  try {
    const doc = await mongoColl.playPublic().findOne(
      { _id: 'android' },
      { projection: { public_version: 1 } },
    )
    publicVersion = typeof doc?.public_version === 'string' && doc.public_version ? doc.public_version : null
  } catch (error) {
    log.warn('reviewer_detection.public_version_unreadable', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Load once now and every minute after; idempotent. */
export function startPublicVersionReload(): void {
  if (timer) return
  timer = setInterval(() => { void loadPublicVersion() }, RELOAD_MS)
  // Never keep the process alive only for this timer.
  timer.unref?.()
}

/** For an audit or a graceful shutdown. */
export function stopPublicVersionReload(): void {
  if (timer) clearInterval(timer)
  timer = null
}
