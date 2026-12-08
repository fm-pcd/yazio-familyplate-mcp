/**
 * The core scenario end to end, against a stubbed Yazio and the real schema:
 * "300 g Linsen-Bolognese zum Mittagessen" — find the recipe by name, match
 * ten ingredients with at most two questions, create the Yazio food once, log
 * it as lunch, reuse the food next time, version it after a recipe change,
 * and keep other accounts out.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";

import { RecipeService } from "../src/recipes/service";
import { applySync, SyncBody } from "../src/recipes/sync";
import type { Session } from "../src/session";
import { YazioService } from "../src/yazio/service";
import { createTestDb } from "./d1";

/** Per gram, the way Yazio reports nutrients. */
const per = (kcal: number, protein: number, carb: number, fat: number) => ({
  "energy.energy": kcal / 100,
  "nutrient.protein": protein / 100,
  "nutrient.carb": carb / 100,
  "nutrient.fat": fat / 100,
  "nutrient.dietaryfiber": 0.02,
  "nutrient.sugar": 0.03,
});

const hit = (
  id: string,
  name: string,
  nutrients: Record<string, number>,
  extra: Record<string, unknown> = {},
) => ({
  product_id: id,
  name,
  producer: null,
  base_unit: "g",
  is_verified: true,
  nutrients,
  ...extra,
});

/** What Yazio's search answers, by the query the matcher sends. */
const SEARCH: Record<string, unknown[]> = {
  "Rote Linsen": [
    hit("11111111-0000-4000-8000-000000000001", "Rote Linsen", per(340, 24, 50, 1.5)),
  ],
  "Passierte Tomaten": [
    hit("11111111-0000-4000-8000-000000000002", "Passierte Tomaten", per(32, 1.4, 5, 0.2)),
  ],
  Karotte: [
    hit("11111111-0000-4000-8000-000000000003", "Karotte", per(36, 0.9, 7, 0.2), {
      serving: "piece",
      amount: 70,
    }),
  ],
  Vollkornnudeln: [
    hit("11111111-0000-4000-8000-000000000004", "Vollkornnudeln, gekocht", per(150, 6, 28, 1)),
    hit("11111111-0000-4000-8000-000000000005", "Vollkornnudeln", per(350, 13, 64, 2.5)),
  ],
  Zwiebel: [hit("11111111-0000-4000-8000-000000000006", "Zwiebel", per(40, 1.2, 9, 0.2))],
  Knoblauch: [hit("11111111-0000-4000-8000-000000000007", "Knoblauch", per(149, 6.4, 33, 0.5))],
  Olivenöl: [hit("11111111-0000-4000-8000-000000000008", "Olivenöl", per(884, 0, 0, 100))],
  Joghurt: [
    hit("11111111-0000-4000-8000-000000000009", "Joghurt 3,5 %", per(65, 3.5, 4, 3.5)),
    hit("11111111-0000-4000-8000-00000000000a", "Joghurt 0,1 %", per(35, 3.5, 4, 0.1)),
  ],
  Parmesan: [hit("11111111-0000-4000-8000-00000000000b", "Parmesan", per(392, 36, 0, 26))],
};

const recipe = {
  family_plate_id: "fp-lentils",
  name: "One Pot Penne mit Linsenbolognese",
  servings: 3,
  ingredients: [
    { name: "Rote Linsen", amount: 250, unit: "g" },
    { name: "Passierte Tomaten", amount: 500, unit: "ml" },
    { name: "Karotte", amount: 2, unit: "Stück" },
    { name: "Vollkornnudeln", amount: 400, unit: "g" },
    { name: "Zwiebel", amount: 1, unit: "Stück" },
    { name: "Knoblauch", amount: 2, unit: "Zehen" },
    { name: "Olivenöl", amount: 2, unit: "EL" },
    { name: "Joghurt", amount: 150, unit: "g" },
    { name: "Parmesan", amount: 1, unit: "Packung" },
    { name: "Salz" },
  ],
};

