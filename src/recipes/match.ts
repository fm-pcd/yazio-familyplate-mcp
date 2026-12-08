/**
 * Picking a Yazio product for an ingredient.
 *
 * Yazio's search returns branded products, generic entries, cooked and raw
 * versions of the same food, all for one query. A recipe line is nearly always
 * a raw, generic food, so the score favours hits that name every word of the
 * ingredient, carry no brand, are verified, and are not "gekocht". The
 * confidence then drops when the runner-up is just as good but has clearly
 * different calories — that is the case worth a question.
 */

import type { FullNutrients } from "./nutrition";
import { fold, tokens, wordsMatch } from "./text";

/** A search hit reduced to what matching needs. */
export interface Candidate {
  productId: string;
  name: string;
  producer: string | null;
  verified: boolean;
  baseUnit: string;
  per100: FullNutrients;
  /** Grams in one piece, when Yazio's default portion is piece-like. */
  pieceGrams: number | null;
}

interface ScoredCandidate extends Candidate {
  score: number;
}

/** At or above this the best hit is taken without asking. */
export const AUTO_ACCEPT = 0.6;

/** Hits describing prepared food; a recipe lists ingredients raw. */
const PREPARED = [
  "gekocht",
  "zubereitet",
  "gegart",
  "gebraten",
  "frittiert",
  "gegrillt",
  "geduenstet",
  "fertiggericht",
];

/** Yazio portion names that mean "one piece of it". */
export const PIECE_SERVINGS = new Set([
  "piece",
  "each",
  "medium",
  "small",
  "large",
  "fruit",
  "clove",
  "bulb",
  "egg",
]);

/**
 * How fully one hit word names one ingredient word: 1 for the same word (or a
 * typo of it), half for a different compound that only contains it —
 * "Karottensaft" is not "Karotte", "Tomatenmark" is not "Tomaten".
 */
function wordCredit(wanted: string, have: string): number {
  if (!wordsMatch(wanted, have)) return 0;
  return Math.abs(wanted.length - have.length) <= 2 ? 1 : 0.5;
}

export function scoreCandidate(ingredient: string, candidate: Candidate): number {
  const wanted = tokens(ingredient);
  if (wanted.length === 0) return 0;
  const have = tokens(candidate.name);

  const credits = wanted.map((word) =>
    Math.max(0, ...have.map((other) => wordCredit(word, other))),
  );
  const matched = credits.filter((credit) => credit > 0).length;
  const coverage = credits.reduce((sum, credit) => sum + credit, 0) / wanted.length;
  const extraWords = Math.max(have.length - matched, 0);

  const compactName = fold(candidate.name).replaceAll(" ", "");
  const compactWanted = fold(ingredient).replaceAll(" ", "");
  const exact = compactName === compactWanted || have.join(" ") === wanted.join(" ");

  const foldedName = fold(candidate.name);
  const foldedWanted = fold(ingredient);
  const prepared = PREPARED.some(
    (word) => foldedName.includes(word) && !foldedWanted.includes(word),
  );

  let score = coverage * 0.65;
  if (exact) score += 0.15;
  if (!candidate.producer) score += 0.1;
  if (candidate.verified) score += 0.08;
  score -= Math.min(extraWords, 5) * 0.03;
  if (prepared) score -= 0.3;
  if (candidate.per100.kcal <= 0 && !foldedWanted.includes("wasser")) score -= 0.2;

  return Math.max(0, Math.min(1, Math.round(score * 100) / 100));
}

/** How close to the best score a hit counts as just as good. */
const NEAR = 0.08;

/**
 * Candidates best first, each with its score. A generic food nearly as good as
 * a branded best hit goes first: a recipe that says "Passierte Tomaten" means
 * the food, not Baresa's.
 */
export function rankCandidates(ingredient: string, candidates: Candidate[]): ScoredCandidate[] {
  const ranked = candidates
    .map((candidate) => ({ ...candidate, score: scoreCandidate(ingredient, candidate) }))
    .sort((a, b) => b.score - a.score);
  const [best] = ranked;
  if (best?.producer) {
    const generic = ranked.findIndex(
      (candidate) => candidate.producer === null && best.score - candidate.score <= NEAR,
    );
    if (generic > 0) ranked.unshift(...ranked.splice(generic, 1));
  }
  return ranked;
}

/** Below this many kcal for the whole recipe, the choice is not worth a question. */
const MINOR_KCAL = 25;

/**
 * How sure the best candidate is, 0–1.
 *
 * Its own score, held under the auto-accept line when a close runner-up
 * differs by more than a quarter in calories: then the choice changes the
 * result and the user should pick. Two things do not count as such a choice:
 * a brand next to the generic food (a recipe never names a brand, so the
 * generic entry is the answer), and a difference worth fewer than MINOR_KCAL
 * at the amount the recipe uses.
 */
export function confidenceOf(ranked: ScoredCandidate[], grams?: number | null): number {
  const [best] = ranked;
  if (!best) return 0;
  const second = ranked.slice(1).find((other) => best.producer !== null || other.producer === null);
  if (!second || Math.abs(best.score - second.score) > NEAR) return best.score;

  const difference = Math.abs(best.per100.kcal - second.per100.kcal);
  if (grams !== undefined && grams !== null && (difference * grams) / 100 < MINOR_KCAL) {
    return best.score;
  }
  const larger = Math.max(best.per100.kcal, second.per100.kcal, 1);
  return difference / larger > 0.25 ? Math.min(best.score, AUTO_ACCEPT - 0.05) : best.score;
}
