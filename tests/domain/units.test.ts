import { describe, expect, it } from "vitest";
import {
  CREDIT_AMOUNT_MAX,
  addMicro,
  averagePriceMicro,
  averageWithin,
  costOfShares,
  creditsToMicro,
  decimalPriceToMicro,
  isCreditAmount,
  isMicroQuantity,
  isOutcome,
  isPriceMicro,
  isSide,
  mulDivCeil,
  mulDivFloor,
  otherSide,
  parseCreditAmount,
  parseCreditAmountText,
  parsePriceMicro,
  parseSide,
  sharesForBudget,
  subMicro,
  wholeCredits,
} from "../../src/domain/units.js";

/** Matches a DomainError with this code. */
const refusal = (code: string) => expect.objectContaining({ name: "DomainError", code });

describe("credits and microcredits", () => {
  it("converts whole credits exactly, up to the bound payments allows", () => {
    expect(creditsToMicro(0)).toBe(0);
    expect(creditsToMicro(5)).toBe(5_000_000);
    expect(creditsToMicro(CREDIT_AMOUNT_MAX)).toBe(1_000_000_000_000);
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER])("refuses to convert %s credits", (credits) => {
    expect(() => creditsToMicro(credits)).toThrow(refusal("amount_out_of_range"));
  });

  it("counts the whole credits of a balance and drops the fraction", () => {
    expect([0, 999_999, 1_000_000, 5_999_999].map(wholeCredits)).toEqual([0, 0, 1, 5]);
    expect(() => wholeCredits(-1)).toThrow(refusal("amount_out_of_range"));
  });

  it("accepts amounts from 1 to the bound and names the field of anything else", () => {
    expect([1, 1_000_000].map((amount) => parseCreditAmount(amount))).toEqual([1, 1_000_000]);
    for (const bad of [0, -3, 1.5, 1_000_001, "10", null, Number.NaN]) {
      expect(() => parseCreditAmount(bad, "deposit")).toThrow(expect.objectContaining({ name: "DomainError", code: "invalid_amount", field: "deposit" }));
    }
    expect(isCreditAmount(100, 100)).toBe(true);
    expect(() => parseCreditAmount(200, "amount", 100)).toThrow(refusal("invalid_amount"));
  });

  it("reads an amount typed as text only when it is plain digits within the bound", () => {
    expect([parseCreditAmountText("1"), parseCreditAmountText("5000")]).toEqual([1, 5000]);
    for (const bad of ["abc", "", " 5", "1e3", "0x10", "5.5", "-5", "0", "1000001", "99999999999999999"]) {
      expect(() => parseCreditAmountText(bad, "--amount"), bad).toThrow(expect.objectContaining({ code: "invalid_amount", field: "--amount" }));
    }
  });

  it("tells micro quantities from other numbers", () => {
    expect([0, 1, Number.MAX_SAFE_INTEGER].every(isMicroQuantity)).toBe(true);
    expect([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1", null, Number.NaN].some(isMicroQuantity)).toBe(false);
  });
});

describe("prices", () => {
  it("lie on the 0.01 grid from 0.01 to 0.99", () => {
    expect([10_000, 550_000, 990_000].every(isPriceMicro)).toBe(true);
    for (const bad of [0, 5_000, 1_000_000, 995_000, 555_000, 550_000.5, "550000", null]) expect(isPriceMicro(bad)).toBe(false);
  });

  it("are parsed or refused with the field named", () => {
    expect(parsePriceMicro(120_000)).toBe(120_000);
    expect(() => parsePriceMicro(1_000_000, "limit")).toThrow(expect.objectContaining({ name: "DomainError", code: "invalid_price", field: "limit" }));
  });

  it.each([
    [0.01, 10_000],
    [0.29, 290_000],
    [0.55, 550_000],
    [0.57, 570_000],
    [0.99, 990_000],
  ])("convert markets' starting price %s to %s exactly", (decimal, micro) => {
    expect(decimalPriceToMicro(decimal)).toBe(micro);
  });

  it.each([0.555, 1, 0, 1.01, Number.NaN, Number.POSITIVE_INFINITY])("refuse the starting price %s", (decimal) => {
    expect(() => decimalPriceToMicro(decimal)).toThrow(refusal("invalid_price"));
  });
});

describe("exact arithmetic", () => {
  it("adds and subtracts, and fails outside the safe integer range", () => {
    expect(addMicro(2, 3)).toBe(5);
    expect(subMicro(2, 5)).toBe(-3);
    expect(() => addMicro(Number.MAX_SAFE_INTEGER, 1)).toThrow(refusal("amount_out_of_range"));
    expect(() => subMicro(Number.MIN_SAFE_INTEGER, 1)).toThrow(refusal("amount_out_of_range"));
  });

  it("rounds a product quotient down or up", () => {
    expect([mulDivFloor(7, 3, 2), mulDivCeil(7, 3, 2)]).toEqual([10, 11]);
    expect([mulDivFloor(6, 3, 2), mulDivCeil(6, 3, 2)]).toEqual([9, 9]);
  });

  it("keeps the intermediate product exact beyond 2^53", () => {
    // 10^14 microshares at 0.99 multiply to 9.9 x 10^19, far past Number.MAX_SAFE_INTEGER.
    expect(costOfShares(100_000_000_000_000, 990_000)).toBe(99_000_000_000_000);
  });

  it("refuses negative operands and a divisor that is not positive", () => {
    expect(() => mulDivFloor(-1, 1, 1)).toThrow(refusal("amount_out_of_range"));
    expect(() => mulDivCeil(1, -1, 1)).toThrow(refusal("amount_out_of_range"));
    expect(() => mulDivCeil(1, 1, 0)).toThrow(refusal("amount_out_of_range"));
    expect(() => mulDivFloor(1, 1, 0.5)).toThrow(refusal("amount_out_of_range"));
  });
});

describe("trade rounding", () => {
  it("charges a started microcredit in full and buys only whole microshares", () => {
    expect(costOfShares(1, 330_000)).toBe(1);
    expect(sharesForBudget(1, 330_000)).toBe(3);
  });

  it("spends a budget exactly at one price level", () => {
    const budgets = [1, 2, 3, 999_999, 1_000_000, 12_345_678];
    const prices = [10_000, 330_000, 550_000, 990_000];
    for (const price of prices) {
      for (const budget of budgets) expect(costOfShares(sharesForBudget(budget, price), price)).toBe(budget);
    }
  });

  it("rounds the average price up and has none without shares", () => {
    expect(averagePriceMicro(10, 3)).toBe(3_333_334);
    expect(averagePriceMicro(550_000, 1_000_000)).toBe(550_000);
    expect(averagePriceMicro(0, 0)).toBeNull();
  });

  it("compares the average with a limit price without rounding", () => {
    expect(averageWithin(550_000, 1_000_000, 550_000)).toBe(true);
    expect(averageWithin(550_001, 1_000_000, 550_000)).toBe(false);
    expect(averageWithin(0, 0, 10_000)).toBe(true);
  });
});

describe("sides and outcomes", () => {
  it("parses YES and NO only, with the field named", () => {
    expect([parseSide("YES"), parseSide("NO")]).toEqual(["YES", "NO"]);
    for (const bad of ["yes", "", null, 1]) expect(() => parseSide(bad, "side")).toThrow(expect.objectContaining({ name: "DomainError", code: "invalid_side", field: "side" }));
    expect([isSide("NO"), isSide("MAYBE")]).toEqual([true, false]);
  });

  it("has an opposite for each side", () => {
    expect([otherSide("YES"), otherSide("NO")]).toEqual(["NO", "YES"]);
  });

  it("accepts both sides and INVALID as an outcome, while INVALID stays no side", () => {
    expect(["YES", "NO", "INVALID", "MAYBE", null].map(isOutcome)).toEqual([true, true, true, false, false]);
    expect(isSide("INVALID")).toBe(false);
  });
});
