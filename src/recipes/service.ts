/**
 * Recipe logic behind the MCP tools: find a recipe, match its ingredients to
 * Yazio products, compute its nutrition, keep one Yazio product per recipe
 * version, and log portions of it.
 *
 * Only one Yazio account may read the recipe store — the first that uses it
 * (see `assertOwner`). Session tokens are not signed, so the account is always
 * confirmed with Yazio itself before any recipe is read.
 */

import { shiftDate } from "../dates";
import { sha256Base64Url, type Session } from "../session";
import * as api from "../yazio/api";
import type { Meal } from "../yazio/meals";
import type { DaySummary, LoggedEntry, YazioService } from "../yazio/service";
import {
  cookedWeight,
  type IngredientRow,
  type MappingRow,
  now,
  type PlanRow,
  productNutrients,
  type ProductRow,
  RecipeDb,
  type RecipeRow,
  type VersionRow,
  versionNutrients,
} from "./db";
import { AUTO_ACCEPT, type Candidate, confidenceOf, PIECE_SERVINGS, rankCandidates } from "./match";
import {
  computeNutrition,
  type FullNutrients,
  type RecipeNutrition,
  samePer100,
  waterWarning,
} from "./nutrition";
import { ingredientsHash } from "./sync";
import { cleanIngredientName, ingredientKey, nameScore } from "./text";
import { isNegligible, isPieceUnit, isWater, toGrams } from "./units";

/** Ingredient searches per call; the rest wait for the next call. */
const MAX_SEARCHES = 30;
const CANDIDATES_PER_QUESTION = 3;
const NAME_MATCH_MIN = 0.75;
const OWNER_CACHE_MS = 10 * 60 * 1000;

/** Words that mean "whatever we planned". */
const PLANNED_WORDS = new Set([
  "",
  "geplant",
  "geplante",
  "planned",
  "plan",
  "das geplante",
  "the planned one",
]);

class RecipeError extends Error {
  override name = "RecipeError";
}

/** Tokens already confirmed against Yazio in this isolate, by digest. */
const verifiedTokens = new Map<string, number>();

interface Confirmation {
  position: number;
  product_id?: string;
  grams?: number;
  ignore?: boolean;
}

export interface OpenQuestion {
  position: number;
  ingredient: string;
  issue: "product" | "amount";
  candidates: Array<{ product_id: string; name: string; kcal_100: number }>;
}

export interface ResolvedLine {
  position: number;
  rawText: string;
  grams: number | null;
  productName: string | null;
  confidence: number | null;
  ignored: boolean;
  basis: string | null;
}

export interface MatchOutcome {
  recipe: RecipeRow;
  lines: ResolvedLine[];
  open: OpenQuestion[];
  /** Guesses taken without asking, worth one sentence to the user. */
  assumptions: string[];
}

export interface RecipeCandidate {
  id: number;
  name: string;
  planned: string | null;
}

type RecipeLookup =
  | { kind: "found"; recipe: RecipeRow; planned: PlanRow | null }
  | { kind: "ambiguous"; candidates: RecipeCandidate[]; reason: string }
  | { kind: "none"; reason: string };

export interface ProductOutcome {
  match: MatchOutcome;
  nutrition: RecipeNutrition | null;
  version: VersionRow | null;
  created: boolean;
  warnWater: boolean;
}

export interface LogOutcome {
  product: ProductOutcome;
  grams?: number;
  entry?: LoggedEntry;
  summary?: DaySummary | null;
  replaced?: string;
}

function fullPer100(values: api.NutrientValues): FullNutrients {
  const per = (key: string) => Math.round((values[key] ?? 0) * 100 * 10) / 10;
  return {
    kcal: per("energy.energy"),
    protein: per("nutrient.protein"),
    carbs: per("nutrient.carb"),
    fat: per("nutrient.fat"),
    fiber: per("nutrient.dietaryfiber"),
    sugar: per("nutrient.sugar"),
  };
}

