-- Recipe store for the Family Plate tools.
--
-- Holds recipes, the meal plan, ingredient → Yazio product mappings and the
-- Yazio products made from recipes. Never credentials: Family Plate pushes
-- recipes here with SYNC_SECRET, and the MCP tools read them for one Yazio
-- account (the owner, see `settings`).

-- Small key/value facts: `owner` (hash of the Yazio account that may read the
-- recipes), `last_sync_at`.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE recipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- NULL for recipes made with import_recipe rather than synced.
  family_plate_id TEXT UNIQUE,
  name TEXT NOT NULL,
  servings REAL NOT NULL DEFAULT 1,
  -- Hash of servings and ingredients; a change resets the ingredient rows.
  ingredients_hash TEXT NOT NULL,
  -- Weighed weight of the whole cooked dish, from Family Plate.
  cooked_weight_g REAL,
  -- The same, said by the user; cleared when the ingredients change.
  spoken_cooked_weight_g REAL,
  source TEXT NOT NULL DEFAULT 'family_plate',
  deleted_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE recipe_ingredients (
  recipe_id INTEGER NOT NULL REFERENCES recipes (id) ON DELETE CASCADE,
  -- 1-based, in recipe order; what match confirmations refer to.
  position INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  name TEXT NOT NULL,
  amount REAL,
  unit TEXT,
  -- Resolved by matching: grams of this ingredient in the whole recipe, the
  -- Yazio product it counts as, and how sure the match is (0–1).
  grams REAL,
  yazio_product_id TEXT,
  confidence REAL,
  -- 1 when the user said the grams themselves.
  grams_confirmed INTEGER NOT NULL DEFAULT 0,
  -- 1 for salt, pepper and the like: counted as nothing, never asked about.
  ignored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (recipe_id, position)
);

-- Accepted Family Plate plan entries; id is Family Plate's entry id.
CREATE TABLE meal_plan (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  meal TEXT NOT NULL,
  -- Family Plate's recipe id, matched against recipes.family_plate_id.
  recipe_id TEXT NOT NULL,
  note TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX meal_plan_date ON meal_plan (date);

-- Remembered per ingredient name, reused by every recipe.
CREATE TABLE ingredient_mappings (
  normalized_name TEXT PRIMARY KEY,
  yazio_product_id TEXT NOT NULL,
  -- Weight of one piece ("1 Zwiebel"), when learned.
  default_grams_per_unit REAL,
  confidence REAL NOT NULL,
  -- 1 when the user chose it; automatic matches are 0 and may be replaced.
  confirmed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Nutrition of the Yazio products ingredients map to, per 100 g/ml, so a
-- recipe can be recomputed without asking Yazio again.
CREATE TABLE yazio_products (
  product_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_unit TEXT NOT NULL,
  kcal_100 REAL NOT NULL,
  protein_100 REAL NOT NULL,
  carbs_100 REAL NOT NULL,
  fat_100 REAL NOT NULL,
  fiber_100 REAL,
  sugar_100 REAL,
  -- Weight of one piece, when Yazio names a piece-like portion.
  piece_grams REAL,
  fetched_at TEXT NOT NULL
);

-- The Yazio foods made from a recipe. A new version is made whenever the
-- recipe's nutrition changes; older versions stay, so diary entries already
-- logged with them keep their values.
CREATE TABLE recipe_yazio_products (
  recipe_id INTEGER NOT NULL REFERENCES recipes (id),
  version INTEGER NOT NULL,
  ingredients_hash TEXT NOT NULL,
  yazio_product_id TEXT NOT NULL,
  kcal_100g REAL NOT NULL,
  protein_100g REAL NOT NULL,
  carbs_100g REAL NOT NULL,
  fat_100g REAL NOT NULL,
  fiber_100g REAL,
  sugar_100g REAL,
  -- Weight the per-100 values were computed against.
  weight_g REAL NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (recipe_id, version)
);
