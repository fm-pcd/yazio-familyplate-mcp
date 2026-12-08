/**
 * Quantities: from a recipe line to grams.
 *
 * Family Plate sends an amount and a unit per ingredient (g, kg, ml, l, EL,
 * TL, Prise, Stück — Cookidoo adds Zehe, Bund, Dose and friends). Nutrition is
 * per gram, so every line has to end up as grams. Mass and volume convert
 * exactly (volume with a density for the few foods far from water); spoons,
 * pinches and pieces go through what is known about the food: a weight the
 * user taught us, the piece size Yazio gives the product, or a table of
 * typical weights. Whatever is left is a question for the user.
 */

import { fold, stem, tokens } from "./text";

type UnitKind = "mass" | "volume" | "spoon" | "pinch" | "piece";

interface UnitInfo {
  kind: UnitKind;
  /** Grams (mass), ml (volume) or grams per unit (spoon, pinch). */
  factor: number;
}

const UNITS: Record<string, UnitInfo> = {
  mg: { kind: "mass", factor: 0.001 },
  g: { kind: "mass", factor: 1 },
  gr: { kind: "mass", factor: 1 },
  gramm: { kind: "mass", factor: 1 },
  kg: { kind: "mass", factor: 1000 },
  kilogramm: { kind: "mass", factor: 1000 },
  ml: { kind: "volume", factor: 1 },
  milliliter: { kind: "volume", factor: 1 },
  cl: { kind: "volume", factor: 10 },
  dl: { kind: "volume", factor: 100 },
  l: { kind: "volume", factor: 1000 },
  liter: { kind: "volume", factor: 1000 },
  tasse: { kind: "volume", factor: 240 },
  tassen: { kind: "volume", factor: 240 },
  el: { kind: "spoon", factor: 15 },
  essloeffel: { kind: "spoon", factor: 15 },
  tl: { kind: "spoon", factor: 5 },
  teeloeffel: { kind: "spoon", factor: 5 },
  msp: { kind: "pinch", factor: 0.5 },
  messerspitze: { kind: "pinch", factor: 0.5 },
  prise: { kind: "pinch", factor: 0.5 },
  prisen: { kind: "pinch", factor: 0.5 },
};

/** Units that count things; the weight of one depends on the food. */
const PIECE_UNITS: Record<string, number | null> = {
  "": null,
  stueck: null,
  stk: null,
  st: null,
  zehe: 4,
  zehen: 4,
  scheibe: 25,
  scheiben: 25,
  bund: 30,
  dose: 400,
  dosen: 400,
  glas: 350,
  becher: 200,
  packung: null,
  pck: null,
  pkg: null,
  paeckchen: null,
  handvoll: 30,
  zweig: 1,
  zweige: 1,
  stiel: 1,
  stiele: 1,
  blatt: 0.3,
  blaetter: 0.3,
  stange: null,
  stangen: null,
  staengel: null,
  kopf: null,
  knolle: null,
  kugel: 125,
  tafel: 100,
  wuerfel: null,
  beutel: null,
  portion: null,
  portionen: null,
};

/**
 * Typical weight of one piece, in grams, by food. Checked in order, so the
 * more specific names come first ("Frühlingszwiebel" before "Zwiebel").
 */
const PIECE_WEIGHTS: Array<[string, number]> = [
  ["fruehlingszwiebel", 15],
  ["lauchzwiebel", 15],
  ["schalotte", 30],
  ["knoblauchzehe", 4],
  ["knoblauch", 4],
  ["zwiebel", 100],
  ["kirschtomate", 15],
  ["cherrytomate", 15],
  ["cocktailtomate", 15],
  ["tomate", 100],
  ["suesskartoffel", 250],
  ["kartoffel", 120],
  ["karotte", 80],
  ["moehre", 80],
  ["paprika", 160],
  ["zucchini", 250],
  ["aubergine", 300],
  ["gurke", 400],
  ["lauch", 200],
  ["porree", 200],
  ["staudensellerie", 50],
  ["champignon", 20],
  ["brokkoli", 400],
  ["blumenkohl", 600],
  ["avocado", 170],
  ["eigelb", 18],
  ["eiweiss", 30],
  ["eier", 60],
  ["ei", 60],
  ["apfel", 150],
  ["birne", 170],
  ["banane", 120],
  ["zitrone", 100],
  ["limette", 60],
  ["orange", 180],
  ["mango", 300],
  ["kiwi", 75],
  ["pfirsich", 150],
  ["nektarine", 150],
  ["dattel", 8],
  ["ingwer", 15],
  ["chili", 10],
  ["peperoni", 10],
  ["lorbeer", 0.2],
  ["mozzarella", 125],
  ["broetchen", 60],
  ["tortilla", 60],
  ["wrap", 60],
  ["haehnchenbrust", 150],
  ["huehnerbrust", 150],
];

