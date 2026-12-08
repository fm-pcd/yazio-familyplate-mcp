/**
 * POST /sync/family-plate — Family Plate pushes recipes and its meal plan here.
 *
 * Family Plate lives on a Mac in the home network and is never reachable from
 * outside; it calls this endpoint on every change and once in full when it
 * starts. The request carries `Authorization: Bearer <SYNC_SECRET>`, compared
 * in constant time, behind its own rate limit.
 *
 * Body (all fields optional):
 *   recipes               — upserted by family_plate_id
 *   deleted_recipe_ids    — soft-deleted; their Yazio products stay
 *   meal_plan             — accepted plan entries, upserted by id
 *   deleted_meal_plan_ids
 *   full                  — this sync is complete: recipes and plan entries
 *                           not listed in all_recipe_ids / all_meal_plan_ids
 *                           (or, without those, in this body) are removed
 *
 * A full sync of hundreds of recipes arrives in chunks; only the last chunk
 * says `full`. Unchanged recipes cost one read and no write.
 */

import { z } from "zod";

import { allow, clientIp, tooManyRequests } from "../limits";
import { now } from "./db";
import { MEALS } from "../yazio/meals";

/** One request; Family Plate sends chunks of 50 recipes. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_RECIPES = 200;
const MAX_INGREDIENTS = 80;

const IngredientIn = z.object({
  name: z.string().trim().min(1).max(200),
  amount: z.number().nonnegative().nullish(),
  unit: z.string().trim().max(30).nullish(),
  raw_text: z.string().max(300).nullish(),
});

const RecipeIn = z.object({
  family_plate_id: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  servings: z.number().positive().max(100).default(1),
  cooked_weight_g: z.number().positive().max(50_000).nullish(),
  ingredients: z.array(IngredientIn).max(MAX_INGREDIENTS).default([]),
});

const PlanIn = z.object({
  id: z.string().min(1).max(100),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  meal: z.enum(MEALS),
  recipe_id: z.string().min(1).max(100),
  note: z.string().max(500).nullish(),
});

const ids = z.array(z.string().min(1).max(100)).max(5000);

export const SyncBody = z.object({
  recipes: z.array(RecipeIn).max(MAX_RECIPES).default([]),
  deleted_recipe_ids: ids.default([]),
  meal_plan: z.array(PlanIn).max(2000).default([]),
  deleted_meal_plan_ids: ids.default([]),
  full: z.boolean().default(false),
  all_recipe_ids: ids.optional(),
  all_meal_plan_ids: ids.optional(),
});

export type SyncInput = z.input<typeof SyncBody>;

interface SyncEnv {
  DB?: D1Database;
  SYNC_SECRET?: string;
  SYNC_LIMIT?: RateLimit;
}

interface SyncResult {
  created: number;
  updated: number;
  unchanged: number;
  deleted: number;
  meal_plan: { upserted: number; deleted: number };
}

const encoder = new TextEncoder();

/**
 * Compare two secrets without leaking where they differ. Both sides are hashed
 * first, so the comparison always runs over 32 bytes whatever the input length.
 */