function productRow(candidate: Candidate): ProductRow {
  return {
    product_id: candidate.productId,
    name: candidate.name,
    base_unit: candidate.baseUnit,
    kcal_100: candidate.per100.kcal,
    protein_100: candidate.per100.protein,
    carbs_100: candidate.per100.carbs,
    fat_100: candidate.per100.fat,
    fiber_100: candidate.per100.fiber,
    sugar_100: candidate.per100.sugar,
    piece_grams: candidate.pieceGrams,
  };
}

function isPlannedWord(value: string): boolean {
  return PLANNED_WORDS.has(value.trim().toLowerCase());
}

export class RecipeService {
  private readonly store: RecipeDb;

  constructor(
    db: D1Database,
    private readonly session: Session,
    private readonly yazio: YazioService,
  ) {
    this.store = new RecipeDb(db);
  }

  get db(): RecipeDb {
    return this.store;
  }

  // --- access ------------------------------------------------------------------

  /**
   * Make sure the caller is the account the recipes belong to. The first
   * account to ask becomes the owner; any other is refused.
   */
  async assertOwner(): Promise<void> {
    const digest = await sha256Base64Url(this.session.accessToken);
    const until = verifiedTokens.get(digest);
    if (until && until > Date.now()) return;

    const user = await api.getUser(this.session.accessToken);
    const identity = user.uuid ?? user.email?.trim().toLowerCase();
    if (!identity)
      throw new RecipeError("Yazio did not say which account this is; try again later.");

    const mine = await sha256Base64Url(`yazio-account:${identity}`);
    const owner = await this.store.claimSetting("owner", mine);
    if (owner !== mine) {
      throw new RecipeError("These Family Plate recipes belong to a different Yazio account.");
    }

    if (verifiedTokens.size > 100) verifiedTokens.clear();
    verifiedTokens.set(digest, Date.now() + OWNER_CACHE_MS);
  }

  // --- finding recipes -----------------------------------------------------------