interface Call {
  method: string;
  path: string;
  body: unknown;
}

let calls: Call[] = [];
let accountUuid = "account-1";
const realFetch = globalThis.fetch;

function stubYazio() {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(new Request(input).url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    calls.push({ method, path: url.pathname, body });
    const reply = (value: unknown, status = 200) =>
      Promise.resolve(new Response(value === null ? null : JSON.stringify(value), { status }));

    if (url.pathname === "/v20/user")
      return reply({ uuid: accountUuid, country: "DE", sex: "male" });
    if (url.pathname === "/v20/products/search")
      return reply(SEARCH[url.searchParams.get("query") ?? ""] ?? []);
    if (url.pathname.startsWith("/v20/products/")) {
      const id = url.pathname.split("/").at(-1)!;
      for (const hits of Object.values(SEARCH)) {
        const found = (hits as Array<{ product_id: string; name: string; nutrients: object }>).find(
          (item) => item.product_id === id,
        );
        if (found)
          return reply({
            name: found.name,
            base_unit: "g",
            nutrients: found.nutrients,
            servings: [],
          });
      }
      return reply({ message: "not found" }, 404);
    }
    if (
      url.pathname.startsWith("/v20/user/products") ||
      url.pathname === "/v20/user/consumed-items"
    ) {
      return reply(null, 204);
    }
    if (url.pathname === "/v20/user/widgets/daily-summary") {
      return reply({
        meals: {
          lunch: {
            nutrients: {
              "energy.energy": 534,
              "nutrient.protein": 26,
              "nutrient.carb": 85,
              "nutrient.fat": 9,
            },
          },
        },
        goals: {
          "energy.energy": 2100,
          "nutrient.protein": 120,
          "nutrient.carb": 250,
          "nutrient.fat": 70,
        },
      });
    }
    return reply({ message: `unstubbed ${url.pathname}` }, 500);
  }) as typeof fetch;
}

function session(token = "token-1"): Session {
  return {
    accessToken: token,
    refreshToken: "r",
    expiresAt: Date.now() + 3_600_000,
    country: "DE",
    sex: "male",
  };
}

let db: D1Database;
let sqlite: Database;

function service(token = "token-1") {
  const current = session(token);
  return new RecipeService(db, current, new YazioService(current));
}

const writes = (path: string) =>
  calls.filter((call) => call.method !== "GET" && call.path.startsWith(path));

