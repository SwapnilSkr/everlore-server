import { callLLM } from "../ai/client";
import { createRequire } from "node:module";
import type { MessageLength } from "./narrative-styles";

/**
 * The name matcher is required lazily: `scripts/prose-format-audit.ts` copies
 * this file into a temp dir for its mutant checks and rewrites only the imports
 * that existed when it was written, so a third static import would make that
 * copy fail to load. Name checks are the matcher's only callers, and the
 * format-only mutants never reach them.
 */
const requireHere = createRequire(import.meta.url);
type NameMatcher = typeof import("./name-match");
let loadedNameMatcher: NameMatcher | undefined;
function matcher(): NameMatcher {
  return (loadedNameMatcher ??= requireHere("./name-match") as NameMatcher);
}

export type ProseHygieneSeverity = "warning" | "error";

export interface ProseHygieneIssue {
  code: string;
  severity: ProseHygieneSeverity;
  message: string;
  detail?: string;
}

export interface ProseHygieneInput {
  narrative: string;
  characterNames?: string[];
  messageLength?: MessageLength;
  /** How the visible player should be referenced in story prose. */
  playerAddressMode?: "you" | "role" | "self";
  /** Character names that opened the immediately prior assistant turn/variant. */
  previousOpeningNames?: string[];
  /** Character names that should not open this response even if the prior turn varied. */
  avoidOpeningNames?: string[];
  /** Effective non-English reply language. When set, only language-neutral
   *  formatting/length codes survive; English-worded checks (player label,
   *  shared history, name repetition) are not meaningful in another language. */
  replyLanguage?: string;
  /** The model-facing name of `replyLanguage` ("Brazilian Portuguese"). Only the
   *  repair prompt reads it, so the rewrite is told which language to stay in. */
  replyLanguageName?: string;
}

const REPAIRABLE_CODES = new Set([
  "unbalanced_dialogue_quotes",
  "unquoted_text_outside_markers",
  "double_asterisk_markers",
  "unbalanced_italics",
  "plain_narration_outside_markers",
  "consecutive_name_sentence_starts",
  "overused_opening_character_name",
  "repeated_opening_character_name",
  "repeated_character_name",
  "repeated_short_character_name",
  "repeated_full_character_name",
  "length_too_short",
  "length_too_long",
  "too_many_paragraphs",
  "too_few_paragraphs",
  "short_reply_overexpanded",
  "long_reply_underdeveloped",
  "incomplete_ending",
  "player_label_leak",
  "many_codex_names_mentioned",
]);

/**
 * Codes that still mean something when the prose is in another language:
 * structural formatting, length/paragraph shape, and the opening-name checks
 * (which compare an exact name at the start of the reply). English-worded
 * checks and name-repetition heuristics are dropped on a non-English turn.
 */
const LANGUAGE_NEUTRAL_CODES = new Set([
  "empty_narrative",
  "metadata_leak",
  "bullet_list",
  "double_asterisk_markers",
  "unbalanced_italics",
  "unbalanced_dialogue_quotes",
  "incomplete_ending",
  "length_too_short",
  "length_too_long",
  "short_reply_overexpanded",
  "long_reply_underdeveloped",
  "too_many_paragraphs",
  "too_few_paragraphs",
  "unquoted_text_outside_markers",
  "plain_narration_outside_markers",
  "repeated_opening_character_name",
  "overused_opening_character_name",
]);

function narrationMarkerCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "*") continue;
    if (text[i - 1] === "*") continue;
    const isDouble = text[i + 1] === "*";
    const isTripleOrMore = isDouble && text[i + 2] === "*";
    if (isTripleOrMore) continue;
    count++;
    if (isDouble) i++;
  }
  return count;
}