  async findRecipes(query: string | undefined, today: string, limit: number) {
    const recipes = await this.store.activeRecipes();
    const plan = await this.store.plan(shiftDate(today, -3), shiftDate(today, 7));
    const plannedOn = new Map<number, string>();
    for (const entry of plan) if (entry.recipe_id) plannedOn.set(entry.recipe_id, entry.date);

    const scored = recipes
      .map((recipe) => ({
        ...recipe,
        score: query ? nameScore(query, recipe.name) : plannedOn.has(recipe.id) ? 1 : 0,
        planned: plannedOn.get(recipe.id) ?? null,
      }))
      .filter((recipe) => (query ? recipe.score >= 0.5 : recipe.planned !== null))
      .sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.planned !== null) - Number(a.planned !== null) ||
          a.name.localeCompare(b.name),
      )
      .slice(0, limit);

    const versions = await this.store.latestVersions(scored.map((recipe) => recipe.id));
    return scored.map((recipe) => ({ ...recipe, version: versions.get(recipe.id) ?? null }));
  }

  /**
   * Resolve what the user said: a recipe id, "geplant" for the planned dish,
   * or a name heard in speech.
   */
  async lookup(reference: string, date: string, meal: Meal | undefined): Promise<RecipeLookup> {
    const value = reference.trim().replace(/^#/, "");

    if (/^\d+$/.test(value)) {
      const recipe = await this.store.recipe(Number(value));
      if (!recipe || recipe.deleted_at)
        return { kind: "none", reason: `No recipe with id ${value}.` };
      return { kind: "found", recipe, planned: null };
    }

    const plan = await this.store.plan(shiftDate(date, -3), shiftDate(date, 1));
    const onDay = plan.filter((entry) => entry.date === date && entry.recipe_id !== null);

    if (isPlannedWord(value)) {
      const forMeal = meal ? onDay.filter((entry) => entry.meal === meal) : onDay;
      const choices = forMeal.length > 0 ? forMeal : onDay;
      if (choices.length === 1) {
        const recipe = await this.store.recipe(choices[0].recipe_id!);
        if (recipe) return { kind: "found", recipe, planned: choices[0] };
      }
      if (choices.length === 0) {
        return {
          kind: "none",
          reason: `Nothing from Family Plate is planned on ${date}${meal ? ` for ${meal}` : ""}.`,
        };
      }
      return {
        kind: "ambiguous",
        reason: `Several dishes are planned on ${date}.`,
        candidates: choices.map((entry) => ({
          id: entry.recipe_id!,
          name: entry.recipe_name ?? "?",
          planned: `${entry.date} ${entry.meal}`,
        })),
      };
    }

    const recipes = await this.store.activeRecipes();
    const plannedNear = new Map<number, PlanRow>();
    for (const entry of plan) {
      if (!entry.recipe_id) continue;
      const current = plannedNear.get(entry.recipe_id);
      // Prefer the entry for this day and meal, then this day, then any.
      const rank = (row: PlanRow) =>
        (row.date === date ? 2 : 0) + (meal && row.meal === meal ? 1 : 0);
      if (!current || rank(entry) > rank(current)) plannedNear.set(entry.recipe_id, entry);
    }

    const scored = recipes
      .map((recipe) => {
        const planned = plannedNear.get(recipe.id) ?? null;
        return { recipe, planned, score: nameScore(value, recipe.name) + (planned ? 0.1 : 0) };
      })
      .filter((item) => item.score >= NAME_MATCH_MIN)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 0) {
      return {
        kind: "none",
        reason: `No Family Plate recipe is called anything like "${reference}".`,
      };
    }

    const [best, second] = scored;
    if (!second || best.score - second.score >= 0.1) {
      const recipe = await this.store.recipe(best.recipe.id);
      if (recipe) return { kind: "found", recipe, planned: best.planned };
    }

    return {
      kind: "ambiguous",
      reason: `Several recipes match "${reference}".`,
      candidates: scored.slice(0, 5).map((item) => ({
        id: item.recipe.id,
        name: item.recipe.name,
        planned: item.planned ? `${item.planned.date} ${item.planned.meal}` : null,
      })),
    };
  }

  async requireRecipe(id: number): Promise<RecipeRow> {
    const recipe = await this.store.recipe(id);
    if (!recipe || recipe.deleted_at) throw new RecipeError(`No recipe with id ${id}.`);
    return recipe;
  }

  // --- matching ------------------------------------------------------------------

  private async search(name: string): Promise<Candidate[]> {
    const hits = await api.searchProducts(this.session.accessToken, {
      query: cleanIngredientName(name),
      country: this.session.country,
      sex: this.session.sex,
    });
    return hits.slice(0, 15).map((hit) => ({
      productId: hit.product_id,
      name: hit.name,
      producer: hit.producer || null,
      verified: hit.is_verified ?? false,
      baseUnit: hit.base_unit,
      per100: fullPer100(hit.nutrients),
      pieceGrams:
        hit.serving && PIECE_SERVINGS.has(hit.serving.toLowerCase()) && hit.amount
          ? hit.amount
          : null,
    }));
  }

  private async fetchProduct(productId: string): Promise<ProductRow> {
    const raw = await api.getProduct(this.session.accessToken, productId);
    if (!raw) throw new RecipeError(`Yazio has no product ${productId}.`);
    const piece = raw.servings.find((serving) => PIECE_SERVINGS.has(serving.serving.toLowerCase()));
    return productRow({
      productId,
      name: raw.name,
      producer: raw.producer ?? null,
      verified: raw.is_verified ?? false,
      baseUnit: raw.base_unit,
      per100: fullPer100(raw.nutrients),
      pieceGrams: piece?.amount ?? null,
    });
  }

  /**
   * Resolve every ingredient of a recipe to grams and a Yazio product.
   *
   * Confirmations are applied first and remembered for every recipe. Known
   * mappings cost nothing; the rest are searched. With `acceptSuggestions`
   * the best guess is taken wherever a question would otherwise be asked.
   */
  async match(
    recipeId: number,
    confirmations: Confirmation[] = [],
    acceptSuggestions = false,
  ): Promise<MatchOutcome> {
    const recipe = await this.requireRecipe(recipeId);
    const rows = await this.store.ingredients(recipeId);
    if (rows.length === 0) throw new RecipeError(`"${recipe.name}" has no ingredients.`);

    const byPosition = new Map(rows.map((row) => [row.position, row]));
    const keys = new Map(rows.map((row) => [row.position, ingredientKey(row.name)]));
    const mappings = await this.store.mappings([...keys.values()]);
    const newMappings = new Map<string, MappingRow>();
    const newProducts = new Map<string, ProductRow>();
    const assumptions: string[] = [];

    // 1. What the user said.
    const confirmedProducts = await Promise.all(
      confirmations
        .filter((item) => item.product_id && byPosition.has(item.position))
        .map(async (item) => [item.position, await this.fetchProduct(item.product_id!)] as const),
    );
    for (const [position, product] of confirmedProducts) {
      const row = byPosition.get(position)!;
      newProducts.set(product.product_id, product);
      row.yazio_product_id = product.product_id;
      row.confidence = 1;
      row.ignored = 0;
      const mapping: MappingRow = {
        normalized_name: keys.get(position)!,
        yazio_product_id: product.product_id,
        default_grams_per_unit: mappings.get(keys.get(position)!)?.default_grams_per_unit ?? null,
        confidence: 1,
        confirmed: 1,
      };
      mappings.set(mapping.normalized_name, mapping);
      newMappings.set(mapping.normalized_name, mapping);
    }
    for (const item of confirmations) {
      const row = byPosition.get(item.position);
      if (!row) throw new RecipeError(`"${recipe.name}" has no ingredient #${item.position}.`);
      if (item.ignore) {
        row.ignored = 1;
        row.yazio_product_id = null;
        row.confidence = 1;
      }
      if (item.grams !== undefined) {
        row.grams = item.grams;
        row.grams_confirmed = 1;
      }
    }

    // 2. Grams that need no product, and what counts as nothing.
    for (const row of rows) {
      if (row.grams_confirmed) continue;
      const mapping = mappings.get(keys.get(row.position)!);
      const estimate = toGrams(row.name, row.amount, row.unit, {
        learnedGramsPerUnit: mapping?.default_grams_per_unit,
      });
      row.grams = estimate?.grams ?? null;
      if (!row.yazio_product_id && !row.ignored && isNegligible(row.name, row.grams)) {
        row.ignored = 1;
        row.confidence = 1;
        if (row.grams === null || !isWater(row.name)) row.grams = row.grams ?? 0;
      }
    }

    // 3. Products: remembered first, then searched.
    const toSearch: IngredientRow[] = [];
    for (const row of rows) {
      if (row.ignored || (row.yazio_product_id && (row.confidence ?? 0) >= AUTO_ACCEPT)) continue;
      const mapping = mappings.get(keys.get(row.position)!);
      if (mapping && (mapping.confirmed || mapping.confidence >= AUTO_ACCEPT)) {
        row.yazio_product_id = mapping.yazio_product_id;
        row.confidence = mapping.confirmed ? 1 : mapping.confidence;
      } else {
        toSearch.push(row);
      }
    }

    const open: OpenQuestion[] = [];
    const searched = await Promise.all(
      toSearch
        .slice(0, MAX_SEARCHES)
        .map(async (row) => [row, await this.search(row.name).catch(() => [])] as const),
    );

    for (const [row, candidates] of searched) {
      const ranked = rankCandidates(cleanIngredientName(row.name), candidates);
      for (const candidate of ranked.slice(0, CANDIDATES_PER_QUESTION)) {
        newProducts.set(candidate.productId, productRow(candidate));
      }
      const best = ranked[0];
      const confidence = confidenceOf(ranked, row.grams);

      if (best && (confidence >= AUTO_ACCEPT || acceptSuggestions)) {
        row.yazio_product_id = best.productId;
        row.confidence = confidence;
        if (confidence < AUTO_ACCEPT) assumptions.push(`${row.name} → ${best.name}`);
        const key = keys.get(row.position)!;
        const mapping: MappingRow = {
          normalized_name: key,
          yazio_product_id: best.productId,
          default_grams_per_unit: mappings.get(key)?.default_grams_per_unit ?? null,
          confidence,
          confirmed: 0,
        };
        mappings.set(key, mapping);
        newMappings.set(key, mapping);
      } else {
        row.yazio_product_id = null;
        row.confidence = confidence;
        open.push({
          position: row.position,
          ingredient: row.raw_text,
          issue: "product",
          candidates: ranked.slice(0, CANDIDATES_PER_QUESTION).map((candidate) => ({
            product_id: candidate.productId,
            name: candidate.producer ? `${candidate.name} (${candidate.producer})` : candidate.name,
            kcal_100: Math.round(candidate.per100.kcal),
          })),
        });
      }
    }
    for (const row of toSearch.slice(MAX_SEARCHES)) {
      open.push({
        position: row.position,
        ingredient: row.raw_text,
        issue: "product",
        candidates: [],
      });
    }

    // 4. Grams that need the product's piece size, and the user's own amounts.
    const productIds = rows.flatMap((row) => (row.yazio_product_id ? [row.yazio_product_id] : []));
    const stored = await this.store.products(productIds.filter((id) => !newProducts.has(id)));
    const products = new Map([...stored, ...newProducts]);

    const basis = new Map<number, string>();
    for (const row of rows) {
      const key = keys.get(row.position)!;
      const mapping = mappings.get(key);

      if (row.grams_confirmed && row.grams !== null) {
        // A piece weight said once is remembered for the food.
        if (row.yazio_product_id && row.amount && isPieceUnit(row.unit)) {
          const perUnit = Math.round((row.grams / row.amount) * 10) / 10;
          const learned: MappingRow = {
            normalized_name: key,
            yazio_product_id: row.yazio_product_id,
            default_grams_per_unit: perUnit,
            confidence: mapping?.confidence ?? row.confidence ?? 1,
            confirmed: mapping?.confirmed ?? 0,
          };
          newMappings.set(key, learned);
        }
        basis.set(row.position, "you said");
        continue;
      }
      if (row.ignored) {
        basis.set(row.position, "not counted");
        continue;
      }

      const product = row.yazio_product_id ? products.get(row.yazio_product_id) : undefined;
      const estimate = toGrams(row.name, row.amount, row.unit, {
        learnedGramsPerUnit: mapping?.default_grams_per_unit,
        productPieceGrams: product?.piece_grams,
      });

      if (estimate) {
        row.grams = estimate.grams;
        row.confidence = Math.min(row.confidence ?? 1, estimate.confidence);
        basis.set(row.position, estimate.basis);
        if (estimate.confidence < 0.8) assumptions.push(`${row.raw_text} ≈ ${estimate.grams} g`);
      } else if (acceptSuggestions && row.amount && isPieceUnit(row.unit)) {
        row.grams = Math.round(row.amount * 100);
        basis.set(row.position, "100 g each (guess)");
        assumptions.push(`${row.raw_text} ≈ ${row.grams} g`);
      } else if (acceptSuggestions && !row.amount) {
        row.ignored = 1;
        row.grams = 0;
        basis.set(row.position, "no amount, not counted");
        assumptions.push(`${row.name} not counted (no amount)`);
      } else {
        row.grams = null;
        if (!open.some((question) => question.position === row.position)) {
          open.push({
            position: row.position,
            ingredient: row.raw_text,
            issue: "amount",
            candidates: [],
          });
        }
      }
    }

    await Promise.all([
      this.store.saveProducts([...newProducts.values()]),
      this.store.saveMappings([...newMappings.values()]),
      this.store.saveResolved(
        recipeId,
        rows.map((row) => ({
          position: row.position,
          grams: row.grams,
          yazio_product_id: row.ignored ? null : row.yazio_product_id,
          confidence: row.confidence,
          grams_confirmed: row.grams_confirmed,
          ignored: row.ignored,
        })),
      ),
    ]);

    open.sort((a, b) => a.position - b.position);

    return {
      recipe,
      open,
      assumptions,
      lines: rows.map((row) => ({
        position: row.position,
        rawText: row.raw_text,
        grams: row.grams,
        productName: row.yazio_product_id
          ? (products.get(row.yazio_product_id)?.name ?? null)
          : null,
        confidence: row.confidence,
        ignored: Boolean(row.ignored),
        basis: basis.get(row.position) ?? null,
      })),
    };
  }

  // --- nutrition and Yazio product ---------------------------------------------------

  /** Nutrition from what is stored; `null` while any ingredient is unresolved. */
  async storedNutrition(recipe: RecipeRow): Promise<RecipeNutrition | null> {
    const rows = await this.store.ingredients(recipe.id);
    if (rows.length === 0) return null;
    if (rows.some((row) => !row.ignored && (row.grams === null || !row.yazio_product_id)))
      return null;

    const products = await this.store.products(
      rows.flatMap((row) => (row.yazio_product_id ? [row.yazio_product_id] : [])),
    );
    if (rows.some((row) => !row.ignored && !products.has(row.yazio_product_id!))) return null;

    return computeNutrition(
      rows.map((row) => ({
        grams: row.grams ?? 0,
        per100: row.ignored ? null : productNutrients(products.get(row.yazio_product_id!)!),
      })),
      recipe.servings,
      cookedWeight(recipe),
    );
  }

  /**
   * Match, compute, and make sure Yazio has a product with these numbers.
   * Reuses the latest version when the numbers have not moved; otherwise
   * creates the next version and takes the old one off the user's food list
   * (diary entries made with it keep their values).
   */
  async ensureProduct(
    recipeId: number,
    options: {
      confirmations?: Confirmation[];
      acceptSuggestions?: boolean;
      cookedWeightG?: number;
      create?: boolean;
    } = {},
  ): Promise<ProductOutcome> {
    if (options.cookedWeightG)
      await this.store.setSpokenCookedWeight(recipeId, options.cookedWeightG);

    const latest = await this.store.latestVersion(recipeId);
    const recipe = await this.requireRecipe(recipeId);
    const rows = await this.store.ingredients(recipeId);

    // Fast path: nothing to ask, nothing new to tell Yazio.
    const quiet = !options.confirmations?.length && !options.cookedWeightG;
    let match: MatchOutcome | null = null;
    let nutrition = quiet ? await this.storedNutrition(recipe) : null;

    if (!nutrition) {
      match = await this.match(recipeId, options.confirmations, options.acceptSuggestions);
      if (match.open.length > 0) {
        return { match, nutrition: null, version: null, created: false, warnWater: false };
      }
      nutrition = await this.storedNutrition(await this.requireRecipe(recipeId));
      if (!nutrition)
        throw new RecipeError("The ingredients could not all be resolved; try match_ingredients.");
    }

    match ??= {
      recipe,
      open: [],
      assumptions: [],
      lines: rows.map((row) => ({
        position: row.position,
        rawText: row.raw_text,
        grams: row.grams,
        productName: null,
        confidence: row.confidence,
        ignored: Boolean(row.ignored),
        basis: null,
      })),
    };

    const warnWater = waterWarning(
      rows.map((row) => row.name),
      nutrition.usesCookedWeight,
    );

    if (latest && samePer100(versionNutrients(latest), nutrition.per100)) {
      return { match, nutrition, version: latest, created: false, warnWater };
    }
    if (options.create === false)
      return { match, nutrition, version: latest, created: false, warnWater };

    const versionNumber = (latest?.version ?? 0) + 1;
    const name = versionNumber > 1 ? `${recipe.name} (v${versionNumber})` : recipe.name;
    const product = await this.yazio.createProduct({
      name: name.length >= 3 ? name : `${name} (Rezept)`,
      baseUnit: "g",
      category: "miscellaneous",
      per100: {
        kcal: nutrition.per100.kcal,
        protein: nutrition.per100.protein,
        fat: nutrition.per100.fat,
        carb: nutrition.per100.carbs,
      },
      servings: [{ serving: "portion", amount: nutrition.portionGrams }],
      extraPer100: {
        "nutrient.dietaryfiber": nutrition.per100.fiber,
        "nutrient.sugar": nutrition.per100.sugar,
      },
    });

    const version: VersionRow = {
      recipe_id: recipeId,
      version: versionNumber,
      ingredients_hash: recipe.ingredients_hash,
      yazio_product_id: product.id,
      kcal_100g: nutrition.per100.kcal,
      protein_100g: nutrition.per100.protein,
      carbs_100g: nutrition.per100.carbs,
      fat_100g: nutrition.per100.fat,
      fiber_100g: nutrition.per100.fiber,
      sugar_100g: nutrition.per100.sugar,
      weight_g: nutrition.referenceWeight,
      created_at: now(),
    };
    await this.store.saveVersion(version);

    if (latest) {
      // Tidy the food list; old diary rows still point at the old product.
      await api
        .deleteProduct(this.session.accessToken, latest.yazio_product_id)
        .catch(() => undefined);
    }

    return { match, nutrition, version, created: true, warnWater };
  }

  /** Log grams (or portions) of a recipe to a meal, making its product first if needed. */
  async logPortion(options: {
    recipeId: number;
    date: string;
    meal: Meal;
    grams?: number;
    portions?: number;
    confirmations?: Confirmation[];
    acceptSuggestions?: boolean;
    cookedWeightG?: number;
    replaceEntryId?: string;
  }): Promise<LogOutcome> {
    const product = await this.ensureProduct(options.recipeId, {
      confirmations: options.confirmations,
      acceptSuggestions: options.acceptSuggestions,
      cookedWeightG: options.cookedWeightG,
    });
    if (!product.version || !product.nutrition) return { product };

    const recipe = product.match.recipe;
    const portionGrams = product.version.weight_g / (recipe.servings > 0 ? recipe.servings : 1);
    const grams = Math.round(options.grams ?? (options.portions ?? 1) * portionGrams);
    if (!(grams > 0)) throw new RecipeError("Say how much: grams or portions.");

    const [entry] = await this.yazio.logFood(options.date, [
      { productId: product.version.yazio_product_id, meal: options.meal, amount: grams },
    ]);

    let replaced: string | undefined;
    if (options.replaceEntryId) {
      await this.yazio.deleteEntries([options.replaceEntryId]);
      replaced = options.replaceEntryId;
    }

    const summary = await this.yazio.daySummary(options.date).catch(() => null);
    return { product, grams, entry, summary, replaced };
  }

  /** A recipe from outside Family Plate: stored, then matched. */
  async importRecipe(input: {
    name: string;
    servings: number;
    cookedWeightG?: number;
    ingredients: Array<{ name: string; amount?: number | null; unit?: string | null }>;
  }): Promise<MatchOutcome> {
    const lines = input.ingredients.map((item) => ({
      raw_text: [item.amount ?? "", item.unit ?? "", item.name]
        .filter((part) => part !== "")
        .join(" "),
      name: item.name.trim(),
      amount: item.amount ?? null,
      unit: item.unit?.trim() || null,
    }));
    const hash = await ingredientsHash({
      servings: input.servings,
      cooked_weight_g: input.cookedWeightG,
      ingredients: lines,
    });
    const id = await this.store.insertImported(
      input.name.trim(),
      input.servings,
      hash,
      input.cookedWeightG ?? null,
      lines,
    );
    return this.match(id);
  }
}
