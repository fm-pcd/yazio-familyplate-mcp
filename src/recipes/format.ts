/**
 * Recipe tool answers as short text a voice assistant can read out.
 *
 * Result first, then the numbers, rounded (kcal whole, grams to 1). Ids follow
 * on their own line: they are for the model's next call, not for the user.
 * Questions come as a numbered list the model can turn into one sentence.
 */

import { labelDate } from "../dates";
import { macros } from "../format";
import type { DaySummary } from "../yazio/service";
import type { PlanRow, VersionRow } from "./db";
import type { FullNutrients, RecipeNutrition } from "./nutrition";
import type {
  LogOutcome,
  MatchOutcome,
  OpenQuestion,
  ProductOutcome,
  RecipeCandidate,
} from "./service";

function grams(value: number): string {
  return `${Math.round(value)} g`;
}

function shortNutrients(values: FullNutrients): string {
  return (
    `${Math.round(values.kcal)} kcal · P ${Math.round(values.protein)} g · ` +
    `C ${Math.round(values.carbs)} g · F ${Math.round(values.fat)} g`
  );
}

function longNutrients(values: FullNutrients): string {
  return `${shortNutrients(values)} · fibre ${Math.round(values.fiber)} g · sugar ${Math.round(values.sugar)} g`;
}

function formatQuestions(recipeName: string, open: OpenQuestion[]): string {
  const lines = open.map((question) => {
    if (question.issue === "amount") {
      return `  #${question.position} "${question.ingredient}": how many grams?`;
    }
    if (question.candidates.length === 0) {
      return `  #${question.position} "${question.ingredient}": no product found — search_products, or ignore it.`;
    }
    const options = question.candidates
      .map(
        (candidate, index) =>
          `${index + 1}) ${candidate.name}, ${candidate.kcal_100} kcal/100 g [${candidate.product_id}]`,
      )
      .join("; ");
    return `  #${question.position} "${question.ingredient}": which one? ${options}`;
  });

  return [
    `"${recipeName}" needs ${open.length} answer${open.length === 1 ? "" : "s"} first:`,
    ...lines,
    "Ask the user all of these in one sentence. Then call again with confirmations " +
      "[{position, product_id | grams | ignore: true}], or with accept_suggestions: true if they say " +
      "the best guesses are fine.",
  ].join("\n");
}

export function formatCandidates(reason: string, candidates: RecipeCandidate[]): string {
  const lines = candidates.map(
    (candidate, index) =>
      `  ${index + 1}. ${candidate.name}${candidate.planned ? ` (planned ${candidate.planned})` : ""} — recipe_id ${candidate.id}`,
  );
  return [
    `${reason} Which one?`,
    ...lines,
    "Ask the user, then call again with the recipe_id.",
  ].join("\n");
}

function assumptionsLine(match: MatchOutcome): string[] {
  return match.assumptions.length > 0 ? [`Assumed: ${match.assumptions.join("; ")}.`] : [];
}

function weightLine(nutrition: RecipeNutrition, warnWater: boolean): string[] {
  const basis = nutrition.usesCookedWeight
    ? `per 100 g of the cooked dish (${grams(nutrition.referenceWeight)} in total)`
    : `per 100 g, against the raw ingredients (${grams(nutrition.referenceWeight)} in total)`;
  const lines = [`Values are ${basis}; one portion is ${grams(nutrition.portionGrams)}.`];
  if (warnWater) {
    lines.push(
      "Pasta, rice or pulses change weight in the pot: if the user weighs the cooked dish, pass cooked_weight_g for exact values.",
    );
  }
  return lines;
}

export function formatNutrition(outcome: ProductOutcome): string {
  const { match, nutrition } = outcome;
  if (!nutrition) return formatQuestions(match.recipe.name, match.open);

  return [
    `${match.recipe.name} — per 100 g: ${longNutrients(nutrition.per100)}`,
    `Per portion (${grams(nutrition.portionGrams)}, ${match.recipe.servings} portions): ${shortNutrients(nutrition.perPortion)}`,
    ...weightLine(nutrition, outcome.warnWater),
    ...assumptionsLine(match),
    outcome.version
      ? `In Yazio as version ${outcome.version.version} [product_id ${outcome.version.yazio_product_id}].`
      : "Not in Yazio yet; log_recipe_portion or sync_recipe_to_yazio makes the food.",
  ].join("\n");
}

export function formatSynced(outcome: ProductOutcome): string {
  if (!outcome.version || !outcome.nutrition)
    return formatQuestions(outcome.match.recipe.name, outcome.match.open);
  const verb = outcome.created ? "Created" : "Already in Yazio as";
  return [
    `${verb} "${outcome.match.recipe.name}" version ${outcome.version.version}: ${shortNutrients(outcome.nutrition.per100)} per 100 g.`,
    `product_id: ${outcome.version.yazio_product_id}`,
    ...assumptionsLine(outcome.match),
  ].join("\n");
}

function remaining(summary: DaySummary): string {
  const left = Math.round(summary.goal.kcal - summary.consumed.kcal);
  return left >= 0 ? `${left} kcal left` : `${Math.abs(left)} kcal over`;
}