function quoteMarkerCount(text: string): number {
  return (text.match(/["“”]/g) || []).length;
}

function sentenceStarts(text: string): string[] {
  return text
    .replace(/\n+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function countOccurrences(text: string, needle: string): number {
  const re = matcher().nameRegex(needle, "gi");
  return text.match(re)?.length || 0;
}

function proseWords(text: string): string[] {
  return String(text || "")
    .replace(/\*/g, " ")
    .replace(/[“”]/g, '"')
    .replace(/["'()[\]{}]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => /[A-Za-z0-9]/.test(w));
}

function paragraphCount(text: string): number {
  return (
    String(text || "")
      .trim()
      .split(/\n\s*\n+/)
      .map((p) => p.trim())
      .filter(Boolean).length || 1
  );
}

function sentenceCount(text: string): number {
  return String(text || "")
    .replace(/\n+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => /[A-Za-z0-9]/.test(s)).length;
}

function shortNameFor(name: string): string | null {
  const first = String(name || "")
    .trim()
    .split(/\s+/)[0];
  return first && first.length >= 3 ? first : null;
}

function visibleEnding(text: string): string {
  return String(text || "")
    .trim()
    .replace(/[\s*"'”’]+$/g, "");
}

function looksIncompleteEnding(text: string): boolean {
  const end = visibleEnding(text);
  if (!end) return true;
  if (/[.!?…]$/.test(end)) return false;
  if (/[,;:—–-]$/.test(end)) return true;
  if (
    /\b(?:and|but|because|then|as|while|when|if|though|although|so|or|with|without|to|from|into|toward|towards|before|after|until|unless)$/i.test(
      end,
    )
  ) {
    return true;
  }
  return true;
}

function playerLabelLeak(text: string, mode?: "you" | "role" | "self"): string | null {
  const compact = String(text || "");
  const userMatch = compact.match(/\b(?:the\s+)?user(?:'s)?\b/i);
  if (userMatch) return userMatch[0];
  // "player" is an application label, never immersive story prose—regardless
  // of first-, second-, or third-person narration.
  const playerMatch = compact.match(/\b(?:the\s+)?player(?:'s)?\b/i);
  if (playerMatch) return playerMatch[0];
  return null;
}

/**
 * A streamed reply cannot be regenerated after the player has seen it. This
 * narrow post-stream signal catches asserted daily/workplace contact and feeds
 * a strict next-turn reminder. It does not alter prose or claim the history is
 * false: supplied canon may still establish it.
 */
function possibleUnsupportedSharedHistoryCue(text: string): string | null {
  const compact = String(text || "").replace(/\s+/g, " ");
  const dailyWorkplace =
    /\b(?:i|we)\s+(?:see|saw)\s+you\s+(?:almost\s+)?every\s+(?:day|morning|night)\b[^.!?]{0,100}\b(?:office|work)\b/i.test(compact) ||
    /\b(?:office|work)\b[^.!?]{0,100}\b(?:i|we)\s+(?:see|saw)\s+you\s+(?:almost\s+)?every\s+(?:day|morning|night)\b/i.test(compact);
  if (dailyWorkplace) return "daily workplace contact";
  if (/\bwe\s+work\s+together\b/i.test(compact)) return "shared workplace";
  return null;
}

function startsWithName(text: string, name: string): boolean {
  const compact = String(text || "")
    .trim()
    .replace(/^[\s*_]+/, "");
  const names = [name, shortNameFor(name)].filter((n): n is string => !!n);
  return names.some((n) => {
    const m = matcher();
    const re = new RegExp(`^${m.nameBoundaryPattern(m.escapeRegExp(n))}`, "iu");
    return re.test(compact);
  });
}

function plainSegmentsOutsideNarration(text: string): string[] {
  const segments: string[] = [];
  let cursor = 0;
  const markerRe = /\*\*[\s\S]+?\*\*|\*[\s\S]+?\*/g;
  let match: RegExpExecArray | null;
  while ((match = markerRe.exec(text)) !== null) {
    segments.push(text.slice(cursor, match.index));
    cursor = match.index + match[0].length;
  }
  segments.push(text.slice(cursor));
  return segments.map((s) => s.trim()).filter(Boolean);
}

function unquotedTextOutsideNarration(segment: string): string {
  const withoutQuotedSpeech = segment
    .replace(/"[^"]*"/g, " ")
    .replace(/“[^”]*”/g, " ")
    .replace(/[,\s.!?;:—–-]+/g, "");
  return withoutQuotedSpeech;
}

function plainSegmentLooksLikeNarration(
  segment: string,
  names: string[],
): boolean {
  const compact = segment.replace(/\s+/g, " ").trim();
  if (!compact) return false;

  const sentences = compact
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const actionStart = new RegExp(
    `^(?:${[
      "he",
      "she",
      "they",
      "his",
      "her",
      "their",
      "the\\s+[a-z][\\w-]*",
      "a\\s+[a-z][\\w-]*",
      "an\\s+[a-z][\\w-]*",
      "the\\s+fire",
      "the\\s+room",
      "the\\s+air",
      "the\\s+silence",
      "the\\s+hearth",
      "her\\s+eyes",
      "his\\s+eyes",
      "their\\s+eyes",
    ].join("|")})\\b`,
    "i",
  );
  const actionVerb =
    /\b(?:lets?|let|turns?|tilts?|cocks?|steps?|moves?|leans?|looks?|watches?|smiles?|laughs?|frowns?|pauses?|hesitates?|reaches?|takes?|sets?|drops?|raises?|lowers?|flickers?|glows?|crackles?|burns?|dances?|hangs?|answers?|tightens?|softens?|shifts?|draws?|breathes?|whispers?|murmurs?|says?)\b/i;
  const narrationNoun =
    /\b(?:silence|hearth|fire|flame|flames|embers?|room|air|shadow|eyes?|voice|tone|smile|hand|hands|palms?|pause|moment|warmth|light|darkness)\b/i;
  const m = matcher();
  const nameStart = names.some((name) =>
    new RegExp(`^${m.nameBoundaryPattern(m.escapeRegExp(name))}`, "iu").test(compact),
  );

  return sentences.some((sentence) => {
    if (sentence.length < 18) return false;
    const looksLikeAction = actionStart.test(sentence) || nameStart;
    return (
      looksLikeAction &&
      (actionVerb.test(sentence) || narrationNoun.test(sentence))
    );
  });
}

function issueScore(issues: ProseHygieneIssue[]): number {
  return issues.reduce((sum, issue) => {
    if (issue.severity === "error") return sum + 5;
    if (issue.code === "repeated_character_name") return sum + 3;
    if (issue.code === "repeated_full_character_name") return sum + 4;
    if (issue.code === "repeated_short_character_name") return sum + 3;
    if (issue.code === "length_too_short") return sum + 3;
    if (issue.code === "length_too_long") return sum + 3;
    if (issue.code === "too_many_paragraphs") return sum + 2;
    if (issue.code === "too_few_paragraphs") return sum + 2;
    if (issue.code === "short_reply_overexpanded") return sum + 3;
    if (issue.code === "long_reply_underdeveloped") return sum + 3;
    if (issue.code === "incomplete_ending") return sum + 5;
    if (issue.code === "player_label_leak") return sum + 4;
    if (issue.code === "repeated_opening_character_name") return sum + 3;
    if (issue.code === "overused_opening_character_name") return sum + 3;
    if (issue.code === "consecutive_name_sentence_starts") return sum + 3;
    if (issue.code === "unbalanced_italics") return sum + 3;
    if (issue.code === "unbalanced_dialogue_quotes") return sum + 3;
    if (issue.code === "unquoted_text_outside_markers") return sum + 3;
    if (issue.code === "plain_narration_outside_markers") return sum + 3;
    if (issue.code === "double_asterisk_markers") return sum + 2;
    return sum + 1;
  }, 0);
}

function normalizedNames(names: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = String(raw || "").trim();
    if (name.length < 2) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

export function validateProseHygiene(
  input: ProseHygieneInput,
): ProseHygieneIssue[] {
  const narrative = String(input.narrative || "");
  const issues: ProseHygieneIssue[] = [];
  const trimmed = narrative.trim();

  if (!trimmed) {
    issues.push({
      code: "empty_narrative",
      severity: "error",
      message: "Narrative is empty.",
    });
    return issues;
  }

  if (
    /^\s*```/m.test(trimmed) ||
    /^\s*(narrative|state_mutations|flag_mutations|scene_tag|emotional_tone)\s*:/im.test(
      trimmed,
    )
  ) {
    issues.push({
      code: "metadata_leak",
      severity: "error",
      message:
        "Response appears to contain code fences or structured metadata.",
    });
  }

  if (/^\s*[-*]\s+\S/m.test(trimmed)) {
    issues.push({
      code: "bullet_list",
      severity: "warning",
      message: "Response contains bullet-list formatting.",
    });
  }

  if (/\*\*[^*]+?\*\*/.test(trimmed)) {
    issues.push({
      code: "double_asterisk_markers",
      severity: "warning",
      message:
        "Response uses double-asterisk narration markers; use single *...* markers.",
    });
  }

  if (narrationMarkerCount(trimmed) % 2 !== 0) {
    issues.push({
      code: "unbalanced_italics",
      severity: "warning",
      message: "Response has unbalanced narration italics markers.",
    });
  }

  if (quoteMarkerCount(trimmed) % 2 !== 0) {
    issues.push({
      code: "unbalanced_dialogue_quotes",
      severity: "warning",
      message: "Response has unbalanced dialogue quote markers.",
    });
  }

  if (looksIncompleteEnding(trimmed)) {
    issues.push({
      code: "incomplete_ending",
      severity: "warning",
      message:
        "Response appears to end mid-sentence or without a clean terminal beat.",
    });
  }

  const leakedPlayerLabel = playerLabelLeak(trimmed, input.playerAddressMode);
  if (leakedPlayerLabel) {
    issues.push({
      code: "player_label_leak",
      severity: "warning",
      message:
        input.playerAddressMode === "self"
          ? "Response refers to the protagonist as user/player instead of I/me."
          : input.playerAddressMode === "you"
            ? "Response refers to the player as user/player instead of you."
            : "Response refers to the protagonist as user/player, which breaks story immersion.",
      detail: leakedPlayerLabel,
    });
  }

  const sharedHistoryCue = possibleUnsupportedSharedHistoryCue(trimmed);
  if (sharedHistoryCue) {
    issues.push({
      code: "possible_unsupported_shared_history",
      severity: "warning",
      message:
        "Response asserts shared routine or workplace history; it must be supported by supplied continuity or character canon.",
      detail: sharedHistoryCue,
    });
  }

  const requestedLength = input.messageLength;
  if (requestedLength) {
    const words = proseWords(trimmed).length;
    const paragraphs = paragraphCount(trimmed);
    const sentences = sentenceCount(trimmed);
    if (requestedLength === "short") {
      if (words > 150 || paragraphs > 1) {
        issues.push({
          code: "short_reply_overexpanded",
          severity: "warning",
          message: "Short reply is too expanded for the selected length.",
          detail: `${words} words, ${paragraphs} paragraphs`,
        });
      }
      if (words < 15 || sentences < 1) {
        issues.push({
          code: "length_too_short",
          severity: "warning",
          message: "Short reply is too thin to feel like a complete beat.",
          detail: `${words} words, ${sentences} sentences`,
        });
      }
    } else if (requestedLength === "medium") {
      if (words < 80) {
        issues.push({
          code: "length_too_short",
          severity: "warning",
          message: "Medium reply is shorter than the selected length.",
          detail: `${words} words`,
        });
      }
      if (words > 360) {
        issues.push({
          code: "length_too_long",
          severity: "warning",
          message: "Medium reply is longer than the selected length.",
          detail: `${words} words`,
        });
      }
      if (paragraphs < 2 && words >= 100) {
        issues.push({
          code: "too_few_paragraphs",
          severity: "warning",
          message:
            "Medium reply should be shaped into a few short paragraphs, not one dense block.",
          detail: `${words} words, ${paragraphs} paragraphs`,
        });
      }
      if (paragraphs > 4) {
        issues.push({
          code: "too_many_paragraphs",
          severity: "warning",
          message: "Medium reply has too many paragraphs for a balanced turn.",
          detail: `${paragraphs} paragraphs`,
        });
      }
    } else if (requestedLength === "long") {
      if (words < 200 || paragraphs < 3) {
        issues.push({
          code: "long_reply_underdeveloped",
          severity: "warning",
          message: "Long reply is underdeveloped for the selected length.",
          detail: `${words} words, ${paragraphs} paragraphs`,
        });
      }
      if (words > 800) {
        issues.push({
          code: "length_too_long",
          severity: "warning",
          message: "Long reply exceeds the selected length.",
          detail: `${words} words`,
        });
      }
      if (paragraphs > 6) {
        issues.push({
          code: "too_many_paragraphs",
          severity: "warning",
          message: "Long reply has too many paragraphs.",
          detail: `${paragraphs} paragraphs`,
        });
      }
    }
  }

  const names = normalizedNames(input.characterNames || []);
  const unquotedSegment = plainSegmentsOutsideNarration(trimmed).find(
    (segment) => /[A-Za-z]/.test(unquotedTextOutsideNarration(segment)),
  );
  if (unquotedSegment) {
    issues.push({
      code: "unquoted_text_outside_markers",
      severity: "warning",
      message:
        "Response has text outside *...* markers that is not wrapped as quoted speech.",
      detail: unquotedSegment.slice(0, 180),
    });
  }

  const unmarkedNarration = plainSegmentsOutsideNarration(trimmed).find(
    (segment) => plainSegmentLooksLikeNarration(segment, names),
  );
  if (unmarkedNarration) {
    issues.push({
      code: "plain_narration_outside_markers",
      severity: "warning",
      message:
        "Response appears to leave narration/action text outside *...* markers.",
      detail: unmarkedNarration.slice(0, 180),
    });
  }

  if (names.length > 0) {
    const previousOpeningNames = normalizedNames(
      input.previousOpeningNames || [],
    );
    const repeatedOpening = previousOpeningNames.find((name) =>
      startsWithName(trimmed, name),
    );
    if (repeatedOpening) {
      issues.push({
        code: "repeated_opening_character_name",
        severity: "warning",
        message:
          "Response opens with the same character name as the previous turn.",
        detail: repeatedOpening,
      });
    }

    const avoidOpeningNames = normalizedNames(input.avoidOpeningNames || []);
    const avoidedOpening = avoidOpeningNames.find((name) =>
      startsWithName(trimmed, name),
    );
    if (avoidedOpening) {
      issues.push({
        code: "overused_opening_character_name",
        severity: "warning",
        message:
          "Response opens with a character name that should be varied for this turn.",
        detail: avoidedOpening,
      });
    }

    const anyNameOpening = names.find((name) => startsWithName(trimmed, name));
    if (anyNameOpening && !repeatedOpening && !avoidedOpening) {
      issues.push({
        code: "overused_opening_character_name",
        severity: "warning",
        message:
          "Response opens with a known character name instead of a natural beat.",
        detail: anyNameOpening,
      });
    }

    const starts = sentenceStarts(trimmed);
    for (const name of names) {
      const m = matcher();
      const startRe = new RegExp(`^${m.nameBoundaryPattern(m.escapeRegExp(name))}`, "iu");
      for (let i = 1; i < starts.length; i++) {
        if (startRe.test(starts[i - 1]) && startRe.test(starts[i])) {
          issues.push({
            code: "consecutive_name_sentence_starts",
            severity: "warning",
            message:
              "Consecutive sentences start with the same character name.",
            detail: name,
          });
          i = starts.length;
          break;
        }
      }

      // Two mentions of a canonical name is NATURAL and is the anchor downstream
      // extraction (presence/codex/kinship) needs to see the world the player
      // just saw — only flag repetition that genuinely hurts readability (≥3),
      // and when the repair runs it must PRESERVE at least one full name anchor
      // (see the repair prompt) so hygiene improves readability without erasing
      // the very names the extractors rely on.
      const mentionCount = countOccurrences(trimmed, name);
      if (mentionCount >= 3) {
        issues.push({
          code: "repeated_full_character_name",
          severity: "warning",
          message:
            "Response repeats a full canonical character name too often for natural prose.",
          detail: `${name}: ${mentionCount}`,
        });
      }

      const shortName = shortNameFor(name);
      if (shortName && shortName.toLowerCase() !== name.toLowerCase()) {
        const shortMentionCount = countOccurrences(trimmed, shortName);
        if (shortMentionCount >= 3) {
          issues.push({
            code: "repeated_short_character_name",
            severity: "warning",
            message:
              "Response repeats a short character name too often for one turn.",
            detail: `${shortName}: ${shortMentionCount}`,
          });
        }
      }
    }

    const mentioned = names.filter((name) => {
      const re = matcher().nameRegex(name);
      return re.test(trimmed);
    });
    if (mentioned.length >= 4) {
      issues.push({
        code: "many_codex_names_mentioned",
        severity: "warning",
        message:
          "Response mentions many codex character names, which may indicate codex leakage.",
        detail: mentioned.slice(0, 8).join(", "),
      });
    }
  }

  return input.replyLanguage
    ? issues.filter((issue) => LANGUAGE_NEUTRAL_CODES.has(issue.code))
    : issues;
}

/**
 * Narration that leaves the third person on a third-person save. Reads
 * ENGLISH text only (the reply on an English save, the hidden English copy
 * otherwise): person is a closed grammatical class in English, and a
 * pro-drop language like Portuguese shows it only in the verb ending, which
 * the faithful copy turns into a pronoun. Narration spans only, so a
 * character saying "I" in dialogue never counts.
 */
export function narrationPersonIssues(input: {
  englishNarrative: string | null | undefined;
  playerAddressMode?: "you" | "role" | "self";
}): ProseHygieneIssue[] {
  if (input.playerAddressMode !== "role") return [];
  const text = String(input.englishNarrative || "");
  if (!text.trim()) return [];
  const narration = (text.match(/\*[^*\n]+\*/g) || []).join(" ");
  const first = /\b(?:I|[Mm]e|[Mm]y|[Mm]ine|[Mm]yself)\b/.test(narration);
  const second = /\b(?:[Yy]ou|[Yy]our|[Yy]ours|[Yy]ourself|[Yy]ourselves)\b/.test(
    narration,
  );
  if (!first && !second) return [];
  return [
    {
      code: "narration_person_drift",
      severity: "warning",
      message: "Narration left the third person.",
      detail: [first && "first", second && "second"].filter(Boolean).join(", "),
    },
  ];
}

/**
 * HOUSE PROSE FORMAT, ENFORCED STRUCTURALLY.
 *
 * The narrator is asked for exactly one shape (`RESPONSE FORMAT` in
 * `prompt-builder`): only the words spoken ALOUD sit in double quotes, and every
 * other word — scene, action, body language, and the dialogue attribution
 * itself — sits in single-asterisk italics. Models drift from it in two ways,
 * and both keep the marker counts BALANCED and keep quoted speech OUTSIDE the
 * markers, which is why `validateProseHygiene` never saw them:
 *
 *   *My grip tightens, pulling your head back. "You're eager, aren't you?"*
 *   *I hiss, my fangs grazing your skin. "Mine,"* I snarl, my eyes on yours.
 *
 * In the first, speech is inside the italic run (so a renderer paints it as
 * narration). In the second, the attribution is left as plain text (so it is
 * painted as speech) — and the run closes through the quote. Neither is a word
 * problem, so neither can be fixed by asking the model again: the markers are
 * moved here, deterministically, around words that are never rewritten.
 *
 * The rules are structural, not a phrase list:
 *   - while an italic run is open, an opening quote closes the run first and the
 *     run reopens after the quote (whitespace goes OUTSIDE the markers);
 *   - any word left outside markers and not inside quotes is narration, so it is
 *     wrapped in italics;
 *   - a `**`/`***` run counts as ONE marker, curly quotes become `"`;
 *   - two adjacent markers never collapse into an empty `**` pair.
 *
 * It runs incrementally so the live stream can use the very same rules: the
 * streaming caller gets the fix as the words arrive instead of after the turn,
 * and a chunk boundary can never change the result.
 */
type ProseFormatState =
  /** Between runs: separators, or the start of a plain narration stretch. */
  | "outside"
  /** Inside a run the model opened itself. */
  | "italics"
  /** Inside the italic run this normaliser opened around plain narration. */
  | "auto"
  /** Inside quoted speech. */
  | "speech"
  /** Right after a quote that interrupted an italic run; decides the reopen. */
  | "pending";

export interface ProseFormatNormalizer {
  /** Feed the next piece of prose; returns the text safe to show so far. */
  push(chunk: string): string;
  /** Close any run this normaliser opened; returns the remaining text. */
  end(): string;
}

const FORMAT_SPACE = /\s/u;
const FORMAT_WORD = /[\p{L}\p{N}\p{M}]/u;

export function makeProseFormatNormalizer(): ProseFormatNormalizer {
  let out = "";
  let published = 0;
  let state: ProseFormatState = "outside";
  /** Whitespace whose side of the next marker is not decided yet. */
  let held = "";
  /** A `*` waiting for its neighbour, so a run of asterisks is ONE marker. */
  let starHeld = false;
  /** The quote we are inside began inside an italic run. */
  let reopenAfterQuote = false;
  let closed = false;

  const take = (): string => {
    const delta = out.slice(published);
    published = out.length;
    return delta;
  };
  const flushHeld = (): void => {
    if (!held) return;
    out += held;
    held = "";
  };

  const marker = (): void => {
    // Asterisks inside a spoken line are literal text, not narration markers.
    if (state === "speech") {
      out += "*";
      return;
    }
    if (state === "outside") {
      out += "*";
      state = "italics";
      return;
    }
    if (state === "italics") {
      out += "*";
      flushHeld();
      state = "outside";
      return;
    }
    if (state === "auto") {
      // The model's own run continues the narration we already wrapped: absorb
      // it rather than closing and reopening, which would emit an empty `**`.
      // Held whitespace stays held: if the run closes next, its marker must sit
      // before that space (`purr,* "`), never after it (`purr, *"`).
      state = "italics";
      return;
    }
    // The run the quote interrupted ends here; its close marker is this one.
    flushHeld();
    state = "outside";
  };

  const step = (c: string): void => {
    const quote = c === '"' || c === "“" || c === "”";

    if (state === "speech") {
      if (quote) {
        out += '"';
        state = reopenAfterQuote ? "pending" : "outside";
      } else {
        out += c;
      }
      return;
    }

    if (state === "pending") {
      if (FORMAT_SPACE.test(c)) {
        held += c;
        return;
      }
      if (quote) {
        // Two quoted lines in a row stay speech; nothing to reopen between them.
        flushHeld();
        out += '"';
        state = "speech";
        return;
      }
      if (FORMAT_WORD.test(c)) {
        flushHeld();
        out += "*";
        state = "italics";
        out += c;
        return;
      }
      flushHeld();
      out += c;
      return;
    }

    if (state === "italics") {
      if (FORMAT_SPACE.test(c)) {
        held += c;
        return;
      }
      if (quote) {
        out += "*";
        flushHeld();
        out += '"';
        state = "speech";
        reopenAfterQuote = true;
        return;
      }
      flushHeld();
      out += c;
      return;
    }

    if (state === "auto") {
      // A line break ends a plain narration stretch, so no marker can ever sit
      // across one (the choices sentinel arrives on its own line).
      if (c === "\n") {
        out += "*";
        flushHeld();
        out += c;
        state = "outside";
        return;
      }
      if (FORMAT_SPACE.test(c)) {
        held += c;
        return;
      }
      if (quote) {
        out += "*";
        flushHeld();
        out += '"';
        state = "speech";
        reopenAfterQuote = false;
        return;
      }
      flushHeld();
      out += c;
      return;
    }

    // outside
    if (FORMAT_SPACE.test(c)) {
      out += c;
      return;
    }
    if (quote) {
      out += '"';
      state = "speech";
      reopenAfterQuote = false;
      return;
    }
    if (FORMAT_WORD.test(c)) {
      out += "*";
      state = "auto";
      out += c;
      return;
    }
    out += c;
  };

  const feed = (c: string): void => {
    if (c === "*") {
      if (!starHeld) {
        starHeld = true;
        return;
      }
      starHeld = false;
      marker();
      return;
    }
    if (starHeld) {
      starHeld = false;
      marker();
    }
    step(c);
  };

  return {
    push(chunk: string): string {
      if (closed) return "";
      for (const c of String(chunk || "")) feed(c);
      return take();
    },
    end(): string {
      if (!closed) {
        closed = true;
        if (starHeld) {
          starHeld = false;
          marker();
        }
        // Close only the run we opened. An unbalanced run the model wrote is
        // left exactly as it was: inventing a close would change its meaning.
        if (state === "auto") {
          out += "*";
          state = "outside";
        }
        flushHeld();
      }
      return take();
    },
  };
}

export function normalizeProseFormat(narrative: string): string {
  const normalizer = makeProseFormatNormalizer();
  return normalizer.push(String(narrative || "")) + normalizer.end();
}

/**
 * One name for "make these markers say what they mean": straight quotes, one
 * marker per asterisk run, quotes out of italic runs, plain narration italicised.
 */
export function normalizeNarrationMarkers(narrative: string): string {
  return normalizeProseFormat(narrative);
}

/**
 * Short is a one-paragraph mode. Models often produce the right amount of
 * prose but split a single compact beat across two visual paragraphs. Joining
 * those paragraph breaks is deterministic, preserves every word/fact/marker,
 * and avoids spending a second model call merely to fix layout.
 */
function normalizeLengthLayout(narrative: string, messageLength?: MessageLength): string {
  const normalized = normalizeNarrationMarkers(narrative).trim();
  if (messageLength !== "short") return normalized;
  return normalized.replace(/\n\s*\n+/g, " ").replace(/[ \t]{2,}/g, " ").trim();
}

export function repairAddressRule(
  input: Pick<ProseHygieneInput, "replyLanguage" | "playerAddressMode">,
): string {
  if (input.replyLanguage) {
    return (
      '- Preserve immersive protagonist address. Never call the visible protagonist "player" or "user". ' +
      (input.playerAddressMode === "self"
        ? "Keep the narration in the first person of the protagonist, in that language's first-person forms."
        : input.playerAddressMode === "you"
          ? "Keep addressing the player in the second person, in that language's second-person forms."
          : "Keep the narration in the third person about the protagonist, in that language's third-person forms; never first- or second-person forms, even where the language drops the pronoun.")
    );
  }
  return `- Preserve immersive protagonist address. Never call the visible protagonist "player" or "user". ${input.playerAddressMode === "self" ? 'Refer to myself as I/me/my in narration.' : input.playerAddressMode === "you" ? 'Refer to them as "you" in both dialogue and narration.' : 'Refer to them by canonical name or natural third-person pronouns.'}`;
}

export async function repairProseHygiene(
  input: ProseHygieneInput & { model: string },
): Promise<{
  narrative: string;
  issues: ProseHygieneIssue[];
  repaired: boolean;
}> {
  const normalized = normalizeLengthLayout(input.narrative, input.messageLength);
  const initialIssues = validateProseHygiene({
    narrative: normalized,
    characterNames: input.characterNames,
    messageLength: input.messageLength,
    playerAddressMode: input.playerAddressMode,
    previousOpeningNames: input.previousOpeningNames,
    avoidOpeningNames: input.avoidOpeningNames,
    replyLanguage: input.replyLanguage,
  });
  if (!initialIssues.some((issue) => REPAIRABLE_CODES.has(issue.code))) {
    return {
      narrative: normalized,
      issues: initialIssues,
      repaired: normalized !== input.narrative.trim(),
    };
  }

  const replyLanguageName = input.replyLanguageName || input.replyLanguage || ''
  // Non-English reply: name the language and forbid translating the rewrite.
  // The English-only wording goes with it — an English sample sentence and
  // English pronouns ("you"/"I") are the ways a rewrite gets pulled back into
  // English. The address rule stays, stated in the language's own person forms.
  // An English reply adds no line and keeps both prescriptions verbatim.
  const replyLanguageRule = input.replyLanguage
    ? `- The story prose is in ${replyLanguageName}. The rewrite must stay in ${replyLanguageName}; never translate it into English.\n`
    : ''
  const spokenQuoteRule = input.replyLanguage
    ? '- Spoken aloud words must be wrapped in double quotes.'
    : '- Spoken aloud words must be wrapped in double quotes, like "I missed you."'
  const addressRule = repairAddressRule(input)

  const repairPrompt = `Rewrite the story prose below to fix formatting and name hygiene only.

Rules:
${replyLanguageRule}- Keep the same events, facts, speaker intent, emotional beat, and approximate length.
${spokenQuoteRule}
- All narration, action, body language, inner thought, and dialogue attribution must be inside single asterisks, like *she says softly*.
- Scene description and atmospheric prose are narration. They must also be inside single asterisks.
- Text outside asterisks must be quoted speech only.
- Do not use double asterisks.
- Natural conversation flow is mandatory. Character-name repetition is a quality failure.
- Use a character's name only when needed for clarity: first entrance, reintroduction, direct address, multiple ambiguous actors, or explicit contrast.
- If the character is already clear, remove the name and use pronouns, role descriptors, action, body language, silence, setting, or dialogue.
- Avoid full canonical names in ordinary narration. If a name is unavoidable, prefer a short first name unless formality or disambiguation truly requires the full name.
- PRESERVE AT LEAST ONE FULL CANONICAL NAME per character who appears. Never reduce a character to zero name mentions — readers need a clear anchor for who is in the scene, and the same prose feeds downstream world-state extraction (presence, codex, kinship) which needs the canonical spelling to survive. Only remove REDUNDANT repeats beyond the first clear one; keep the first entrance or reintroduction mention.
- Do not start consecutive sentences with the same character name.
- If the previous turn opened with a character name, do not open this rewrite with that same name.
- Do not open this rewrite with any name listed as an opening to avoid; begin with pronoun, action, body language, speech, or setting instead.
- In one-on-one beats, names should be almost absent after the character is established.
- In multi-character beats, use names only to restore clarity, then return to pronouns and distinct actions.
- Finish cleanly. Do not end mid-sentence, on a dangling connector, or with unbalanced quotes/asterisks.
${addressRule}
- Obey the selected reply length as a quality requirement:
  - short = 1 short paragraph, about 2-4 sentences; concise but complete.
  - medium = about 2-3 short paragraphs; vivid but not bloated.
  - long = about 3-5 developed paragraphs; richer sensory detail/interiority without padding.
- If adjusting length, do not add new facts, new characters, new lore, new danger, new romance escalation, or new decisions just to hit the target.
- Return only the revised story prose.

Known character names to avoid overusing: ${(input.characterNames || []).filter(Boolean).join(", ") || "(none)"}
Previous opening names to avoid repeating at the start: ${(input.previousOpeningNames || []).filter(Boolean).join(", ") || "(none)"}
Openings to avoid for this turn: ${(input.avoidOpeningNames || []).filter(Boolean).join(", ") || "(none)"}
Selected reply length: ${input.messageLength || "medium"}
Player address mode: ${input.playerAddressMode || "you"}

Story prose:
${normalized}`;

  try {
    const repaired = normalizeLengthLayout(
      (
        await callLLM({
          model: input.model,
          messages: [{ role: "user", content: repairPrompt }],
          temperature: 0.2,
          maxTokens: Math.max(300, Math.ceil(normalized.length / 3)),
        })
      ).trim(),
      input.messageLength,
    );
    const repairedIssues = validateProseHygiene({
      narrative: repaired,
      characterNames: input.characterNames,
      messageLength: input.messageLength,
      playerAddressMode: input.playerAddressMode,
      previousOpeningNames: input.previousOpeningNames,
      avoidOpeningNames: input.avoidOpeningNames,
      replyLanguage: input.replyLanguage,
    });
    // A cosmetic rewrite that leaves the validation score unchanged is not a
    // repair. Keeping it used to let a second model rephrase a response while
    // preserving the exact formatting/length defect it was asked to remove.
    if (repaired && issueScore(repairedIssues) < issueScore(initialIssues)) {
      return {
        narrative: repaired,
        issues: repairedIssues,
        repaired: repaired !== input.narrative.trim(),
      };
    }
  } catch {
    // Fall through to the normalized original; hygiene is advisory if repair fails.
  }

  return {
    narrative: normalized,
    issues: initialIssues,
    repaired: normalized !== input.narrative.trim(),
  };
}
