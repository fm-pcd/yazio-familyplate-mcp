/**
 * Quantity conversion, nutrition arithmetic, name matching and product
 * scoring — the pure parts of the recipe tools.
 */

import { describe, expect, it } from "bun:test";

import { confidenceOf, rankCandidates, scoreCandidate, type Candidate } from "../src/recipes/match";
import {
  computeNutrition,
  forGrams,
  samePer100,
  waterWarning,
  type FullNutrients,
} from "../src/recipes/nutrition";
import { cleanIngredientName, ingredientKey, nameScore } from "../src/recipes/text";
import { isNegligible, isWater, parseIngredientLine, toGrams } from "../src/recipes/units";

const n = (
  kcal: number,
  protein: number,
  carbs: number,
  fat: number,
  fiber = 0,
  sugar = 0,
): FullNutrients => ({
  kcal,
  protein,
  carbs,
  fat,
  fiber,
  sugar,
});

describe("parseIngredientLine", () => {
  it("reads amount, unit and name", () => {
    expect(parseIngredientLine("250 g Rote Linsen")).toEqual({
      amount: 250,
      unit: "g",
      name: "Rote Linsen",
    });
    expect(parseIngredientLine("2 EL Olivenöl")).toEqual({
      amount: 2,
      unit: "EL",
      name: "Olivenöl",
    });
    expect(parseIngredientLine("2 Zehen Knoblauch")).toEqual({
      amount: 2,
      unit: "Zehen",
      name: "Knoblauch",
    });
  });

  it("reads fractions, decimals and ranges", () => {
    expect(parseIngredientLine("½ TL Salz").amount).toBe(0.5);
    expect(parseIngredientLine("1 ½ EL Mehl").amount).toBe(1.5);
    expect(parseIngredientLine("0,5 l Milch")).toEqual({ amount: 0.5, unit: "l", name: "Milch" });
    expect(parseIngredientLine("1/4 TL Zimt").amount).toBe(0.25);
    expect(parseIngredientLine("1-2 Zwiebeln")).toEqual({
      amount: 1.5,
      unit: null,
      name: "Zwiebeln",
    });
    expect(parseIngredientLine("1 - 2 Zwiebeln").amount).toBe(1.5);
  });

  it("leaves a line without a number alone", () => {
    expect(parseIngredientLine("Salz und Pfeffer")).toEqual({
      amount: null,
      unit: null,
      name: "Salz und Pfeffer",
    });
  });

  it("does not take a food for a unit", () => {
    expect(parseIngredientLine("3 Eier")).toEqual({ amount: 3, unit: null, name: "Eier" });
  });
});

describe("toGrams", () => {
  it("converts mass and volume exactly", () => {
    expect(toGrams("Rote Linsen", 250, "g")).toMatchObject({ grams: 250, confidence: 1 });
    expect(toGrams("Mehl", 0.5, "kg")?.grams).toBe(500);
    expect(toGrams("Passierte Tomaten", 500, "ml")?.grams).toBe(500);
    expect(toGrams("Milch", 1, "l")?.grams).toBe(1000);
  });

  it("uses a density for oil", () => {
    expect(toGrams("Olivenöl", 100, "ml")?.grams).toBe(92);
  });

  it("weighs spoons by food", () => {
    expect(toGrams("Olivenöl", 2, "EL")?.grams).toBe(26);
    expect(toGrams("Mehl", 3, "EL")?.grams).toBe(30);
    expect(toGrams("Zucker", 1, "EL")?.grams).toBe(15);
    expect(toGrams("Zucker", 3, "TL")?.grams).toBe(15);
    expect(toGrams("Honig", 1, "TL")?.grams).toBeCloseTo(6.7, 1);
  });

  it("weighs pieces: learned first, then Yazio, then typical", () => {
    expect(
      toGrams("Zwiebel", 2, "Stück", { learnedGramsPerUnit: 120, productPieceGrams: 90 }),
    ).toMatchObject({
      grams: 240,
      confidence: 1,
    });
    expect(toGrams("Zwiebel", 2, "Stück", { productPieceGrams: 90 })?.grams).toBe(180);
    expect(toGrams("Zwiebel", 2, "Stück")?.grams).toBe(200);
    expect(toGrams("Karotten", 3, null)?.grams).toBe(240);
    expect(toGrams("Eier", 3, null)?.grams).toBe(180);
    expect(toGrams("Frühlingszwiebeln", 4, "Stück")?.grams).toBe(60);
  });

  it("knows unit sizes like Zehe and Dose", () => {
    expect(toGrams("Knoblauch", 2, "Zehen")?.grams).toBe(8);
    expect(toGrams("Gehackte Tomaten", 1, "Dose")?.grams).toBe(400);
    expect(toGrams("Prise Salz", 1, "Prise")?.grams).toBe(0.5);
  });

  it("does not mistake a short food name inside another word", () => {
    // "Reis" contains "ei", and must not weigh like an egg.
    expect(toGrams("Reis", 1, "Stück")).toBeNull();
  });

  it("gives up when only the user can know", () => {
    expect(toGrams("Feta", 1, "Packung")).toBeNull();
    expect(toGrams("Rote Linsen", null, "g")).toBeNull();
    expect(toGrams("Olivenöl", 0, "EL")).toBeNull();
  });
});

