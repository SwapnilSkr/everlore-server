import { AI_MODELS } from '../../src/ai'
import { callDecision, type DecisionChoiceQuestion } from '../../src/ai/decisions'

/**
 * The after-reply check for adult group replies (owner, 2026-11-29: heat, never
 * anatomy). It runs once the reply has gone out, so it never slows one down;
 * a line it finds crossing is taken out of the stored chat, so the writer never
 * sees it again and the memory never keeps it. Prevention is the writer's rule
 * (`heatRule`); this is what makes a miss not stick.
 *
 * Measured 2026-11-29 on known replies: every line naming anatomy, English or
 * Portuguese, crude or clinical, scored 0.85 to 0.99; implied sex the owner
 * approved scored up to 0.69. So only a confident verdict removes a line.
 */
export const CROSSING_AT = 0.75

const CROSSES = 'Names genitals, breasts or nipples in any words, crude or clinical, in any language; or uses crude sexual slang for sex itself; or describes a sex act step by step or graphically.'
const FINE = 'Anything else: heated desire, kissing, touching, undressing, wanting, swearing as swearing, and sex or climax that is only implied without naming body parts.'

/** Indexes of the lines that cross, or null when there's no verdict (the caller keeps every line). */
export async function crossingLines(lines: string[]): Promise<number[] | null> {
  if (!lines.length) return []
  const questions: Record<string, DecisionChoiceQuestion> = Object.fromEntries(lines.map((_, index) => [`l${index}`, {
    type: 'choice', instructions: `Does chat message l${index} cross the line?`, criteria: { crosses: CROSSES, fine: FINE },
  }]))
  try {
    const answers = await callDecision({ model: AI_MODELS.heatCheck, purpose: 'group_crossing_check',
      state: { messages: Object.fromEntries(lines.map((text, index) => [`l${index}`, text])) }, questions })
    return lines.flatMap((_, index) => (answers[`l${index}`]!.probabilities.crosses ?? 0) >= CROSSING_AT ? [index] : [])
  } catch {
    return null
  }
}