beforeEach(async () => {
  ({ db, sqlite } = createTestDb());
  calls = [];
  accountUuid = "account-1";
  stubYazio();
  await applySync(
    db,
    SyncBody.parse({
      recipes: [recipe],
      meal_plan: [{ id: "e1", date: "2026-12-08", meal: "lunch", recipe_id: "fp-lentils" }],
    }),
  );
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("log_recipe_portion, end to end", () => {
  it("finds the recipe by the name as spoken, or as the planned lunch", async () => {
    const recipes = service();
    const byName = await recipes.lookup("Linsen-Bolognese", "2026-12-08", "lunch");
    expect(byName.kind).toBe("found");

    const planned = await recipes.lookup("geplant", "2026-12-08", "lunch");
    expect(planned).toMatchObject({ kind: "found", recipe: { name: recipe.name } });

    expect((await recipes.lookup("Pizza", "2026-12-08", "lunch")).kind).toBe("none");
  });

  it("asks at most two questions for ten ingredients, then logs lunch with one new food", async () => {
    const recipes = service();
    const id = (sqlite.query("SELECT id FROM recipes").get() as { id: number }).id;

    const first = await recipes.logPortion({
      recipeId: id,
      date: "2026-12-08",
      meal: "lunch",
      grams: 300,
    });
    expect(first.entry).toBeUndefined();
    const open = first.product.match.open;
    expect(open.length).toBeLessThanOrEqual(2);
    expect(open.map((question) => [question.position, question.issue])).toEqual([
      [8, "product"], // Joghurt: 3,5 % or 0,1 % — different calories
      [9, "amount"], // "1 Packung Parmesan"
    ]);
    // Pasta matched raw, not cooked.
    const pasta = first.product.match.lines.find((line) => line.position === 4);
    expect(pasta?.productName).toBe("Vollkornnudeln");

    const second = await recipes.logPortion({
      recipeId: id,
      date: "2026-12-08",
      meal: "lunch",
      grams: 300,
      confirmations: [
        { position: 8, product_id: open[0].candidates[0].product_id },
        { position: 9, grams: 30 },
      ],
    });

    expect(second.entry?.amount).toBe(300);
    expect(writes("/v20/user/products")).toHaveLength(1);
    const logged = writes("/v20/user/consumed-items")[0].body as {
      products: Array<{ daytime: string; amount: number; product_id: string }>;
    };
    expect(logged.products).toHaveLength(1);
    expect(logged.products[0]).toMatchObject({
      daytime: "lunch",
      amount: 300,
      product_id: second.product.version!.yazio_product_id,
    });

    // Created product: per-100 from the ingredients, one portion = a third.
    const created = writes("/v20/user/products")[0].body as {
      name: string;
      nutrients: Record<string, number>;
      servings: Array<{ amount: number }>;
    };
    expect(created.name).toBe(recipe.name);
    expect(created.nutrients["energy.energy"] * 100).toBeCloseTo(
      second.product.nutrition!.per100.kcal,
      5,
    );
    expect(created.nutrients["nutrient.sugar"]).toBeGreaterThan(0);
    expect(created.servings[0].amount).toBe(second.product.nutrition!.portionGrams);
    expect(second.summary?.goal.kcal).toBe(2100);
  });

  it("does not create a second food when the same dish is logged again", async () => {
    const recipes = service();
    const id = (sqlite.query("SELECT id FROM recipes").get() as { id: number }).id;
    const answers = {
      confirmations: [
        { position: 8, product_id: "11111111-0000-4000-8000-000000000009" },
        { position: 9, grams: 30 },
      ],
    };

    await recipes.logPortion({
      recipeId: id,
      date: "2026-12-08",
      meal: "lunch",
      grams: 300,
      ...answers,
    });
    calls = [];
    const again = await recipes.logPortion({
      recipeId: id,
      date: "2026-12-09",
      meal: "dinner",
      portions: 1,
    });

    expect(writes("/v20/user/products")).toHaveLength(0);
    expect(calls.filter((call) => call.path === "/v20/products/search")).toHaveLength(0);
    expect(again.grams).toBe(again.product.nutrition!.portionGrams);
    expect(again.product.version?.version).toBe(1);
  });

  it("remembers answers for other recipes", async () => {
    const recipes = service();
    const id = (sqlite.query("SELECT id FROM recipes").get() as { id: number }).id;
    await recipes.match(id, [{ position: 8, product_id: "11111111-0000-4000-8000-000000000009" }]);

    await applySync(
      db,
      SyncBody.parse({
        recipes: [
          {
            family_plate_id: "fp-bowl",
            name: "Joghurt-Bowl",
            servings: 1,
            ingredients: [{ name: "Joghurt", amount: 200, unit: "g" }],
          },
        ],
      }),
    );
    const bowl = (
      sqlite.query("SELECT id FROM recipes WHERE family_plate_id = 'fp-bowl'").get() as {
        id: number;
      }
    ).id;
    const outcome = await recipes.match(bowl);
    expect(outcome.open).toEqual([]);
    expect(outcome.lines[0].productName).toBe("Joghurt 3,5 %");
  });

  it("makes a new version after a recipe change and keeps the old one for old entries", async () => {
    const recipes = service();
    const id = (sqlite.query("SELECT id FROM recipes").get() as { id: number }).id;
    const answers = [
      { position: 8, product_id: "11111111-0000-4000-8000-000000000009" },
      { position: 9, grams: 30 },
    ];
    const first = await recipes.logPortion({
      recipeId: id,
      date: "2026-12-08",
      meal: "lunch",
      grams: 300,
      confirmations: answers,
    });

    // Family Plate: twice the oil.
    const changed = {
      ...recipe,
      ingredients: recipe.ingredients.map((item) =>
        item.name === "Olivenöl" ? { ...item, amount: 4 } : item,
      ),
    };
    await applySync(db, SyncBody.parse({ recipes: [changed] }));
    calls = [];

    const second = await recipes.logPortion({
      recipeId: id,
      date: "2026-12-09",
      meal: "lunch",
      grams: 300,
      confirmations: [{ position: 9, grams: 30 }],
    });

    expect(second.product.version?.version).toBe(2);
    expect(second.product.version?.yazio_product_id).not.toBe(
      first.product.version?.yazio_product_id,
    );
    expect(second.product.nutrition!.per100.kcal).toBeGreaterThan(
      first.product.nutrition!.per100.kcal,
    );
    expect((writes("/v20/user/products")[0].body as { name: string }).name).toBe(
      `${recipe.name} (v2)`,
    );
    // The old food leaves the food list; its diary rows are untouched.
    expect(
      calls.some(
        (call) =>
          call.method === "DELETE" &&
          call.path === `/v20/user/products/${first.product.version?.yazio_product_id}`,
      ),
    ).toBe(true);
    expect(
      calls.some((call) => call.method === "DELETE" && call.path === "/v20/user/consumed-items"),
    ).toBe(false);
    expect(sqlite.query("SELECT count(*) AS n FROM recipe_yazio_products").get()).toEqual({ n: 2 });
  });

  it("replaces an entry on correction, after the new one is written", async () => {
    const recipes = service();
    const id = (sqlite.query("SELECT id FROM recipes").get() as { id: number }).id;
    const answers = [
      { position: 8, product_id: "11111111-0000-4000-8000-000000000009" },
      { position: 9, grams: 30 },
    ];
    await recipes.logPortion({
      recipeId: id,
      date: "2026-12-08",
      meal: "lunch",
      grams: 300,
      confirmations: answers,
    });
    calls = [];

    const fixed = await recipes.logPortion({
      recipeId: id,
      date: "2026-12-08",
      meal: "lunch",
      grams: 250,
      replaceEntryId: "old-entry",
    });
    expect(fixed.replaced).toBe("old-entry");
    const order = calls
      .filter((call) => call.path === "/v20/user/consumed-items")
      .map((call) => call.method);
    expect(order).toEqual(["POST", "DELETE"]);
  });

  it("takes the best guesses when the user says they are fine", async () => {
    const recipes = service();
    const id = (sqlite.query("SELECT id FROM recipes").get() as { id: number }).id;
    const outcome = await recipes.logPortion({
      recipeId: id,
      date: "2026-12-08",
      meal: "lunch",
      grams: 300,
      acceptSuggestions: true,
    });
    expect(outcome.entry).toBeDefined();
    expect(outcome.product.match.assumptions.length).toBeGreaterThan(0);
  });
});

describe("the account lock", () => {
  it("belongs to the first account and refuses any other", async () => {
    await service("token-a").assertOwner();
    expect(sqlite.query("SELECT count(*) AS n FROM settings WHERE key = 'owner'").get()).toEqual({
      n: 1,
    });

    accountUuid = "someone-else";
    expect(service("token-b").assertOwner()).rejects.toThrow("different Yazio account");

    accountUuid = "account-1";
    await service("token-c").assertOwner();
  });

  it("never stores the account id itself", async () => {
    await service("token-d").assertOwner();
    const owner = sqlite.query("SELECT value FROM settings WHERE key = 'owner'").get() as {
      value: string;
    };
    expect(owner.value).not.toContain("account-1");
  });
});