describe("negligible ingredients", () => {
  it("counts salt, pepper and herbs as nothing without asking", () => {
    expect(isNegligible("Salz", null)).toBe(true);
    expect(isNegligible("Pfeffer, frisch gemahlen", 1)).toBe(true);
    expect(isNegligible("Petersilie", 5)).toBe(true);
    expect(isNegligible("Rote Linsen", null)).toBe(false);
  });

  it("only ignores a large amount when it is water", () => {
    expect(isNegligible("Petersilie", 50)).toBe(false);
    expect(isNegligible("Wasser", 500)).toBe(true);
    expect(isWater("Wasser")).toBe(true);
    expect(isWater("Kokoswasser")).toBe(false);
  });
});

describe("names", () => {
  it("finds a compound spoken with a hyphen", () => {
    expect(nameScore("Linsen-Bolognese", "One Pot Penne mit Linsenbolognese")).toBe(1);
    expect(nameScore("linsen bolognese", "One Pot Penne mit Linsenbolognese")).toBe(1);
    expect(nameScore("Bolognese", "One Pot Penne mit Linsenbolognese")).toBe(1);
  });

  it("forgives plurals and umlauts", () => {
    expect(nameScore("Kartoffel Gratin", "Kartoffelgratin")).toBe(1);
    expect(nameScore("Kaesespaetzle", "Käsespätzle")).toBe(1);
    expect(nameScore("Gemüsesuppe", "Linsensuppe")).toBeLessThan(0.75);
  });

  it("keys ingredients the same whatever the prep note or plural", () => {
    expect(ingredientKey("Zwiebeln, gewürfelt")).toBe(ingredientKey("Zwiebel"));
    expect(ingredientKey("frische Karotten")).toBe(ingredientKey("Karotte"));
    expect(cleanIngredientName("Tomaten (gehackt, aus der Dose)")).toBe("Tomaten");
  });
});

describe("computeNutrition", () => {
  // One Pot Penne mit Linsenbolognese, 3 portions, as in Family Plate.
  const lines = [
    { grams: 250, per100: n(340, 24, 50, 1.5, 11, 2) }, // Rote Linsen
    { grams: 500, per100: n(32, 1.4, 5, 0.2, 1, 4.5) }, // Passierte Tomaten
    { grams: 160, per100: n(36, 0.9, 7, 0.2, 3, 5) }, // 2 Karotten
    { grams: 400, per100: n(350, 13, 64, 2.5, 8, 3) }, // Vollkornnudeln
    { grams: 100, per100: n(40, 1.2, 9, 0.2, 2, 4) }, // Zwiebel
    { grams: 0.5, per100: null }, // Salz, not counted
  ];

  it("matches a control calculation by hand within 5 %", () => {
    // By hand: 850 + 160 + 57.6 + 1400 + 40 = 2507.6 kcal in 1410.5 g.
    const byHand = (2507.6 / 1410.5) * 100;
    const result = computeNutrition(lines, 3);

    expect(Math.abs(result.per100.kcal - byHand) / byHand).toBeLessThan(0.05);
    expect(result.per100.kcal).toBe(178);
    expect(result.total.kcal).toBe(2508);
    expect(result.rawWeight).toBe(1411);
    expect(result.usesCookedWeight).toBe(false);
  });

  it("divides by the cooked weight when there is one", () => {
    const result = computeNutrition(lines, 3, 2000);
    expect(result.referenceWeight).toBe(2000);
    expect(result.per100.kcal).toBe(125);
    expect(result.portionGrams).toBe(667);
    expect(result.perPortion.kcal).toBe(836);
  });

  it("sums protein, carbs, fat, fibre and sugar", () => {
    const result = computeNutrition(lines, 3);
    // Protein by hand: 60 + 7 + 1.44 + 52 + 1.2 = 121.64 g.
    expect(result.total.protein).toBeCloseTo(121.6, 1);
    expect(result.total.fiber).toBeCloseTo(27.5 + 5 + 4.8 + 32 + 2, 1);
    expect(result.per100.sugar).toBeGreaterThan(0);
  });

  it("refuses a recipe that weighs nothing", () => {
    expect(() => computeNutrition([{ grams: 0, per100: null }], 2)).toThrow();
  });

  it("scales per-100 values to a portion", () => {
    expect(forGrams(n(178, 8.6, 30, 1.3), 300)).toEqual(n(534, 25.8, 90, 3.9));
  });

  it("warns about swelling foods only without a cooked weight", () => {
    expect(waterWarning(["Rote Linsen", "Zwiebel"], false)).toBe(true);
    expect(waterWarning(["Rote Linsen"], true)).toBe(false);
    expect(waterWarning(["Quark", "Beeren"], false)).toBe(false);
  });

  it("treats rounding noise as the same food", () => {
    expect(samePer100(n(178, 8.6, 30, 1.3), n(178.4, 8.65, 30.1, 1.3))).toBe(true);
    expect(samePer100(n(178, 8.6, 30, 1.3), n(190, 8.6, 30, 1.3))).toBe(false);
  });
});