/** Grams per tablespoon where it differs much from 15. Teaspoons are a third. */
const SPOON_WEIGHTS: Array<[string, number]> = [
  ["oel", 13],
  ["mehl", 10],
  ["staerke", 10],
  ["honig", 20],
  ["sirup", 20],
  ["pulver", 7],
  ["gewuerz", 7],
  ["paprika", 7],
  ["zimt", 7],
  ["kurkuma", 7],
  ["kreuzkuemmel", 7],
  ["oregano", 3],
  ["kraeuter", 3],
  ["thymian", 3],
];

/** g/ml where a food is far from water. */
const DENSITIES: Array<[string, number]> = [
  ["oel", 0.92],
  ["honig", 1.4],
  ["sirup", 1.3],
  ["sahne", 1.0],
];

/**
 * Ingredients worth nothing to a calorie count. They never cost a question:
 * with no amount they count as zero, and a small amount is ignored.
 */
const NEGLIGIBLE = [
  "salz",
  "pfeffer",
  "wasser",
  "eiswuerfel",
  "muskat",
  "chiliflocken",
  "paprikapulver",
  "currypulver",
  "kreuzkuemmel",
  "kurkuma",
  "zimt",
  "oregano",
  "thymian",
  "rosmarin",
  "basilikum",
  "petersilie",
  "schnittlauch",
  "koriander",
  "dill",
  "minze",
  "lorbeer",
  "nelke",
  "piment",
  "vanille",
  "backpulver",
  "natron",
  "hefe",
  "gewuerz",
  "kraeuter",
  "essig",
];

/** Grams under which a negligible ingredient is not even looked up. */
const NEGLIGIBLE_GRAMS = 10;

function lookup<T>(table: Array<[string, T]>, name: string): T | undefined {
  const words = tokens(name);
  const compact = fold(name).replaceAll(" ", "");
  for (const [food, value] of table) {
    // Short names ("öl", "ei") only count at the end of a compound, so
    // "Olivenöl" is oil but "Reis" is not an egg.
    // The food must be inside the name, never the other way round: "Zwiebel"
    // is not a "Frühlingszwiebel".
    const inCompound = food.length >= 4 ? compact.includes(food) : compact.endsWith(food);
    if (inCompound || words.includes(stem(food))) return value;
  }
  return undefined;
}

function unitInfo(
  unit: string | null | undefined,
): UnitInfo | { kind: "piece"; factor: number | null } {
  const key = fold(unit ?? "").replaceAll(" ", "");
  const known = UNITS[key];
  if (known) return known;
  return { kind: "piece", factor: key in PIECE_UNITS ? (PIECE_UNITS[key] ?? null) : null };
}

/** Whether the unit counts pieces, so a learned "grams per piece" applies. */
export function isPieceUnit(unit: string | null | undefined): boolean {
  return unitInfo(unit).kind === "piece";
}

/** Whether an ingredient may be left out of the count without asking. */
export function isNegligible(name: string, grams: number | null): boolean {
  if (grams !== null && grams > NEGLIGIBLE_GRAMS) return fold(name).includes("wasser");
  const compact = fold(name).replaceAll(" ", "");
  return NEGLIGIBLE.some((food) => compact.includes(food));
}

/** Whether the food has no calories at all but still adds weight to the pot. */
export function isWater(name: string): boolean {
  const words = fold(name).split(" ");
  return words.includes("wasser") || words.includes("eiswuerfel");
}

interface GramsEstimate {
  grams: number;
  /** 1 for an exact conversion, lower for a typical weight. */
  confidence: number;
  /** How the figure came about, for the user: "100 g per piece (typical)". */
  basis: string;
}

/** What is known about one piece of the food, best source first. */
interface PieceKnowledge {
  /** Taught by the user, remembered per ingredient. */
  learnedGramsPerUnit?: number | null;
  /** From the matched Yazio product's piece-like portion. */
  productPieceGrams?: number | null;
}

/**
 * Grams of an ingredient line, or `null` when only the user can say.
 *
 * Exact units convert with full confidence. A count of pieces uses, in order:
 * the weight the user taught for this food, the piece size Yazio lists for the
 * product, the weight implied by the unit itself (a Zehe, a Dose), then the
 * table of typical weights.
 */
