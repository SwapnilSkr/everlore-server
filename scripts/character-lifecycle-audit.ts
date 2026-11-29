/**
 * Character lifecycle — the one extractor whose write cannot be undone.
 *
 * `applyLifecycleDeltas` sets `life_state: 'deceased'` and only an explicit
 * resurrection may clear it. A dead card is dropped from the context packet
 * entirely, so the person stops being a KNOWN character: they can no longer be
 * admitted to a scene, they vanish from Bonds, and every later turn treats them
 * as an unknown walk-on. Being wrong here is permanent and total.
 *
 * Every case below is a real live turn. All three killed a character who was
 * alive and speaking, and one of them buried a man on a sentence about a
 * different person entirely.
 */
import { verifyDeathCitation, findAuthoredCitation } from '../worker/lib/character-lifecycle-extractor'
import { excerptNamesPerson } from '../worker/lib/scene-endpoint-adjudicator'

let pass = 0
let fail = 0
function check(label: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++
  else {
    fail++
    console.log(`  FAIL ${label}\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`)
  }
}

console.log('the excerpt must name the person it buries:')
check(
  'a pronoun about a PILING does not kill the harbourmaster',
  verifyDeathCitation({
    name: 'Ollen',
    aliases: ['Harbourmaster'],
    evidence: 'The mud took it last full moon.',
    prose: 'Wick looked at the gap in the pilings. The mud took it last full moon.',
  }),
  false,
)
check(
  'a sentence about ANOTHER character does not kill this one',
  verifyDeathCitation({
    name: 'Marn',
    aliases: ['mudlark'],
    evidence: "The Harbourmaster's gone, remember?",
    prose: 'The mudlark shrugged. "The Harbourmaster\'s gone, remember?"',
  }),
  false,
)

console.log('\na death asserted only in dialogue is a claim, not a fact:')
check(
  'a floor manager who walked upstairs is not dead',
  verifyDeathCitation({
    name: 'Deshi',
    aliases: ['Deshi'],
    evidence: "Deshi's gone back up.",
    prose: 'Marn glanced at the stair. "Deshi\'s gone back up."',
  }),
  false,
)
check(
  'a character claiming a death in dialogue does not establish it',
  verifyDeathCitation({
    name: 'Ollen',
    aliases: [],
    evidence: 'Ollen is dead.',
    prose: 'Marn spat into the water. "Ollen is dead. Has been for a week."',
  }),
  false,
)

console.log('\nthe death must be predicated of the person, not of the furniture:')
check(
  'a steward left alone by a DEAD HEARTH is not dead',
  verifyDeathCitation({
    name: 'Tomas',
    aliases: ['the steward'],
    evidence: "The sound of Kael's footsteps fades down the stone stairwell, leaving the steward alone by the dead hearth.",
    prose: "The sound of Kael's footsteps fades down the stone stairwell, leaving the steward alone by the dead hearth.",
  }),
  false,
)
check(
  'a mortician is not a corpse',
  verifyDeathCitation({
    name: 'Rhea',
    aliases: [],
    evidence: "Rhea's busy with the dead.",
    prose: "He shrugged. \"Rhea's busy with the dead.\"",
  }),
  false,
)
check(
  'a ledger that will not matter does not kill its owner',
  verifyDeathCitation({
    name: 'Bram',
    aliases: [],
    evidence: "Bram's numbers won't matter.",
    prose: "\"Midnight,\" he said. \"Bram's numbers won't matter.\"",
  }),
  false,
)

console.log('\nwhat a real narrated death still looks like:')
check(
  'the narrator killing a named character passes',
  verifyDeathCitation({
    name: 'Ollen',
    aliases: ['Harbourmaster'],
    evidence: 'Ollen died before the tide turned',
    prose: 'Ollen died before the tide turned, and no one came to move him.',
  }),
  true,
)
check(
  'an alias in the narration is enough',
  verifyDeathCitation({
    name: 'Ollen',
    aliases: ['Harbourmaster'],
    evidence: 'The Harbourmaster was dead when they found him',
    prose: 'The Harbourmaster was dead when they found him, still holding the seal.',
  }),
  true,
)
check(
  'a span straddling a quote and its narration still counts',
  verifyDeathCitation({
    name: 'Tomas',
    aliases: [],
    evidence: 'Tomas was already cold',
    prose: '"Too late," she said. Tomas was already cold by the time they reached the hearth.',
  }),
  true,
)