describe("product scoring", () => {
  const candidate = (name: string, extra: Partial<Candidate> = {}): Candidate => ({
    productId: name,
    name,
    producer: null,
    verified: true,
    baseUnit: "g",
    per100: n(340, 24, 50, 1.5),
    pieceGrams: null,
    ...extra,
  });

  it("prefers the raw generic food over brands and cooked versions", () => {
    const ranked = rankCandidates("Rote Linsen", [
      candidate("Rote Linsen, gekocht", { per100: n(116, 9, 20, 0.4) }),
      candidate("Rote Linsen", { producer: "Alnatura", verified: false }),
      candidate("Rote Linsen"),
    ]);
    expect(ranked[0]).toMatchObject({ name: "Rote Linsen", producer: null });
    expect(ranked.at(-1)?.name).toBe("Rote Linsen, gekocht");
  });

  it("is confident about a clear winner", () => {
    const ranked = rankCandidates("Rote Linsen", [
      candidate("Rote Linsen"),
      candidate("Linsensuppe", { verified: false }),
    ]);
    expect(confidenceOf(ranked)).toBeGreaterThanOrEqual(0.6);
  });

  it("doubts a near tie with different calories", () => {
    const ranked = rankCandidates("Joghurt", [
      candidate("Joghurt 3,5 %", { per100: n(65, 3.5, 4, 3.5) }),
      candidate("Joghurt 0,1 %", { per100: n(35, 3.5, 4, 0.1) }),
    ]);
    expect(confidenceOf(ranked)).toBeLessThan(ranked[0].score);
  });

  // The three hits that made the live smoke test ask three questions.
  it("takes the fresh carrot over carrot juice", () => {
    const ranked = rankCandidates("Karotte", [
      candidate("Karotten (Möhren), frisch", { per100: n(39, 1, 7, 0.2) }),
      candidate("Karottensaft (Möhrensaft)", { per100: n(24, 0.6, 5, 0.1) }),
      candidate("Karotte", { producer: "Karotte Roh", verified: false, per100: n(41, 1, 7, 0.2) }),
    ]);
    expect(ranked[0].name).toBe("Karotten (Möhren), frisch");
    expect(confidenceOf(ranked, 160)).toBeGreaterThanOrEqual(0.6);
  });

  it("does not ask which brand when the generic food is there", () => {
    const ranked = rankCandidates("Passierte Tomaten", [
      candidate("Tomaten (passiert), Konserve", { per100: n(21, 1, 3.5, 0.2) }),
      candidate("Passierte Tomaten", { producer: "Baresa", per100: n(30, 1.3, 4.5, 0.2) }),
      candidate("Passierte Tomaten", { producer: "Mutti", per100: n(36, 1.6, 5.5, 0.2) }),
    ]);
    expect(ranked[0].name).toBe("Tomaten (passiert), Konserve");
    expect(confidenceOf(ranked, 500)).toBeGreaterThanOrEqual(0.6);
  });

  it("does not ask when the difference is a few calories", () => {
    const ranked = rankCandidates("Tomatenmark", [
      candidate("Tomatenmark, Konserve", { per100: n(74, 4, 13, 0.5) }),
      candidate("Tomatenmark 2-fach", { per100: n(122, 6, 20, 0.5) }),
    ]);
    expect(confidenceOf(ranked, 30)).toBeGreaterThanOrEqual(0.6);
    expect(confidenceOf(ranked, 300)).toBeLessThan(0.6);
  });

  it("still asks between two generic variants that change the recipe", () => {
    const ranked = rankCandidates("Joghurt", [
      candidate("Joghurt 3,5 %", { per100: n(65, 3.5, 4, 3.5) }),
      candidate("Joghurt 0,1 %", { per100: n(35, 3.5, 4, 0.1) }),
    ]);
    expect(confidenceOf(ranked, 150)).toBeLessThan(0.6);
  });

  it("scores an unrelated product low", () => {
    expect(scoreCandidate("Rote Linsen", candidate("Schokolade"))).toBeLessThan(0.3);
  });
});
