# yazio-familyplate-mcp

A fork of [iamnalinor/yazio-mcp](https://github.com/iamnalinor/yazio-mcp): a remote MCP server that
gives Claude access to a [Yazio](https://www.yazio.com/) food diary — search the product catalogue,
log what you ate, read the diary, check calories and macros against your goals — plus the recipes
and meal plan of **Family Plate**, so a home-cooked dish is logged with its real ingredients:

> "Ich hatte heute Mittag die Linsen-Bolognese, ungefähr 300 Gramm."

Claude finds the recipe, computes its nutrition per 100 g, creates it once as your own Yazio food,
logs 300 g as lunch and reports the macros and the calories left. See
[Family Plate recipes](#family-plate-recipes).

It runs as a **custom connector** in claude.ai (web, desktop, mobile), and works the same way in
ChatGPT and Codex — the client calls it from its side, so there is nothing to run locally.

## Setup

### 1. Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/iamnalinor/yazio-mcp)

The button signs you in to Cloudflare, copies this repository into your own GitHub account and
deploys it from there. Nothing to install, and nothing to fill in: no secrets, no variables, no KV
namespace, no database. (The two rate limiters are bindings, but they are declared in
`wrangler.jsonc` and need no provisioning.) Note the `*.workers.dev` URL it gives you at the end —
you need it below.

<details>
<summary>Or from a terminal</summary>

```bash
bun install
```

```bash
bunx wrangler login
```

```bash
bun run deploy
```

</details>

### 2. Add it to Claude

Settings → Connectors → **Add custom connector**:

- **URL** — `https://yazio-mcp.<your-subdomain>.workers.dev`
- **OAuth Client ID** — your **Yazio email**
- **OAuth Client Secret** — your **Yazio password**

Claude then runs the OAuth flow by itself. There is no login page and none is needed: those two
fields already are the credentials. The Worker exchanges them with Yazio once, hands Claude back
Yazio's own 48-hour token, and forgets both. To renew, Claude presents the same client id and secret
again and the Worker signs in afresh — it never uses Yazio's refresh grant, which would log your
phone out (see Security).

### Or add it to ChatGPT

Custom connectors in ChatGPT need **Developer mode**, which is available on Pro, Business,
Enterprise and Edu plans.

1. Settings → Apps & Connectors → Advanced settings → turn on **Developer mode**.
2. Back in Apps & Connectors, **Create** a connector:
   - **MCP Server URL** — `https://yazio-mcp.<your-subdomain>.workers.dev`
   - **Authentication** — **OAuth**
3. Open the OAuth advanced settings and fill in the client yourself — the connector does not offer
   dynamic registration, so ChatGPT will not do it for you:
   - **Client ID** — your **Yazio email**
   - **Client Secret** — your **Yazio password**
4. Tick that you trust the connector, then **Create**. ChatGPT runs the OAuth flow and comes back
   connected.

To use it in a chat, pick it from the **+** menu → Developer mode. ChatGPT asks for confirmation
before each write (logging food, deleting entries); reads go through without asking.

### Or add it to Codex

```bash
codex mcp add yazio --url https://yazio-mcp.<your-subdomain>.workers.dev --oauth-client-id you@example.com --oauth-client-secret 'your-yazio-password'
```

```bash
codex mcp login yazio
```

Codex keeps the secret in `~/.codex/config.toml`, so keep that file private.

If you don't have password (e.g. registered via Google), reset it [here](https://www.yazio.com/en/app/account/forgot-password).

## Tools

| Tool                      | What it does                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------- |
| `search_products`         | Search the Yazio catalogue. Returns ids, kcal and macros per 100 g/ml, default portion         |
| `get_product`             | One product in full, with every portion size Yazio knows for it                                |
| `get_recent_products`     | What you eat regularly for a meal, with your usual portion                                     |
| `create_product`          | Add a food Yazio does not have, private to you, and get its `product_id` back                  |
| `log_food`                | Write products into the diary — a whole meal in one call                                       |
| `quick_add_food`          | Log calories with no product behind them, the app's Quick Add                                  |
| `list_food_log`           | The day's diary by meal, with the `entry_id` to delete a row and the `product_id` to repeat it |
| `delete_food_log_entries` | Remove one or more entries by `entry_id`                                                       |
| `get_daily_summary`       | Eaten versus goal for a day, or a day-by-day table plus averages (up to 31 days)               |
| `get_nutrient_history`    | One nutrient day by day: fibre, sugar, sodium, a vitamin                                       |
| `log_water`               | Set the day's water total in millilitres                                                       |
| `list_exercises`          | Workouts logged for a day and what they burned                                                 |
| `get_goals`               | Calorie, macro, water and step targets, diet split, restriction, current and target weight     |

Every write answers with the macros of that meal, the day's totals so far and the calories left, so
Claude can report them back without a second call.

## Family Plate recipes

Family Plate (the family's meal planner, running on a Mac at home) pushes its recipes and accepted
meal plan to this Worker; the Worker keeps them in D1. Nothing ever calls into the home network, and
logging works with the Mac switched off.

| Tool                       | What it does                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `log_recipe_portion`       | The voice tool: dish as said (or "planned"), grams or portions, meal → logged        |
| `get_meal_plan`            | What is planned for a day or range, with recipe ids                                  |
| `list_recipes`             | Forgiving name search over the recipes, with their Yazio status                      |
| `get_recipe`               | Ingredients, the Yazio product each counts as, nutrition per 100 g and per portion   |
| `import_recipe`            | A recipe from outside Family Plate, from a structured ingredient list                |
| `match_ingredients`        | Ingredient → Yazio product + grams; unsure ones come back as questions (≤ 3 options) |
| `compute_recipe_nutrition` | kcal, protein, carbs, fat, fibre, sugar per 100 g and per portion                    |
| `sync_recipe_to_yazio`     | Create the recipe as your own Yazio food, or return the current version              |

How it works:

- **Matching.** Each ingredient is searched in Yazio's catalogue; raw, generic, verified foods win.
  A near tie with clearly different calories, or a line with no usable amount, becomes a question.
  Answers are remembered per ingredient for every recipe. Salt, pepper, herbs and water never cost a
  question.
- **Grams.** g/kg/ml/l convert exactly (oil and honey with a density); EL/TL/Prise by food; pieces
  ("2 Karotten", "2 Zehen") from a weight you taught it, the product's piece size in Yazio, or a
  table of typical weights.
- **Weight.** Per-100 values are against the raw ingredient sum, or the weighed cooked dish when
  known (`cooked_weight_g`, from Family Plate or said aloud) — which matters for pasta, rice, pulses.
- **Versions.** The Yazio food is made once and reused. When a recipe's nutrition changes, a new
  version ("… (v2)") is made and the old one leaves your food list; entries already logged keep
  their values.
- **One account.** The first Yazio account that uses the recipe tools owns them (stored as a hash);
  any other account is refused. Session tokens are unsigned, so every call confirms the account with
  Yazio itself.

### Setup

```bash
bunx wrangler d1 create yazio-recipes            # put the id into wrangler.jsonc
bunx wrangler d1 migrations apply yazio-recipes --remote
openssl rand -hex 32 | bunx wrangler secret put SYNC_SECRET
bun run deploy
```

In Family Plate's gitignored `backend/.env`:

```
FAMILYPLATE_SYNC_URL=https://<your-worker>.workers.dev
FAMILYPLATE_SYNC_SECRET=<the same secret>
```

Restart Family Plate: it sends everything once, then every change as it happens. Changes made while
the Worker is unreachable wait in a local outbox and go out on the next try or start.
`GET /health` shows the last sync, the recipe count and whether an account is linked.

### `POST /sync/family-plate`

`Authorization: Bearer <SYNC_SECRET>` (compared in constant time; 30 requests a minute per IP).

```jsonc
{
  "recipes": [
    {
      "family_plate_id": "…",
      "name": "…",
      "servings": 3,
      "cooked_weight_g": null,
      "ingredients": [{ "name": "Rote Linsen", "amount": 250, "unit": "g" }],
    },
  ],
  "deleted_recipe_ids": ["…"],
  "meal_plan": [
    { "id": "…", "date": "2026-12-08", "meal": "lunch", "recipe_id": "…", "note": null },
  ],
  "deleted_meal_plan_ids": ["…"],
  "full": false, // true: drop recipes / plan entries not in all_recipe_ids / all_meal_plan_ids
  "all_recipe_ids": ["…"],
  "all_meal_plan_ids": ["…"],
}
```

Answers `{ created, updated, unchanged, deleted, meal_plan: { upserted, deleted } }`. Unchanged
recipes cost no write.

## Security

- **Your Yazio password goes to whoever runs the Worker.** Yazio offers third parties no OAuth,
  only a password grant, so there is no way around it. Deploy your own Worker rather than trusting
  someone else's.
- **No credentials are stored.** No credential logging. The password exists only for the duration
  of one `/token` request; the token goes back to Claude. The D1 recipe store holds recipes, the
  meal plan, ingredient mappings and Yazio product ids — and a hash of the owning account.
- **`SYNC_SECRET`** lives only as a Worker secret and in Family Plate's gitignored `.env`. Rotate it
  with `wrangler secret put SYNC_SECRET` if it may have leaked.
- **`/token` is an unauthenticated login proxy**, so it is rate-limited: 10 requests a minute per
  IP, and 60 a minute per session on the MCP endpoint.
- **The Yazio API is unofficial** (`https://yzapi.yazio.com/v20`) and can change without notice. It
  gates writes on the client's user agent — a request that does not look like the Android app is
  refused with `version_blocked`, so `src/yazio/api.ts` sends the app's own.
- **A Yazio refresh invalidates every access token on the account**, not just the one it replaces —
  including the session on your phone, and the phone's own refresh kills this one. Two things follow.
  The connector never calls Yazio's refresh grant: it signs in again instead, which disturbs nothing.
  A renewal that arrives without the client id and secret is refused, so the client starts the
  authorization flow again rather than spending a refresh.
  And when Yazio does turn a session down mid-call, the Worker answers `401` with
  `WWW-Authenticate`, so Claude renews and retries by itself rather than leaving you to reconnect.

## Limitations

- A food you create is yours alone and can be logged straight away, but it does not turn up in the
  Yazio app's own search until the app rebuilds its catalogue. Nothing here can force that, which is
  what `list_my_products` is for.
- Deleting one of your foods takes it off your list; diary entries already logged with it keep
  their calories, as they do in the app.
- Recipe portions are counted but not described — `list_food_log` says so on its own line. They
  still count towards `get_daily_summary`.
- Energy is always kcal; portions are grams or millilitres, whichever the product uses.
- `log_water` sets the day's total rather than adding to it, which is all Yazio offers.
- Exercise is read-only: `list_exercises` shows what is there, nothing writes to it.

## Development

```bash
bun run dev
```

```bash
bun test
```

```bash
bun run smoke
```

```bash
bun run check
```

```bash
bun run lint
```

- `bun test` — units: dates, nutrient maths, portion resolution, rendering, and the exact requests
  the Yazio client sends.
- `bun run smoke` — every service path against a live account: searches, logs one test entry, reads
  the diary, **deletes the entry again**.
- `bun run check` — the whole path claude.ai walks: discovery documents, the OAuth flow with PKCE,
  then MCP over HTTP with the resulting token. Covers the failure cases too (no token, tampered
  token, foreign `redirect_uri`, wrong password, someone else's code, wrong `code_verifier`) and
  prints exactly the text a model would see. It finishes by bursting `/token` until the rate
  limiter refuses it, which spends that IP's budget — **wait a minute between runs**. Pass a URL to
  check a deployed Worker.
- `bun run lint` — prettier, eslint, tsc and knip.

`wrangler dev` needs Node even when everything else runs on Bun. On a Bun-only machine:
`bun add -d node-linux-x64` (or the package for your platform) and put its `bin` on `PATH`.

Both live scripts need `YAZIO_EMAIL` and `YAZIO_PASSWORD` in the environment or in a gitignored
`.env`. Liveness check: `GET /health`.