// A death is narrated by naming the person ONCE and then pronouncing them, so
// the sentence that names them is rarely the one the excerpt opens on. Testing
// the excerpt whole anchored the subject-predicate check to its head and
// refused a beam-crushing death the model reported at confidence 1.0 — found
// live, on a turn written to be as unambiguous as a death can be.
check(
  'the naming sentence need not be the first one in the excerpt',
  verifyDeathCitation({
    name: 'Marn',
    aliases: ['mudlark'],
    evidence:
      'He didn\u2019t cry out; he just went still. Wick knelt in the settling dust, his hands already slick with something warm and dark. Marn\u2019s sharp eyes were open, fixed on nothing.',
    prose:
      'It struck Marn squarely across the shoulders, driving him into the granary floor. He didn\u2019t cry out; he just went still. Wick knelt in the settling dust, his hands already slick with something warm and dark. Marn\u2019s sharp eyes were open, fixed on nothing.',
  }),
  true,
)
// …and widening the excerpt must not widen what qualifies: the name and the
// predicate have to land in the SAME sentence, or "Marn stood by the door"
// beside any dying thing at all would bury him.
check(
  'a paragraph of pronouns that never names them is still refused',
  verifyDeathCitation({
    name: 'Marn',
    aliases: [],
    evidence: 'He didn\u2019t cry out; he just went still. The dust settled over him.',
    prose: 'He didn\u2019t cry out; he just went still. The dust settled over him.',
  }),
  false,
)

// Asked for a contiguous span, the model returns the death's sentences with the
// scene-setting between them dropped — real sentences joined by a seam that was
// never in the prose. Requiring the whole excerpt to be verbatim recorded ZERO
// of two unambiguous live deaths. Per sentence, the fabricated join is the only
// thing discarded.
check(
  'a stitched excerpt still counts through the sentences that are real',
  verifyDeathCitation({
    name: 'Deshi',
    aliases: [],
    evidence:
      'Deshi\u2019s footing was already gone. The surface closed over him without a ripple. Deshi did not come up.',
    prose:
      'Wick turned toward him, but Deshi\u2019s footing was already gone. He didn\u2019t shout. The surface closed over him without a ripple. Wick stood alone on the stair. Deshi did not come up.',
  }),
  true,
)
// …but a sentence the narrator never wrote cannot bury anyone, however real the
// rest of the excerpt is.
check(
  'a fabricated sentence in the excerpt buries nobody on its own',
  verifyDeathCitation({
    name: 'Ollen',
    aliases: [],
    evidence: 'The tide was out. Ollen was dead by morning.',
    prose: 'The tide was out. Wick counted the seals alone.',
  }),
  false,
)

// Asked for one sentence, the model returns a clause with a period stuck on the
// end. The span must still be the narrator's own words.
check(
  'a trailing period the model added does not break the excerpt',
  verifyDeathCitation({
    name: 'Marn',
    aliases: [],
    evidence: 'Marn did not come up.',
    prose: 'Wick stood alone on the stair. Marn did not come up, and the tide went on ebbing.',
  }),
  true,
)
// Where the narrator only shows someone ELSE looking at the body, this abstains
// — the subject of "Bryn's body slumped against the crates" is the body, and
// Maker is the one doing the seeing. Reaching that death would mean teaching the
// predicate check which nouns are parts of a person, which is the content-list
// judgement this whole stack exists to avoid, and it is the same reach that let
// a DEAD HEARTH bury a living steward. The codex still carries the death in
// prose; the ledger abstains. Deaths cannot be undone by a later turn, so the
// ledger's default is to say nothing.
check(
  'a body observed by someone else is not a citation',
  verifyDeathCitation({
    name: 'Bryn',
    aliases: [],
    evidence: 'Bryn\u2019s body slumped against the crates.',
    prose: 'Maker froze, his eyes locked on Bryn\u2019s body slumped against the crates.',
  }),
  false,
)
check(
  'trimming punctuation does not let a rewritten span through',
  verifyDeathCitation({
    name: 'Bryn',
    aliases: [],
    evidence: 'Bryn\u2019s body lay against the crates.',
    prose: 'Maker froze, his eyes locked on Bryn\u2019s body slumped against the crates.',
  }),
  false,
)

