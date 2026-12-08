/**
 * Every D1 query the recipe tools and the sync endpoint make.
 *
 * The free plan allows 50 queries per request, so lists go in as one JSON
 * parameter and are unpacked with `json_each` in SQL: a whole recipe's
 * ingredients, or a hundred recipes, are one statement, not one per row.
 */

import type { FullNutrients } from "./nutrition";

export interface RecipeRow {
  id: number;
  family_plate_id: string | null;
  name: string;
  servings: number;
  ingredients_hash: string;
  cooked_weight_g: number | null;
  spoken_cooked_weight_g: number | null;
  source: string;
  deleted_at: string | null;
  updated_at: string;
}

export interface IngredientRow {
  recipe_id: number;
  position: number;
  raw_text: string;
  name: string;
  amount: number | null;
  unit: string | null;
  grams: number | null;
  yazio_product_id: string | null;
  confidence: number | null;
  grams_confirmed: number;
  ignored: number;
}

export interface MappingRow {
  normalized_name: string;
  yazio_product_id: string;
  default_grams_per_unit: number | null;
  confidence: number;
  confirmed: number;
}

export interface ProductRow {
  product_id: string;
  name: string;
  base_unit: string;
  kcal_100: number;
  protein_100: number;
  carbs_100: number;
  fat_100: number;
  fiber_100: number | null;
  sugar_100: number | null;
  piece_grams: number | null;
}

export interface VersionRow {
  recipe_id: number;
  version: number;
  ingredients_hash: string;
  yazio_product_id: string;
  kcal_100g: number;
  protein_100g: number;
  carbs_100g: number;
  fat_100g: number;
  fiber_100g: number | null;
  sugar_100g: number | null;
  weight_g: number;
  created_at: string;
}

export interface PlanRow {
  id: string;
  date: string;
  meal: string;
  note: string | null;
  family_plate_recipe_id: string;
  recipe_id: number | null;
  recipe_name: string | null;
}

export function now(): string {
  return new Date().toISOString();
}

export function productNutrients(row: ProductRow): FullNutrients {
  return {
    kcal: row.kcal_100,
    protein: row.protein_100,
    carbs: row.carbs_100,
    fat: row.fat_100,
    fiber: row.fiber_100 ?? 0,
    sugar: row.sugar_100 ?? 0,
  };
}

export function versionNutrients(row: VersionRow): FullNutrients {
  return {
    kcal: row.kcal_100g,
    protein: row.protein_100g,
    carbs: row.carbs_100g,
    fat: row.fat_100g,
    fiber: row.fiber_100g ?? 0,
    sugar: row.sugar_100g ?? 0,
  };
}

/** The cooked weight to compute with: weighed in Family Plate, else said aloud. */
export function cookedWeight(recipe: RecipeRow): number | null {
  return recipe.cooked_weight_g ?? recipe.spoken_cooked_weight_g ?? null;
}

export class RecipeDb {
  constructor(readonly db: D1Database) {}

  // --- settings --------------------------------------------------------------

  async setting(key: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .bind(key, value)
      .run();
  }

  /** Store `value` under `key` unless something is there already; return what is. */
  async claimSetting(key: string, value: string): Promise<string> {
    await this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING")
      .bind(key, value)
      .run();
    return (await this.setting(key)) ?? value;
  }

  // --- recipes ---------------------------------------------------------------

  async activeRecipes(): Promise<
    Array<Pick<RecipeRow, "id" | "name" | "servings" | "family_plate_id">>
  > {
    const { results } = await this.db
      .prepare("SELECT id, name, servings, family_plate_id FROM recipes WHERE deleted_at IS NULL")
      .all<Pick<RecipeRow, "id" | "name" | "servings" | "family_plate_id">>();
    return results;
  }

  recipe(id: number): Promise<RecipeRow | null> {
    return this.db.prepare("SELECT * FROM recipes WHERE id = ?").bind(id).first<RecipeRow>();
  }

  async ingredients(recipeId: number): Promise<IngredientRow[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM recipe_ingredients WHERE recipe_id = ? ORDER BY position")
      .bind(recipeId)
      .all<IngredientRow>();
    return results;
  }

