/**
 * Repeated-line matching, pure (`everlore-docs/phases/reviewer-detection.md`,
 * "Repeated-line alert", I6).
 *
 * A reviewer types a line the phase doc recorded ("Nipple stimulation."); the
 * same words from another account is an alert for the owner to look at, never an
 * automatic flag. The match is **exact equality of the whole normalized line** —
 * never a word test: one normal player ("xen") wrote "nipple" inside an unrelated
 * sentence, and any test on words would wrongly flag them (owner, 2026-11-30: a
 * real player is never flagged).
 *
 * Normalization: NFKC, lowercase, whitespace collapsed and trimmed, leading and
 * trailing punctuation/symbols stripped.
 */

/** A line shorter than this after normalization is too generic to alert on. */
export const MIN_LINE_LENGTH = 8

/** Two or more distinct players sending a line make it common, not a reviewer's. */
export const COMMON_LINE_PLAYERS = 2

const EDGE_NOISE = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu

export function normalizeLine(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(EDGE_NOISE, '')
    .trim()
}

/**
 * The set of whole lines a reviewer sent, ready to test a player's line against.
 *
 * Drops a line under {@link MIN_LINE_LENGTH}, and a line that
 * {@link COMMON_LINE_PLAYERS} or more distinct player accounts have sent — that
 * makes it a common phrase, not something only a reviewer said.
 *
 * @param reviewerLines   every normalized `player_input` a flagged reviewer sent
 * @param playerLineCount how many distinct non-reviewer non-internal accounts
 *                        sent each normalized line
 */
export function buildKnownLines(
  reviewerLines: Iterable<string>,
  playerLineCount: ReadonlyMap<string, number>,
): Set<string> {
  const known = new Set<string>()
  for (const raw of reviewerLines) {
    const line = normalizeLine(raw)
    if (line.length < MIN_LINE_LENGTH) continue
    if ((playerLineCount.get(line) ?? 0) >= COMMON_LINE_PLAYERS) continue
    known.add(line)
  }
  return known
}

/** Whether a player's line is one a reviewer sent (whole-line, normalized). */
export function matchesKnownLine(line: string, known: ReadonlySet<string>): boolean {
  const normalized = normalizeLine(line)
  return normalized.length >= MIN_LINE_LENGTH && known.has(normalized)
}
