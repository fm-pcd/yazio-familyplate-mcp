/**
 * POST /sync/family-plate against the real migrations on SQLite: the secret,
 * upserts that skip unchanged recipes, ingredient resets, deletes and the
 * full sync that removes what Family Plate no longer has.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";

import { handleSync, secretsMatch, type SyncInput } from "../src/recipes/sync";
import { createTestDb } from "./d1";

const SECRET = "a".repeat(64);

const lentils = {
  family_plate_id: "fp-1",
  name: "One Pot Penne mit Linsenbolognese",
  servings: 3,
  ingredients: [
    { name: "Rote Linsen", amount: 250, unit: "g" },
    { name: "Passierte Tomaten", amount: 500, unit: "ml" },
    { name: "Karotte", amount: 2, unit: "Stück" },
  ],
};

const oats = {
  family_plate_id: "fp-2",
  name: "Overnight Oats",
  servings: 1,
  ingredients: [{ name: "Haferflocken", amount: 50, unit: "g" }],
};

let db: D1Database;
let sqlite: Database;

beforeEach(() => {
  ({ db, sqlite } = createTestDb());
});

function send(
  body: SyncInput | string,
  secret: string | null = SECRET,
  env: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret !== null) headers.authorization = `Bearer ${secret}`;
  return handleSync(
    new Request("https://worker.test/sync/family-plate", {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { DB: db, SYNC_SECRET: SECRET, ...env },
  );
}

async function result(response: Response) {
  expect(response.status).toBe(200);
  return await response.json();
}

const count = (sql: string) => (sqlite.query(sql).get() as { n: number }).n;

describe("the sync secret", () => {
  it("refuses a request without one", async () => {
    const response = await send({ recipes: [lentils] }, null);
    expect(response.status).toBe(401);
    expect(count("SELECT count(*) AS n FROM recipes")).toBe(0);
  });

  it("refuses a wrong one", async () => {
    const response = await send({ recipes: [lentils] }, "b".repeat(64));
    expect(response.status).toBe(401);
    expect(count("SELECT count(*) AS n FROM recipes")).toBe(0);
  });

  it("refuses everything while no secret is configured", async () => {
    const response = await send({ recipes: [lentils] }, SECRET, { SYNC_SECRET: undefined });
    expect(response.status).toBe(503);
  });

  it("compares without caring about length", async () => {
    expect(await secretsMatch(SECRET, SECRET)).toBe(true);
    expect(await secretsMatch(SECRET.slice(1), SECRET)).toBe(false);
    expect(await secretsMatch("", SECRET)).toBe(false);
  });

  it("only takes POST", async () => {
    const response = await handleSync(new Request("https://worker.test/sync/family-plate"), {
      DB: db,
      SYNC_SECRET: SECRET,
    });
    expect(response.status).toBe(405);
  });
});

describe("upserts", () => {
  it("creates recipes with their ingredients", async () => {
    expect(await result(await send({ recipes: [lentils, oats] }))).toMatchObject({
      created: 2,
      updated: 0,
    });
    expect(count("SELECT count(*) AS n FROM recipe_ingredients")).toBe(4);
    const row = sqlite
      .query(
        "SELECT raw_text, amount, unit FROM recipe_ingredients WHERE position = 2 AND recipe_id = (SELECT id FROM recipes WHERE family_plate_id = 'fp-1')",
      )
      .get();
    expect(row).toEqual({ raw_text: "500 ml Passierte Tomaten", amount: 500, unit: "ml" });
  });

  it("writes nothing for an unchanged recipe", async () => {
    await send({ recipes: [lentils] });
    expect(await result(await send({ recipes: [lentils] }))).toMatchObject({
      created: 0,
      updated: 0,
      unchanged: 1,
    });
  });

  it("resets the ingredients when they change, keeping the recipe id", async () => {
    await send({ recipes: [lentils] });
    const id = (sqlite.query("SELECT id FROM recipes").get() as { id: number }).id;
    sqlite.run("UPDATE recipe_ingredients SET yazio_product_id = 'p', grams = 1");

    const changed = {
      ...lentils,
      ingredients: [...lentils.ingredients, { name: "Zwiebel", amount: 1, unit: "Stück" }],
    };
    expect(await result(await send({ recipes: [changed] }))).toMatchObject({ updated: 1 });

    expect(count("SELECT count(*) AS n FROM recipe_ingredients")).toBe(4);
    expect(
      count("SELECT count(*) AS n FROM recipe_ingredients WHERE yazio_product_id IS NOT NULL"),
    ).toBe(0);
    expect((sqlite.query("SELECT id FROM recipes").get() as { id: number }).id).toBe(id);
  });

  it("renames without touching matched ingredients", async () => {
    await send({ recipes: [lentils] });
    sqlite.run("UPDATE recipe_ingredients SET yazio_product_id = 'p'");

    expect(
      await result(await send({ recipes: [{ ...lentils, name: "Linsen-Bolognese" }] })),
    ).toMatchObject({ updated: 1 });
    expect(sqlite.query("SELECT name FROM recipes").get()).toEqual({ name: "Linsen-Bolognese" });
    expect(count("SELECT count(*) AS n FROM recipe_ingredients WHERE yazio_product_id = 'p'")).toBe(
      3,
    );
  });

  it("forgets a spoken cooked weight when the ingredients change", async () => {
    await send({ recipes: [lentils] });
    sqlite.run("UPDATE recipes SET spoken_cooked_weight_g = 1800");

    await send({ recipes: [{ ...lentils, name: "Renamed" }] });
    expect(sqlite.query("SELECT spoken_cooked_weight_g AS g FROM recipes").get()).toEqual({
      g: 1800,
    });

    await send({ recipes: [{ ...lentils, servings: 4 }] });
    expect(sqlite.query("SELECT spoken_cooked_weight_g AS g FROM recipes").get()).toEqual({
      g: null,
    });
  });

  it("rejects a malformed body with a reason", async () => {
    const response = await send({ recipes: [{ ...lentils, servings: -1 }] });
    expect(response.status).toBe(400);
    const body = await response.json<{ issues: string[] }>();
    expect(body.issues[0]).toContain("servings");
    expect((await send("not json")).status).toBe(400);
  });
});

describe("deletes", () => {
  it("soft-deletes and brings a recipe back when it returns", async () => {
    await send({ recipes: [lentils, oats] });
    expect(await result(await send({ deleted_recipe_ids: ["fp-2"] }))).toMatchObject({
      deleted: 1,
    });
    expect(count("SELECT count(*) AS n FROM recipes WHERE deleted_at IS NOT NULL")).toBe(1);

    expect(await result(await send({ recipes: [oats] }))).toMatchObject({ updated: 1 });
    expect(count("SELECT count(*) AS n FROM recipes WHERE deleted_at IS NOT NULL")).toBe(0);
  });

  it("ignores a delete for a recipe it never had", async () => {
    expect(await result(await send({ deleted_recipe_ids: ["nope"] }))).toMatchObject({
      deleted: 0,
    });
  });

  it("removes what a full sync no longer lists", async () => {
    await send({
      recipes: [lentils, oats],
      meal_plan: [
        { id: "e1", date: "2026-12-08", meal: "lunch", recipe_id: "fp-1" },
        { id: "e2", date: "2026-12-09", meal: "breakfast", recipe_id: "fp-2" },
      ],
    });

    const outcome = await result(
      await send({
        recipes: [lentils],
        full: true,
        all_recipe_ids: ["fp-1"],
        all_meal_plan_ids: ["e1"],
      }),
    );
    expect(outcome).toMatchObject({ deleted: 1, unchanged: 1, meal_plan: { deleted: 1 } });
    expect(
      sqlite.query("SELECT family_plate_id FROM recipes WHERE deleted_at IS NULL").all(),
    ).toEqual([{ family_plate_id: "fp-1" }]);
    expect(sqlite.query("SELECT id FROM meal_plan").all()).toEqual([{ id: "e1" }]);
  });
});

describe("the meal plan", () => {
  it("upserts and deletes entries and records the sync time", async () => {
    await send({
      recipes: [lentils],
      meal_plan: [{ id: "e1", date: "2026-12-08", meal: "lunch", recipe_id: "fp-1" }],
    });
    await send({
      meal_plan: [
        { id: "e1", date: "2026-12-08", meal: "dinner", recipe_id: "fp-1", note: "Reste" },
      ],
    });
    expect(sqlite.query("SELECT meal, note FROM meal_plan").get()).toEqual({
      meal: "dinner",
      note: "Reste",
    });

    expect(await result(await send({ deleted_meal_plan_ids: ["e1"] }))).toMatchObject({
      meal_plan: { deleted: 1 },
    });
    expect(count("SELECT count(*) AS n FROM meal_plan")).toBe(0);
    expect(count("SELECT count(*) AS n FROM settings WHERE key = 'last_sync_at'")).toBe(1);
  });

  it("rejects an unknown meal", async () => {
    const response = await send({
      meal_plan: [{ id: "e1", date: "2026-12-08", meal: "brunch" as "lunch", recipe_id: "fp-1" }],
    });
    expect(response.status).toBe(400);
  });
});
