/**
 * Text helpers for recipe and ingredient names.
 *
 * Names arrive in German from Family Plate and from speech ("die
 * Linsen-Bolognese"), and Yazio's catalogue spells the same food a dozen ways.
 * Everything here folds those differences away so that two spellings of one
 * food compare equal: case, umlauts, hyphens, simple plurals, and prep words
 * that say how a food is cut rather than what it is.
 */

/** Words that describe preparation or size, not the food. */
const PREP_WORDS = new Set([
  "frisch",
  "frische",
  "frischer",
  "frisches",
  "gehackt",
  "gehackte",
  "gewuerfelt",
  "gewuerfelte",
  "geschnitten",
  "gerieben",
  "geriebener",
  "geriebene",
  "geschaelt",
  "geschaelte",
  "fein",
  "grob",
  "klein",
  "kleine",
  "kleiner",
  "gross",
  "grosse",
  "grosser",
  "mittelgross",
  "mittelgrosse",
  "mittelgrosser",
  "bio",
  "tk",
  "tiefgekuehlt",
  "optional",
  "etwas",
  "ca",
  "circa",
  "zum",
  "braten",
  "nach",
  "belieben",
  "geschmack",
  "und",
  "oder",
  "in",
  "stuecken",
  "scheiben",
  "wuerfeln",
  "ringen",
  "streifen",
]);

/** Lowercase, umlauts and ß spelled out, punctuation and hyphens to spaces. */
export function fold(value: string): string {
  return value
    .toLowerCase()
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Strip one plural or inflection ending so "Zwiebeln" and "Zwiebel" meet. */
export function stem(word: string): string {
  if (word.length < 4) return word;
  for (const ending of ["en", "n", "e", "s"]) {
    if (word.endsWith(ending) && word.length - ending.length >= 3) {
      return word.slice(0, -ending.length);
    }
  }
  return word;
}

/**
 * The food an ingredient line names, without prep notes, parentheses, numbers
 * or the part after a comma ("Zwiebel, in Würfeln" → "Zwiebel").
 */
export function cleanIngredientName(name: string): string {
  const head = name
    .replace(/\([^)]*\)/g, " ")
    .split(",")[0]
    .replace(/[0-9½¼¾⅓⅔.,/]+/g, " ");

  const words = head.split(/\s+/).filter((word) => word !== "" && !PREP_WORDS.has(fold(word)));

  return (words.length > 0 ? words.join(" ") : name).trim();
}

/** Folded, stemmed word list of a name — what similarity is computed on. */
export function tokens(value: string): string[] {
  return fold(value)
    .split(" ")
    .filter((word) => word.length > 1 && !PREP_WORDS.has(word))
    .map(stem);
}

/** The key an ingredient mapping is remembered under. */
export function ingredientKey(name: string): string {
  return tokens(cleanIngredientName(name)).join(" ");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** Whether two stemmed words name the same thing, compounds and typos included. */
export function wordsMatch(query: string, candidate: string): boolean {
  if (query === candidate) return true;
  if (query.length >= 4 && candidate.includes(query)) return true;
  if (candidate.length >= 4 && query.includes(candidate)) return true;
  return query.length >= 5 && levenshtein(query, candidate) <= 1;
}

/**
 * How well a spoken or typed query names a recipe, 0–1.
 *
 * Every query word has to turn up in the name for a full score. Compounds are
 * matched with the spaces taken out on both sides, so "Linsen-Bolognese" finds
 * "One Pot Penne mit Linsenbolognese".
 */
export function nameScore(query: string, name: string): number {
  const wanted = tokens(query);
  if (wanted.length === 0) return 0;

  const have = tokens(name);
  const compactName = fold(name).replaceAll(" ", "");
  const compactQuery = fold(query).replaceAll(" ", "");

  if (compactQuery.length >= 4 && compactName.includes(compactQuery)) return 1;

  const matched = wanted.filter((word) => have.some((other) => wordsMatch(word, other))).length;
  return matched / wanted.length;
}
