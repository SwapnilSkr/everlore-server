/**
 * Unicode-aware name matching.
 *
 * JavaScript's `\b` only knows ASCII word characters, so a name is cut in two
 * the moment it carries an accent: `/\bJosé\b/` does not match "José smiled"
 * (there is no boundary after the "é"), and `/\bÁlvaro\b/` misses at the start
 * of a line. Every boundary drawn around an authored or extracted name has to
 * know the same letters the name does.
 *
 * These helpers keep the name's exact characters — no accent stripping, no case
 * folding beyond the flags — and the word-character set is Unicode-wide, so a
 * name still never matches inside a longer word ("Ana" in "Anabel"). Multi-word
 * names ("Ana Clara") and punctuated ones ("D'Arcy", "Jean-Luc") fall out of the
 * same rule: the escaped source is interpolated verbatim between the lookarounds.
 */

/** `\w`, but for every alphabet: letters, numbers and underscore. */
export function nameBoundaryPattern(escapedSource: string): string {
  return `(?<![\\p{L}\\p{N}_])(?:${escapedSource})(?![\\p{L}\\p{N}_])`
}

/** Escape a literal so it can sit in a RegExp source. */
export function escapeRegExp(value: string): string {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Each base letter → every Latin letter that is it plus a mark (a → àáâãäå…), both cases. */
const ACCENTED_BY_BASE = (() => {
  const byBase = new Map<string, string>()
  for (let code = 0xc0; code <= 0x24f; code++) {
    const letter = String.fromCharCode(code)
    const base = letter.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()
    if (base === letter.toLowerCase() || base.length !== 1) continue
    byBase.set(base, (byBase.get(base) ?? '') + letter)
  }
  return byBase
})()

/**
 * A literal search term as a RegExp source that ignores accents: "cafe" finds
 * "café" and "CAFÉ" finds "cafe", since few people type accents on a phone. The
 * letters are written out (no `\u` escapes), so the source also runs in Mongo.
 */
export function accentBlindPattern(term: string): string {
  return [...term.normalize('NFD').replace(/\p{M}+/gu, '')].map((char) => {
    const accented = ACCENTED_BY_BASE.get(char.toLowerCase())
    return accented ? `[${char.toLowerCase()}${char.toUpperCase()}${accented}]` : escapeRegExp(char)
  }).join('')
}

/**
 * A RegExp that matches `name` as a whole word, whatever its accents.
 * The `u` flag is mandatory — without it `\p{L}` is not a property escape.
 */
export function nameRegex(name: string, flags = 'i'): RegExp {
  return new RegExp(
    nameBoundaryPattern(escapeRegExp(name)),
    flags.includes('u') ? flags : `${flags}u`,
  )
}

/**
 * For regexes built WITHOUT the `u` flag (most of the worker's). The same
 * boundary as `\b` for English text, but accented Latin letters (À-ɏ) count as
 * letters, so "José" ends where `\b` would end "Jose". Splice these directly
 * before and after an escaped name: `${NAME_START}${escaped}${NAME_END}`.
 */
const LATIN_WORD_CLASS = 'A-Za-z0-9_\\u00C0-\\u024F'
export const NAME_START = `(?<![${LATIN_WORD_CLASS}])`
export const NAME_END = `(?![${LATIN_WORD_CLASS}])`
/**
 * `\b` with Latin letters counted as word characters, for the end of a name
 * PATTERN whose letters may finish on an apostrophe or hyphen ("James' horse").
 * On ASCII text it is exactly `\b`; NAME_END would keep the trailing "'".
 */
export const NAME_BOUNDARY = `(?:(?<=[${LATIN_WORD_CLASS}])(?![${LATIN_WORD_CLASS}])|(?<![${LATIN_WORD_CLASS}])(?=[${LATIN_WORD_CLASS}]))`

/** Latin-1 letters, a strict superset of ASCII, so English text matches as before. */
export const NAME_UPPER = 'A-ZÀ-ÖØ-Þ'
/** Latin-1 letters, a strict superset of ASCII, so English text matches as before. */
export const NAME_LOWER = 'a-zß-öø-ÿ'