console.log('\nthe player\u2019s pen, and taking a death back:')
// The player authored it inside *asterisks*, so there is no witness to
// cross-examine — they are the author. The excerpt must be their own words and
// must name the person; that is the whole test. A subject-predicate check here
// would refuse "*the knife goes into Marn's throat*", which is the player
// plainly killing someone.
check(
  'the player writes someone dead, in their own words',
  findAuthoredCitation({
    name: 'Marn',
    aliases: [],
    evidence: "the knife goes into Marn's throat",
    text: "the knife goes into Marn's throat",
  }),
  "the knife goes into Marn's throat",
)
check(
  'the player writes someone back up off the floor',
  findAuthoredCitation({
    name: 'Marn',
    aliases: [],
    evidence: 'Marn coughs and sits up.',
    text: 'Marn coughs and sits up.',
  }),
  'Marn coughs and sits up.',
)
// Even the player's pen has to be POINTED at someone. Words that name nobody
// cannot move anybody's state, or the wrong person gets buried.
check(
  'words that name nobody move nobody',
  findAuthoredCitation({ name: 'Marn', aliases: [], evidence: 'the knife goes in', text: 'the knife goes in' }),
  null,
)
// …and it has to be what they actually wrote, not what a model remembered.
check(
  'a sentence the player never wrote is not their pen',
  findAuthoredCitation({
    name: 'Marn',
    aliases: [],
    evidence: 'Marn is alive.',
    text: 'I look at the water where he went under.',
  }),
  null,
)
// A REVIVAL from narration takes the lenient path too. Bringing someone back
// only restores them, so it is not held to the bar that burying them is —
// the two mistakes do not cost the same.
check(
  'the story reveals the body was somebody else',
  findAuthoredCitation({
    name: 'Marn',
    aliases: [],
    evidence: "The dead man in the coat was not Marn.",
    text: "They turned the body over. The dead man in the coat was not Marn.",
  }),
  'The dead man in the coat was not Marn.',
)
check(
  'a wound that turns out to be survivable',
  findAuthoredCitation({
    name: 'Deshi',
    aliases: [],
    evidence: 'Deshi was still breathing when they pulled him out.',
    text: 'Deshi was still breathing when they pulled him out.',
  }),
  'Deshi was still breathing when they pulled him out.',
)