export function formatLoggedPortion(outcome: LogOutcome, date: string, meal: string): string {
  const { product, entry, summary } = outcome;
  if (!entry || !product.version || outcome.grams === undefined) {
    return formatQuestions(product.match.recipe.name, product.match.open);
  }

  const lines = [
    `Logged ${grams(outcome.grams)} ${product.match.recipe.name} as ${meal}, ${labelDate(date)}.`,
    `This portion: ${macros(entry.nutrients)}`,
  ];
  if (summary) {
    lines.push(
      `Day so far: ${macros(summary.consumed)} of ${summary.goal.kcal} kcal → ${remaining(summary)}.`,
    );
  }
  if (product.created) {
    lines.push(
      `New food in Yazio: "${entry.product.name}". It is under the user's own foods, not in the app's search.`,
    );
  }
  if (product.warnWater && product.created) {
    lines.push(
      "Values use the raw ingredient weight; a weighed cooked weight would make them exact.",
    );
  }
  lines.push(...assumptionsLine(product.match));
  if (outcome.replaced) lines.push(`Replaced the earlier entry ${outcome.replaced}.`);
  lines.push(`entry_id: ${entry.entryId} (pass as replace_entry_id to correct it)`);
  lines.push("Tell the user the portion's macros, the day's total and the calories left.");
  return lines.join("\n");
}

export function formatMatch(outcome: MatchOutcome): string {
  const lines = outcome.lines.map((line) => {
    if (line.ignored) return `  #${line.position} ${line.rawText} — not counted`;
    const amount = line.grams === null ? "? g" : grams(line.grams);
    const product = line.productName ?? "?";
    const sure = line.confidence !== null ? ` (${Math.round(line.confidence * 100)}%)` : "";
    return `  #${line.position} ${line.rawText} → ${product}, ${amount}${sure}`;
  });

  const head =
    outcome.open.length === 0
      ? `All ${outcome.lines.length} ingredients of "${outcome.recipe.name}" are matched.`
      : `${outcome.lines.length - outcome.open.length} of ${outcome.lines.length} ingredients of "${outcome.recipe.name}" are matched.`;

  return [
    head,
    ...lines,
    ...assumptionsLine(outcome),
    ...(outcome.open.length > 0 ? ["", formatQuestions(outcome.recipe.name, outcome.open)] : []),
  ].join("\n");
}

export function formatRecipeList(
  items: Array<{
    id: number;
    name: string;
    servings: number;
    planned: string | null;
    version: VersionRow | null;
  }>,
  query: string | undefined,
): string {
  if (items.length === 0) {
    return query
      ? `No Family Plate recipe matches "${query}". import_recipe can add one from an ingredient list.`
      : "Nothing is planned around today. Pass a query to search all recipes.";
  }
  const lines = items.map((item) => {
    const status = item.version
      ? `in Yazio (v${item.version.version}, ${Math.round(item.version.kcal_100g)} kcal/100 g)`
      : "not in Yazio yet";
    const planned = item.planned ? `, planned ${item.planned}` : "";
    return `  ${item.name} — ${status}${planned} — recipe_id ${item.id}`;
  });
  return [query ? `Recipes matching "${query}":` : "Recipes planned around today:", ...lines].join(
    "\n",
  );
}

const MEAL_ORDER = ["breakfast", "lunch", "snack", "dinner"];

export function formatPlan(rows: PlanRow[], dates: string[]): string {
  const days = dates.map((date) => {
    const entries = rows
      .filter((row) => row.date === date)
      .sort((a, b) => MEAL_ORDER.indexOf(a.meal) - MEAL_ORDER.indexOf(b.meal));
    if (entries.length === 0) return `${labelDate(date)}: nothing planned.`;
    const lines = entries.map((row) => {
      const name = row.recipe_name ?? "(recipe not synced)";
      const id = row.recipe_id ? ` — recipe_id ${row.recipe_id}` : "";
      return `  ${row.meal}: ${name}${row.note ? ` (${row.note})` : ""}${id}`;
    });
    return [labelDate(date), ...lines].join("\n");
  });
  return days.join("\n\n");
}

export function formatRecipe(
  outcome: { name: string; servings: number; id: number; cookedWeight: number | null },
  lines: MatchOutcome["lines"],
  nutrition: RecipeNutrition | null,
  version: VersionRow | null,
): string {
  const ingredientLines = lines.map((line) => {
    if (line.ignored) return `  #${line.position} ${line.rawText} — not counted`;
    const product = line.productName ? ` → ${line.productName}` : " → not matched yet";
    const amount = line.grams === null ? "" : `, ${grams(line.grams)}`;
    return `  #${line.position} ${line.rawText}${product}${amount}`;
  });

  return [
    `${outcome.name} — ${outcome.servings} portions — recipe_id ${outcome.id}`,
    ...(outcome.cookedWeight ? [`Cooked weight: ${grams(outcome.cookedWeight)}`] : []),
    ...ingredientLines,
    nutrition
      ? `Per 100 g: ${longNutrients(nutrition.per100)}; per portion (${grams(nutrition.portionGrams)}): ${shortNutrients(nutrition.perPortion)}`
      : "Nutrition: not computed yet (match_ingredients or log_recipe_portion does it).",
    version
      ? `In Yazio as version ${version.version} [product_id ${version.yazio_product_id}].`
      : "Not in Yazio yet.",
  ].join("\n");
}