export async function secretsMatch(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

/** What decides whether a recipe changed in a way that affects nutrition. */
export async function ingredientsHash(recipe: {
  servings: number;
  cooked_weight_g?: number | null;
  ingredients: Array<{ name: string; amount?: number | null; unit?: string | null }>;
}): Promise<string> {
  const canonical = JSON.stringify([
    recipe.servings,
    recipe.cooked_weight_g ?? null,
    recipe.ingredients.map((item) => [
      item.name.trim(),
      item.amount ?? null,
      item.unit?.trim() || null,
    ]),
  ]);
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical));
  return [...new Uint8Array(digest).slice(0, 12)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function rawText(item: z.infer<typeof IngredientIn>): string {
  if (item.raw_text) return item.raw_text;
  return [item.amount ?? "", item.unit ?? "", item.name].filter((part) => part !== "").join(" ");
}

/** Apply one sync body to the store. Exported for tests. */
export async function applySync(
  db: D1Database,
  body: z.infer<typeof SyncBody>,
): Promise<SyncResult> {
  const timestamp = now();

  const { results: existing } = await db
    .prepare(
      "SELECT family_plate_id, name, ingredients_hash, deleted_at FROM recipes WHERE family_plate_id IS NOT NULL",
    )
    .all<{
      family_plate_id: string;
      name: string;
      ingredients_hash: string;
      deleted_at: string | null;
    }>();
  const known = new Map(existing.map((row) => [row.family_plate_id, row]));

  // The last copy of a recipe in one body wins.
  const incoming = new Map(body.recipes.map((recipe) => [recipe.family_plate_id, recipe]));
  const deletedIds = new Set(body.deleted_recipe_ids.filter((id) => !incoming.has(id)));

  const upserts: Array<Record<string, unknown>> = [];
  const reset: string[] = [];
  const lines: Array<Record<string, unknown>> = [];
  let created = 0;
  let updated = 0;
  let unchanged = 0;

  for (const recipe of incoming.values()) {
    const hash = await ingredientsHash(recipe);
    const before = known.get(recipe.family_plate_id);

    if (
      before &&
      before.ingredients_hash === hash &&
      before.name === recipe.name &&
      !before.deleted_at
    ) {
      unchanged++;
      continue;
    }

    if (before) updated++;
    else created++;

    upserts.push({
      family_plate_id: recipe.family_plate_id,
      name: recipe.name,
      servings: recipe.servings,
      hash,
      cooked_weight_g: recipe.cooked_weight_g ?? null,
    });

    if (!before || before.ingredients_hash !== hash) {
      reset.push(recipe.family_plate_id);
      recipe.ingredients.forEach((item, index) =>
        lines.push({
          family_plate_id: recipe.family_plate_id,
          position: index + 1,
          raw_text: rawText(item),
          name: item.name,
          amount: item.amount ?? null,
          unit: item.unit || null,
        }),
      );
    }
  }

  // A full sync removes what Family Plate no longer has.
  if (body.full) {
    const keep = new Set(body.all_recipe_ids ?? [...incoming.keys()]);
    for (const row of existing) {
      if (!row.deleted_at && !keep.has(row.family_plate_id)) deletedIds.add(row.family_plate_id);
    }
  }
  const toDelete = [...deletedIds].filter((id) => known.get(id) && !known.get(id)?.deleted_at);

  const statements: D1PreparedStatement[] = [];

  if (upserts.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO recipes (family_plate_id, name, servings, ingredients_hash, cooked_weight_g, source, deleted_at, updated_at)
           SELECT json_extract(j.value, '$.family_plate_id'), json_extract(j.value, '$.name'),
                  json_extract(j.value, '$.servings'), json_extract(j.value, '$.hash'),
                  json_extract(j.value, '$.cooked_weight_g'), 'family_plate', NULL, ?
           FROM json_each(?) AS j WHERE true
           ON CONFLICT (family_plate_id) DO UPDATE SET
             name = excluded.name,
             servings = excluded.servings,
             cooked_weight_g = excluded.cooked_weight_g,
             spoken_cooked_weight_g = CASE WHEN recipes.ingredients_hash = excluded.ingredients_hash
                                           THEN recipes.spoken_cooked_weight_g END,
             ingredients_hash = excluded.ingredients_hash,
             deleted_at = NULL,
             updated_at = excluded.updated_at`,
        )
        .bind(timestamp, JSON.stringify(upserts)),
    );
  }

  if (reset.length > 0) {
    statements.push(
      db
        .prepare(
          `DELETE FROM recipe_ingredients WHERE recipe_id IN
             (SELECT id FROM recipes WHERE family_plate_id IN (SELECT value FROM json_each(?)))`,
        )
        .bind(JSON.stringify(reset)),
    );
  }

  if (lines.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO recipe_ingredients (recipe_id, position, raw_text, name, amount, unit)
           SELECT r.id, json_extract(j.value, '$.position'), json_extract(j.value, '$.raw_text'),
                  json_extract(j.value, '$.name'), json_extract(j.value, '$.amount'), json_extract(j.value, '$.unit')
           FROM json_each(?) AS j
           JOIN recipes r ON r.family_plate_id = json_extract(j.value, '$.family_plate_id')`,
        )
        .bind(JSON.stringify(lines)),
    );
  }

  if (toDelete.length > 0) {
    statements.push(
      db
        .prepare(
          "UPDATE recipes SET deleted_at = ?, updated_at = ? WHERE family_plate_id IN (SELECT value FROM json_each(?))",
        )
        .bind(timestamp, timestamp, JSON.stringify(toDelete)),
    );
  }

  // --- meal plan ---
  const plan = new Map(body.meal_plan.map((entry) => [entry.id, entry]));
  const planDeletes = body.deleted_meal_plan_ids.filter((id) => !plan.has(id));
  /** Indexes of the statements that delete plan entries, to count what went. */
  const planDeleteAt: number[] = [];

  if (plan.size > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO meal_plan (id, date, meal, recipe_id, note, updated_at)
           SELECT json_extract(j.value, '$.id'), json_extract(j.value, '$.date'), json_extract(j.value, '$.meal'),
                  json_extract(j.value, '$.recipe_id'), json_extract(j.value, '$.note'), ?
           FROM json_each(?) AS j WHERE true
           ON CONFLICT (id) DO UPDATE SET
             date = excluded.date, meal = excluded.meal, recipe_id = excluded.recipe_id,
             note = excluded.note, updated_at = excluded.updated_at`,
        )
        .bind(timestamp, JSON.stringify([...plan.values()])),
    );
  }

  if (planDeletes.length > 0) {
    planDeleteAt.push(statements.length);
    statements.push(
      db
        .prepare("DELETE FROM meal_plan WHERE id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(planDeletes)),
    );
  }

  if (body.full) {
    const keep = body.all_meal_plan_ids ?? [...plan.keys()];
    planDeleteAt.push(statements.length);
    statements.push(
      db
        .prepare("DELETE FROM meal_plan WHERE id NOT IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(keep)),
    );
  }

  statements.push(
    db
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('last_sync_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .bind(timestamp),
  );

  const outcomes = await db.batch(statements);

  const planDeleted = planDeleteAt.reduce(
    (sum, index) => sum + (outcomes[index]?.meta?.changes ?? 0),
    0,
  );

  return {
    created,
    updated,
    unchanged,
    deleted: toDelete.length,
    meal_plan: { upserted: plan.size, deleted: planDeleted },
  };
}

export async function handleSync(request: Request, env: SyncEnv): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);

  if (!(await allow(env.SYNC_LIMIT, `sync:${clientIp(request)}`))) {
    return tooManyRequests("Too many sync requests. Wait a minute.");
  }

  if (!env.SYNC_SECRET || !env.DB) {
    return json({ error: "Sync is not set up on this Worker (SYNC_SECRET or DB missing)." }, 503);
  }

  const header = request.headers.get("authorization") ?? "";
  const given = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!given || !(await secretsMatch(given, env.SYNC_SECRET))) {
    return json({ error: "Wrong or missing sync secret." }, 401);
  }

  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return json({ error: "Body too large; send smaller chunks." }, 413);

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES)
    return json({ error: "Body too large; send smaller chunks." }, 413);

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: "Body is not JSON." }, 400);
  }

  const parsed = SyncBody.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    return json({ error: "Invalid sync body.", issues }, 400);
  }

  return json(await applySync(env.DB, parsed.data));
}