console.log('\na death sentence that says "he" points back to the nearest named person:')
// Hand-labelled set, 2026-11-29: requiring the name in the death sentence
// refused 7 of 8 English deaths the model had found.
const HARLAN = '*Harlan takes the arrow meant for you. It catches him under the collarbone and he folds against the cart wheel, breath rattling once, twice, then not at all.* "Harlan!" *Wren is at his side before you can move.*'
check(
  'an arrow death told with "him" and "he" is recorded',
  verifyDeathCitation({
    name: 'Harlan',
    evidence: 'It catches him under the collarbone and he folds against the cart wheel, breath rattling once, twice, then not at all.',
    prose: HARLAN,
    cast: ['Harlan', 'Wren', 'Aria'],
  }),
  true,
)
check(
  'the antecedent may be two sentences back',
  verifyDeathCitation({
    name: 'Lord Vance',
    evidence: 'He tries to stand, knocks the chair over, and is dead before he reaches the floor.',
    prose: '*Lord Vance sets down the goblet, frowns, and presses a hand to his throat. His face goes the colour of old wax. He tries to stand, knocks the chair over, and is dead before he reaches the floor.*',
    cast: ['Lord Vance', 'Sera', 'Tobin'],
  }),
  true,
)
check(
  'a Portuguese death told with "ele" is recorded',
  verifyDeathCitation({
    name: 'Joaquim',
    evidence: 'ele está morto na areia, os olhos abertos para o céu.',
    prose: '*A onda leva o barco contra as pedras. Joaquim é atirado ao mar e não volta à superfície. Quando o encontram, ao amanhecer, ele está morto na areia, os olhos abertos para o céu.*',
    cast: ['Joaquim', 'Rita'],
  }),
  true,
)
check(
  'the "he" belongs to whoever was named last, not to this person',
  verifyDeathCitation({
    name: 'Harlan',
    evidence: 'He goes still against the wheel.',
    prose: 'Harlan shouts a warning. Wren runs for the cart. He goes still against the wheel.',
    cast: ['Harlan', 'Wren'],
  }),
  false,
)
check(
  'the "he" is ambiguous when the last naming sentence names two people',
  verifyDeathCitation({
    name: 'Harlan',
    evidence: 'He goes still against the wheel.',
    prose: 'Harlan and Wren reach the cart together. He goes still against the wheel.',
    cast: ['Harlan', 'Wren'],
  }),
  false,
)
check(
  'a protagonist named last owns the "she", not the NPC before her',
  verifyDeathCitation({
    name: 'Harlan',
    evidence: 'She is dead before she reaches the floor.',
    prose: 'Harlan raises the cup. Aria drinks first. She is dead before she reaches the floor.',
    cast: ['Harlan', 'Aria'],
  }),
  false,
)
check(
  'a sentence naming someone else is about them, whatever its pronouns',
  verifyDeathCitation({
    name: 'Harlan',
    evidence: 'Wren lets her breath go and is gone into the night.',
    prose: 'Harlan slumps by the fire. Wren lets her breath go and is gone into the night.',
    cast: ['Harlan', 'Wren'],
  }),
  false,
)
check(
  '"it" is not a person: the piling still does not kill the harbourmaster',
  verifyDeathCitation({
    name: 'Ollen',
    evidence: 'The mud took it last full moon.',
    prose: 'Ollen looked at the gap in the pilings. The mud took it last full moon.',
    cast: ['Ollen', 'Wick'],
  }),
  false,
)
check(
  'a "he" inside dialogue is still a claim, not a fact',
  verifyDeathCitation({
    name: 'Ollen',
    evidence: 'He is dead.',
    prose: 'Ollen walked out at dawn. Marn spat into the water. "He is dead. Has been for a week."',
    cast: ['Ollen', 'Marn'],
  }),
  false,
)

console.log('\nnames with accents, and quotes with markup:')
check(
  'a name that starts with an accent is a name ("Íker")',
  verifyDeathCitation({
    name: 'Íker',
    evidence: 'Íker y Nerea caen con él al barranco, y sus gritos se apagan antes de llegar al fondo.',
    prose: '*El puente se parte en dos. Íker y Nerea caen con él al barranco, y sus gritos se apagan antes de llegar al fondo.*',
    cast: ['Íker', 'Nerea', 'Sol'],
  }),
  true,
)
check(
  'a death of a name ending in an accent is recorded ("José")',
  verifyDeathCitation({ name: 'José', evidence: 'José cae y ya no respira.', prose: '*José cae y ya no respira.*', cast: ['José', 'Sol'] }),
  true,
)
check('a name that ends with an accent is a name ("José")', excerptNamesPerson('José', 'José cae al suelo.'), true)
check('an accented name is still a whole word ("Joséfa" is not José)', excerptNamesPerson('José', 'Joséfa cae al suelo.'), false)
check(
  'a quote pasted as "*...her chest stops rising.*" is found in the narration',
  verifyDeathCitation({
    name: 'Old Bess',
    evidence: '*...her chest stops rising.*',
    prose: '*The candle burns down to a stub. Somewhere past midnight Old Bess squeezes your hand, smiles at something over your shoulder, and her chest stops rising.* *Corin, asleep in the chair by the door, does not wake until dawn.*',
    cast: ['Old Bess', 'Corin'],
  }),
  true,
)
check(
  'the player\'s own "she" points back to the person they named',
  findAuthoredCitation({
    name: 'Mira',
    evidence: 'She stops breathing in my arms.',
    text: 'I pull Mira out of the river.\nShe stops breathing in my arms.',
    cast: ['Mira', 'Corin'],
  }),
  'She stops breathing in my arms.',
)
check(
  'the player\'s "she" is not this person when someone else was named last',
  findAuthoredCitation({
    name: 'Mira',
    evidence: 'She stops breathing in my arms.',
    text: 'I pull Mira out of the river.\nCorin\'s sister falls beside us.\nShe stops breathing in my arms.',
    cast: ['Mira', 'Corin'],
  }),
  null,
)

console.log(`\ncharacter lifecycle audit: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
