/**
 * The store-page version parser (`everlore-docs/phases/reviewer-detection.md`,
 * "Store page"). Pure: no fetch, no Mongo — the audit feeds it fixture HTML.
 *
 * Play's public page carries several version-shaped strings (a review's
 * `"1.0.14"`, for one). Only the one in this exact shape is the app's:
 *   `[[["1.0.16"]],[[[36]],[[[24,"7.0"]]]]]` — the version, then the target and
 * minimum SDK. The regex is anchored on that shape so a review can never be
 * mistaken for the app's current version.
 */

const STORE_VERSION_PATTERN = /\[\[\["(\d+\.\d+\.\d+)"\]\],\[\[\[\d+\]\],\[\[\[\d+,"[^"]*"\]\]\]\]\]/gu

/**
 * The single version the page shows, or null when it cannot be known.
 *
 * Null on zero matches, and null when the matches disagree: two different
 * versions in the real shape means the page is not what we think it is, and a
 * guess would gate the wrong build. The same version found twice is fine.
 */
export function parseStoreVersion(html: string): string | null {
  const found = new Set<string>()
  for (const match of html.matchAll(STORE_VERSION_PATTERN)) found.add(match[1])
  if (found.size !== 1) return null
  return [...found][0]
}