export function toGrams(
  name: string,
  amount: number | null | undefined,
  unit: string | null | undefined,
  known: PieceKnowledge = {},
): GramsEstimate | null {
  if (amount === null || amount === undefined || !(amount > 0)) return null;

  const info = unitInfo(unit);
  const round = (value: number) => Math.round(value * 10) / 10;

  switch (info.kind) {
    case "mass":
      return { grams: round(amount * info.factor), confidence: 1, basis: "weighed" };
    case "volume": {
      const density = lookup(DENSITIES, name) ?? 1;
      return {
        grams: round(amount * info.factor * density),
        confidence: density === 1 ? 0.95 : 1,
        basis: "ml as g",
      };
    }
    case "spoon": {
      const perTablespoon = lookup(SPOON_WEIGHTS, name) ?? 15;
      const perUnit = info.factor === 5 ? perTablespoon / 3 : perTablespoon;
      return {
        grams: round(amount * perUnit),
        confidence: 0.85,
        basis: `${round(perUnit)} g per spoon`,
      };
    }
    case "pinch":
      return { grams: round(amount * info.factor), confidence: 0.9, basis: "pinch" };
    case "piece": {
      if (known.learnedGramsPerUnit) {
        return {
          grams: round(amount * known.learnedGramsPerUnit),
          confidence: 1,
          basis: `${known.learnedGramsPerUnit} g each (you said)`,
        };
      }
      const unitKey = fold(unit ?? "");
      const plainCount =
        unitKey === "" || unitKey === "stueck" || unitKey === "stk" || unitKey === "st";
      if (plainCount && known.productPieceGrams) {
        return {
          grams: round(amount * known.productPieceGrams),
          confidence: 0.85,
          basis: `${known.productPieceGrams} g each (Yazio)`,
        };
      }
      if (info.factor !== null) {
        return {
          grams: round(amount * info.factor),
          confidence: 0.7,
          basis: `${info.factor} g per ${unit} (typical)`,
        };
      }
      const typical = plainCount ? lookup(PIECE_WEIGHTS, name) : undefined;
      if (typical !== undefined) {
        return {
          grams: round(amount * typical),
          confidence: 0.75,
          basis: `${typical} g each (typical)`,
        };
      }
      return null;
    }
  }
}

/**
 * Read "250 g Rote Linsen", "½ TL Salz" or "1-2 Zwiebeln" into amount, unit
 * and name. A range counts as its middle. No number means no amount.
 */
export function parseIngredientLine(line: string): {
  amount: number | null;
  unit: string | null;
  name: string;
} {
  const text = line.trim();
  const fractions: Record<string, number> = {
    "½": 0.5,
    "¼": 0.25,
    "¾": 0.75,
    "⅓": 1 / 3,
    "⅔": 2 / 3,
  };
  const number = String.raw`(?:\d+\s*/\s*\d+|\d+(?:[.,]\d+)?(?:\s*[½¼¾⅓⅔])?|[½¼¾⅓⅔])`;
  const match = new RegExp(String.raw`^(${number})(?:\s*(?:-|–|bis)\s*(${number}))?\s*(.*)$`).exec(
    text,
  );

  if (!match) return { amount: null, unit: null, name: text };

  const value = (raw: string): number => {
    const trimmed = raw.replace(/\s+/g, "");
    if (trimmed in fractions) return fractions[trimmed];
    if (trimmed.includes("/")) {
      const [top, bottom] = trimmed.split("/").map(Number);
      return bottom ? top / bottom : NaN;
    }
    const tail = trimmed.at(-1) ?? "";
    if (tail in fractions) return Number(trimmed.slice(0, -1).replace(",", ".")) + fractions[tail];
    return Number(trimmed.replace(",", "."));
  };

  const from = value(match[1]);
  const to = match[2] ? value(match[2]) : from;
  const amount = Number.isFinite(from) && Number.isFinite(to) ? (from + to) / 2 : null;

  const rest = match[3].trim();
  const [first, ...others] = rest.split(/\s+/);
  const firstKey = fold(first ?? "").replaceAll(" ", "");
  const isUnit =
    first !== undefined && (firstKey in UNITS || (firstKey !== "" && firstKey in PIECE_UNITS));

  if (isUnit && others.length > 0) {
    return { amount, unit: first.replace(/\.$/, ""), name: others.join(" ") };
  }
  return { amount, unit: null, name: rest || text };
}
