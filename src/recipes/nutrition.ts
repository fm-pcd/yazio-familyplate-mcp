/**
 * Recipe nutrition: sum the ingredients, divide by the weight of the dish.
 *
 * The reference weight is the sum of the raw ingredients unless a weighed
 * cooked weight is known. That matters for anything that drinks or loses
 * water while cooking — lentils, pasta, rice — where the raw sum can be off by
 * half; `waterWarning` says when to suggest weighing.
 */

export interface FullNutrients {
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
}

interface NutritionLine {
  grams: number;
  /** Per 100 g of the ingredient; `null` for something counted as nothing. */
  per100: FullNutrients | null;
}

export interface RecipeNutrition {
  /** Sum of the ingredient weights. */
  rawWeight: number;
  /** What per100 is computed against: the cooked weight, else the raw sum. */
  referenceWeight: number;
  usesCookedWeight: boolean;
  total: FullNutrients;
  per100: FullNutrients;
  /** One of `servings` equal parts of the dish. */
  portionGrams: number;
  perPortion: FullNutrients;
}

const ZERO: FullNutrients = { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0, sugar: 0 };
const KEYS = Object.keys(ZERO) as Array<keyof FullNutrients>;

function map(values: FullNutrients, fn: (value: number) => number): FullNutrients {
  return Object.fromEntries(KEYS.map((key) => [key, fn(values[key])])) as unknown as FullNutrients;
}

/** kcal to the whole number, everything else to a tenth. */
function roundNutrients(values: FullNutrients): FullNutrients {
  return Object.fromEntries(
    KEYS.map((key) => [
      key,
      key === "kcal" ? Math.round(values[key]) : Math.round(values[key] * 10) / 10,
    ]),
  ) as unknown as FullNutrients;
}

/** Scale per-100 values to an amount in grams. */
export function forGrams(per100: FullNutrients, grams: number): FullNutrients {
  return roundNutrients(map(per100, (value) => (value * grams) / 100));
}

export function computeNutrition(
  lines: NutritionLine[],
  servings: number,
  cookedWeight?: number | null,
): RecipeNutrition {
  const rawWeight = lines.reduce((sum, line) => sum + Math.max(line.grams, 0), 0);

  const total = lines.reduce((sum, line) => {
    if (!line.per100 || !(line.grams > 0)) return sum;
    const factor = line.grams / 100;
    const per100 = line.per100;
    return Object.fromEntries(
      KEYS.map((key) => [key, sum[key] + per100[key] * factor]),
    ) as unknown as FullNutrients;
  }, ZERO);

  const usesCookedWeight = typeof cookedWeight === "number" && cookedWeight > 0;
  const referenceWeight = usesCookedWeight ? cookedWeight : rawWeight;
  if (!(referenceWeight > 0)) {
    throw new Error("The recipe weighs nothing: no ingredient has an amount in grams.");
  }

  const per100 = map(total, (value) => (value * 100) / referenceWeight);
  const portions = servings > 0 ? servings : 1;
  const portionGrams = Math.round(referenceWeight / portions);

  return {
    rawWeight: Math.round(rawWeight),
    referenceWeight: Math.round(referenceWeight),
    usesCookedWeight,
    total: roundNutrients(total),
    per100: roundNutrients(per100),
    portionGrams,
    perPortion: forGrams(per100, referenceWeight / portions),
  };
}

/** Foods whose weight changes a lot in the pot. */
const SWELLING = [
  "linse",
  "nudel",
  "pasta",
  "penne",
  "spaghetti",
  "reis",
  "bohne",
  "kichererbse",
  "quinoa",
  "bulgur",
  "couscous",
  "graupe",
  "hirse",
  "haferflocke",
];

/** Whether the raw sum is a poor stand-in for the cooked weight. */
export function waterWarning(ingredientNames: string[], usesCookedWeight: boolean): boolean {
  if (usesCookedWeight) return false;
  const text = ingredientNames.join(" ").toLowerCase();
  return SWELLING.some((food) => text.includes(food));
}

/**
 * Whether two per-100 figures are the same food for Yazio's purposes. A new
 * product version is only worth making when the numbers really moved.
 */
export function samePer100(a: FullNutrients, b: FullNutrients): boolean {
  const close = (x: number, y: number, tolerance: number) => Math.abs(x - y) <= tolerance;
  return (
    close(a.kcal, b.kcal, 1) &&
    close(a.protein, b.protein, 0.15) &&
    close(a.carbs, b.carbs, 0.15) &&
    close(a.fat, b.fat, 0.15)
  );
}