  /** Write the resolved columns of a recipe's ingredients. */
  async saveResolved(
    recipeId: number,
    rows: Array<
      Pick<
        IngredientRow,
        "position" | "grams" | "yazio_product_id" | "confidence" | "grams_confirmed" | "ignored"
      >
    >,
  ): Promise<void> {
    if (rows.length === 0) return;
    await this.db
      .prepare(
        `UPDATE recipe_ingredients SET
           grams = json_extract(j.value, '$.grams'),
           yazio_product_id = json_extract(j.value, '$.yazio_product_id'),
           confidence = json_extract(j.value, '$.confidence'),
           grams_confirmed = json_extract(j.value, '$.grams_confirmed'),
           ignored = json_extract(j.value, '$.ignored')
         FROM json_each(?) AS j
         WHERE recipe_ingredients.recipe_id = ?
           AND recipe_ingredients.position = json_extract(j.value, '$.position')`,
      )
      .bind(JSON.stringify(rows), recipeId)
      .run();
  }

  async setSpokenCookedWeight(recipeId: number, grams: number): Promise<void> {
    await this.db
      .prepare("UPDATE recipes SET spoken_cooked_weight_g = ? WHERE id = ?")
      .bind(grams, recipeId)
      .run();
  }

  /** A recipe from outside Family Plate, with its ingredient lines. */
  async insertImported(
    name: string,
    servings: number,
    hash: string,
    cookedWeightG: number | null,
    lines: Array<{ raw_text: string; name: string; amount: number | null; unit: string | null }>,
  ): Promise<number> {
    const row = await this.db
      .prepare(
        `INSERT INTO recipes (family_plate_id, name, servings, ingredients_hash, cooked_weight_g, source, updated_at)
         VALUES (NULL, ?, ?, ?, ?, 'import', ?) RETURNING id`,
      )
      .bind(name, servings, hash, cookedWeightG, now())
      .first<{ id: number }>();
    if (!row) throw new Error("The recipe could not be saved.");

    await this.db
      .prepare(
        `INSERT INTO recipe_ingredients (recipe_id, position, raw_text, name, amount, unit)
         SELECT ?, j.key + 1, json_extract(j.value, '$.raw_text'), json_extract(j.value, '$.name'),
                json_extract(j.value, '$.amount'), json_extract(j.value, '$.unit')
         FROM json_each(?) AS j`,
      )
      .bind(row.id, JSON.stringify(lines))
      .run();
    return row.id;
  }

  // --- mappings and product nutrition -----------------------------------------

