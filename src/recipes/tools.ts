/**
 * The eight Family Plate recipe tools.
 *
 * `log_recipe_portion` is the one a voice conversation needs: it finds the
 * recipe, matches ingredients, computes nutrition, makes the Yazio food when
 * there is none and logs the portion — asking only when it cannot guess. The
 * other tools are the same steps one at a time.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { dateRange, resolveDate } from "../dates";
import { toolError } from "../errors";
import type { Session } from "../session";
import { MEALS } from "../yazio/meals";
import type { YazioService } from "../yazio/service";
import { cookedWeight, productNutrients } from "./db";
import {
  formatCandidates,
  formatLoggedPortion,
  formatMatch,
  formatNutrition,
  formatPlan,
  formatRecipe,
  formatRecipeList,
  formatSynced,
} from "./format";
import { computeNutrition } from "./nutrition";
import { RecipeService } from "./service";

const MAX_PLAN_DAYS = 14;

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

const dateArg = z
  .string()
  .optional()
  .describe('YYYY-MM-DD, "today", "yesterday", or an offset like "-3". Default: today.');

const recipeIdArg = z
  .number()
  .int()
  .positive()
  .describe("From list_recipes, get_meal_plan or an earlier answer.");

const confirmationsArg = z
  .array(
    z.object({
      position: z.number().int().positive().describe("Ingredient number (#) from the question."),
      product_id: z.string().optional().describe("The Yazio product the user picked."),
      grams: z
        .number()
        .positive()
        .optional()
        .describe("Grams of this ingredient in the whole recipe."),
      ignore: z.boolean().optional().describe("Leave this ingredient out of the count."),
    }),
  )
  .max(40)
  .optional()
  .describe("Answers to earlier questions. Remembered for every recipe that uses the ingredient.");

const acceptArg = z
  .boolean()
  .optional()
  .describe(
    "Take the best guess wherever a question is open. Only when the user says the guesses are fine.",
  );

const cookedWeightArg = z
  .number()
  .positive()
  .max(50_000)
  .optional()
  .describe("Weight of the whole cooked dish in grams, if the user weighed it.");

export function registerRecipeTools(
  server: McpServer,
  options: {
    db: D1Database;
    session: Session;
    yazio: YazioService;
    today: string;
    onSessionRejected?: () => void;
  },
): void {
  const { today, onSessionRejected } = options;
  const recipes = new RecipeService(options.db, options.session, options.yazio);

  /** Every tool: confirm the account first, turn failures into readable text. */
  const run = async (body: () => Promise<string>) => {
    try {
      await recipes.assertOwner();
      return text(await body());
    } catch (error) {
      return toolError(error, onSessionRejected);
    }
  };

  server.registerTool(
    "log_recipe_portion",
    {
      title: "Log a home-cooked dish",
      description:
        "For dishes cooked from a Family Plate recipe, always use this instead of log_food. Give " +
        'the dish as the user said it ("Linsen-Bolognese"), a recipe_id, or "planned" for what ' +
        "was planned for that meal, plus grams or portions. It matches ingredients, computes " +
        "nutrition, creates the Yazio food once and logs the portion. If it answers with " +
        "questions, ask them in one sentence and call again with confirmations. To correct an " +
        'entry ("it was more like 250 g"), call again with replace_entry_id.',
      inputSchema: z.object({
        recipe: z.string().min(1).describe('Name as said, a recipe_id, or "planned".'),
        meal: z.enum(MEALS).describe("breakfast, lunch, dinner or snack."),
        grams: z.number().positive().max(5000).optional().describe("Grams eaten."),
        portions: z
          .number()
          .positive()
          .max(20)
          .optional()
          .describe('Portions eaten ("a plate", "one portion" = 1) when no grams are given.'),
        date: dateArg,
        confirmations: confirmationsArg,
        accept_suggestions: acceptArg,
        cooked_weight_g: cookedWeightArg,
        replace_entry_id: z
          .string()
          .optional()
          .describe("entry_id of an earlier log of this dish to replace (a correction)."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    (args) =>
      run(async () => {
        const date = resolveDate(args.date, today);
        const found = await recipes.lookup(args.recipe, date, args.meal);
        if (found.kind === "none") return `${found.reason} list_recipes searches all recipes.`;
        if (found.kind === "ambiguous") return formatCandidates(found.reason, found.candidates);

        const outcome = await recipes.logPortion({
          recipeId: found.recipe.id,
          date,
          meal: args.meal,
          grams: args.grams,
          portions: args.portions,
          confirmations: args.confirmations,
          acceptSuggestions: args.accept_suggestions,
          cookedWeightG: args.cooked_weight_g,
          replaceEntryId: args.replace_entry_id,
        });
        return formatLoggedPortion(outcome, date, args.meal);
      }),
  );

  server.registerTool(
    "get_meal_plan",
    {
      title: "Family Plate meal plan",
      description:
        'What is planned in Family Plate: dishes per meal with their recipe_id. Answers "what did ' +
        'we plan for today". Default: today; pass end_date for a range (max 14 days).',
      inputSchema: z.object({
        date: dateArg,
        end_date: z.string().optional().describe("Last day of a range."),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ date, end_date }) =>
      run(async () => {
        const start = resolveDate(date, today);
        const dates = dateRange(
          start,
          end_date ? resolveDate(end_date, today) : start,
          MAX_PLAN_DAYS,
        );
        const rows = await recipes.db.plan(dates[0], dates[dates.length - 1]);
        return formatPlan(rows, dates);
      }),
  );

  server.registerTool(
    "list_recipes",
    {
      title: "Find Family Plate recipes",
      description:
        "Search Family Plate recipes by name, forgiving spelling and compound words. Without a " +
        "query: the recipes planned around today. Shows whether each is already a Yazio food.",
      inputSchema: z.object({
        query: z.string().optional().describe("Part of the name, as said."),
        limit: z.number().int().min(1).max(25).optional().describe("Default: 10."),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ query, limit }) =>
      run(async () =>
        formatRecipeList(await recipes.findRecipes(query, today, limit ?? 10), query),
      ),
  );

  server.registerTool(
    "get_recipe",
    {
      title: "Recipe with ingredients",
      description:
        "One recipe: ingredients, which Yazio product each counts as, nutrition per 100 g and per portion.",
      inputSchema: z.object({ recipe_id: recipeIdArg }),
      annotations: { readOnlyHint: true },
    },
    ({ recipe_id }) =>
      run(async () => {
        const recipe = await recipes.requireRecipe(recipe_id);
        const rows = await recipes.db.ingredients(recipe_id);
        const products = await recipes.db.products(
          rows.flatMap((row) => (row.yazio_product_id ? [row.yazio_product_id] : [])),
        );
        const complete =
          rows.length > 0 &&
          rows.every(
            (row) =>
              row.ignored ||
              (row.grams !== null && row.yazio_product_id && products.has(row.yazio_product_id)),
          );
        const nutrition = complete
          ? computeNutrition(
              rows.map((row) => ({
                grams: row.grams ?? 0,
                per100: row.ignored ? null : productNutrients(products.get(row.yazio_product_id!)!),
              })),
              recipe.servings,
              cookedWeight(recipe),
            )
          : null;
        return formatRecipe(
          {
            id: recipe.id,
            name: recipe.name,
            servings: recipe.servings,
            cookedWeight: cookedWeight(recipe),
          },
          rows.map((row) => ({
            position: row.position,
            rawText: row.raw_text,
            grams: row.grams,
            productName: row.yazio_product_id
              ? (products.get(row.yazio_product_id)?.name ?? null)
              : null,
            confidence: row.confidence,
            ignored: Boolean(row.ignored),
            basis: null,
          })),
          nutrition,
          await recipes.db.latestVersion(recipe_id),
        );
      }),
  );

  server.registerTool(
    "import_recipe",
    {
      title: "Add a recipe from outside Family Plate",
      description:
        "Store a recipe that is not in Family Plate (a friend's, one from a website) from a " +
        "structured ingredient list, and match its ingredients. Family Plate recipes arrive by " +
        "themselves — never import those.",
      inputSchema: z.object({
        name: z.string().min(2).max(200),
        servings: z.number().positive().max(100),
        cooked_weight_g: cookedWeightArg,
        ingredients: z
          .array(
            z.object({
              name: z.string().min(1).describe("The food, e.g. Rote Linsen."),
              amount: z.number().positive().optional(),
              unit: z
                .string()
                .optional()
                .describe("g, kg, ml, l, EL, TL, Prise, Stück, Zehe, Dose…"),
            }),
          )
          .min(1)
          .max(60),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    (args) =>
      run(async () => {
        const outcome = await recipes.importRecipe({
          name: args.name,
          servings: args.servings,
          cookedWeightG: args.cooked_weight_g,
          ingredients: args.ingredients,
        });
        return `Saved as recipe_id ${outcome.recipe.id}.\n${formatMatch(outcome)}`;
      }),
  );

  server.registerTool(
    "match_ingredients",
    {
      title: "Match ingredients to Yazio foods",
      description:
        "Assign each ingredient of a recipe a Yazio product and a weight in grams. Unsure ones come " +
        "back as questions with up to 3 candidates; pass the user's answers as confirmations. " +
        "log_recipe_portion does this by itself — use this tool to check or fix a match.",
      inputSchema: z.object({
        recipe_id: recipeIdArg,
        confirmations: confirmationsArg,
        accept_suggestions: acceptArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ recipe_id, confirmations, accept_suggestions }) =>
      run(async () =>
        formatMatch(await recipes.match(recipe_id, confirmations, accept_suggestions)),
      ),
  );

  server.registerTool(
    "compute_recipe_nutrition",
    {
      title: "Nutrition of a recipe",
      description:
        "kcal, protein, carbs, fat, fibre and sugar per 100 g and per portion. Reference weight is " +
        "the raw ingredients, or the cooked dish when cooked_weight_g is given (remembered). Does " +
        "not change anything in Yazio.",
      inputSchema: z.object({ recipe_id: recipeIdArg, cooked_weight_g: cookedWeightArg }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ recipe_id, cooked_weight_g }) =>
      run(async () =>
        formatNutrition(
          await recipes.ensureProduct(recipe_id, { cookedWeightG: cooked_weight_g, create: false }),
        ),
      ),
  );

  server.registerTool(
    "sync_recipe_to_yazio",
    {
      title: "Make a recipe a Yazio food",
      description:
        "Create the recipe as the user's own Yazio food, or return the existing one when its " +
        "nutrition has not changed. A changed recipe gets a new version; entries already logged " +
        "keep their values.",
      inputSchema: z.object({
        recipe_id: recipeIdArg,
        confirmations: confirmationsArg,
        accept_suggestions: acceptArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ recipe_id, confirmations, accept_suggestions }) =>
      run(async () =>
        formatSynced(
          await recipes.ensureProduct(recipe_id, {
            confirmations,
            acceptSuggestions: accept_suggestions,
          }),
        ),
      ),
  );
}