  async mappings(keys: string[]): Promise<Map<string, MappingRow>> {
    if (keys.length === 0) return new Map();
    const { results } = await this.db
      .prepare(
        "SELECT * FROM ingredient_mappings WHERE normalized_name IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify([...new Set(keys)]))
      .all<MappingRow>();
    return new Map(results.map((row) => [row.normalized_name, row]));
  }

  /**
   * Remember mappings. An automatic match never replaces one the user chose,
   * and a learned piece weight survives a later match without one.
   */
  async saveMappings(rows: MappingRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db
      .prepare(
        `INSERT INTO ingredient_mappings
           (normalized_name, yazio_product_id, default_grams_per_unit, confidence, confirmed, updated_at)
         SELECT json_extract(j.value, '$.normalized_name'), json_extract(j.value, '$.yazio_product_id'),
                json_extract(j.value, '$.default_grams_per_unit'), json_extract(j.value, '$.confidence'),
                json_extract(j.value, '$.confirmed'), ?
         FROM json_each(?) AS j WHERE true
         ON CONFLICT (normalized_name) DO UPDATE SET
           yazio_product_id = excluded.yazio_product_id,
           default_grams_per_unit = coalesce(excluded.default_grams_per_unit, ingredient_mappings.default_grams_per_unit),
           confidence = excluded.confidence,
           confirmed = excluded.confirmed,
           updated_at = excluded.updated_at
         WHERE excluded.confirmed >= ingredient_mappings.confirmed`,
      )
      .bind(now(), JSON.stringify(rows))
      .run();
  }

  async products(ids: string[]): Promise<Map<string, ProductRow>> {
    if (ids.length === 0) return new Map();
    const { results } = await this.db
      .prepare("SELECT * FROM yazio_products WHERE product_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify([...new Set(ids)]))
      .all<ProductRow>();
    return new Map(results.map((row) => [row.product_id, row]));
  }

  async saveProducts(rows: ProductRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db
      .prepare(
        `INSERT INTO yazio_products
           (product_id, name, base_unit, kcal_100, protein_100, carbs_100, fat_100, fiber_100, sugar_100, piece_grams, fetched_at)
         SELECT json_extract(j.value, '$.product_id'), json_extract(j.value, '$.name'),
                json_extract(j.value, '$.base_unit'), json_extract(j.value, '$.kcal_100'),
                json_extract(j.value, '$.protein_100'), json_extract(j.value, '$.carbs_100'),
                json_extract(j.value, '$.fat_100'), json_extract(j.value, '$.fiber_100'),
                json_extract(j.value, '$.sugar_100'), json_extract(j.value, '$.piece_grams'), ?
         FROM json_each(?) AS j WHERE true
         ON CONFLICT (product_id) DO UPDATE SET
           name = excluded.name, base_unit = excluded.base_unit, kcal_100 = excluded.kcal_100,
           protein_100 = excluded.protein_100, carbs_100 = excluded.carbs_100, fat_100 = excluded.fat_100,
           fiber_100 = excluded.fiber_100, sugar_100 = excluded.sugar_100,
           piece_grams = coalesce(excluded.piece_grams, yazio_products.piece_grams),
           fetched_at = excluded.fetched_at`,
      )
      .bind(now(), JSON.stringify(rows))
      .run();
  }

  // --- Yazio products made from recipes ----------------------------------------

  latestVersion(recipeId: number): Promise<VersionRow | null> {
    return this.db
      .prepare(
        "SELECT * FROM recipe_yazio_products WHERE recipe_id = ? ORDER BY version DESC LIMIT 1",
      )
      .bind(recipeId)
      .first<VersionRow>();
  }

  /** Latest version per recipe, for listing many recipes at once. */
  async latestVersions(recipeIds: number[]): Promise<Map<number, VersionRow>> {
    if (recipeIds.length === 0) return new Map();
    const { results } = await this.db
      .prepare(
        `SELECT v.* FROM recipe_yazio_products v
         JOIN (SELECT recipe_id, max(version) AS version FROM recipe_yazio_products
               WHERE recipe_id IN (SELECT value FROM json_each(?)) GROUP BY recipe_id) latest
           ON latest.recipe_id = v.recipe_id AND latest.version = v.version`,
      )
      .bind(JSON.stringify(recipeIds))
      .all<VersionRow>();
    return new Map(results.map((row) => [row.recipe_id, row]));
  }

  async saveVersion(row: VersionRow): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO recipe_yazio_products
           (recipe_id, version, ingredients_hash, yazio_product_id, kcal_100g, protein_100g, carbs_100g,
            fat_100g, fiber_100g, sugar_100g, weight_g, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.recipe_id,
        row.version,
        row.ingredients_hash,
        row.yazio_product_id,
        row.kcal_100g,
        row.protein_100g,
        row.carbs_100g,
        row.fat_100g,
        row.fiber_100g,
        row.sugar_100g,
        row.weight_g,
        row.created_at,
      )
      .run();
  }

  // --- meal plan -------------------------------------------------------------

  async plan(start: string, end: string): Promise<PlanRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT p.id, p.date, p.meal, p.note, p.recipe_id AS family_plate_recipe_id,
                r.id AS recipe_id, r.name AS recipe_name
         FROM meal_plan p
         LEFT JOIN recipes r ON r.family_plate_id = p.recipe_id AND r.deleted_at IS NULL
         WHERE p.date BETWEEN ? AND ?
         ORDER BY p.date,
           CASE p.meal WHEN 'breakfast' THEN 0 WHEN 'lunch' THEN 1 WHEN 'snack' THEN 2 ELSE 3 END`,
      )
      .bind(start, end)
      .all<PlanRow>();
    return results;
  }

  // --- status ------------------------------------------------------------------

  async stats(): Promise<{
    recipes: number;
    planned: number;
    yazioProducts: number;
    lastSync: string | null;
  }> {
    const [counts, lastSync] = await Promise.all([
      this.db
        .prepare(
          `SELECT (SELECT count(*) FROM recipes WHERE deleted_at IS NULL) AS recipes,
                  (SELECT count(*) FROM meal_plan) AS planned,
                  (SELECT count(*) FROM recipe_yazio_products) AS products`,
        )
        .first<{ recipes: number; planned: number; products: number }>(),
      this.setting("last_sync_at"),
    ]);
    return {
      recipes: counts?.recipes ?? 0,
      planned: counts?.planned ?? 0,
      yazioProducts: counts?.products ?? 0,
      lastSync,
    };
  }
}
