import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "./helpers/db";

/**
 * Numérotation des factures (HEP-61), en base : la definition of done exige
 * que 100 factures à la suite portent 100 numéros consécutifs — y compris
 * émises en même temps, y compris quand une transaction échoue.
 *
 * Année 2099 : un compteur à part, qui ne touche pas la série réelle.
 */

const YEAR = 2099;

async function nextNumber(tx: Pick<typeof testDb, "$queryRaw">): Promise<string> {
  const rows = await tx.$queryRaw<{ next_invoice_number: string }[]>`SELECT next_invoice_number(${YEAR}::int)`;
  return rows[0].next_invoice_number;
}

const seq = (n: string) => Number(n.split("-")[2]);

beforeEach(() => testDb.invoiceCounter.deleteMany({ where: { year: YEAR } }));
afterAll(async () => {
  await testDb.invoiceCounter.deleteMany({ where: { year: YEAR } });
  await testDb.$disconnect();
});

describe("numérotation continue des factures", () => {
  it("100 factures émises en parallèle : 100 numéros consécutifs, sans doublon ni trou", async () => {
    const numbers = await Promise.all(
      Array.from({ length: 100 }, () => testDb.$transaction((tx) => nextNumber(tx))),
    );
    expect(new Set(numbers).size).toBe(100);
    expect(numbers.map(seq).sort((a, b) => a - b)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(numbers).toContain("FA-2099-000001");
    expect(numbers).toContain("FA-2099-000100");
  });

  it("une transaction annulée rend son numéro : la série ne saute pas", async () => {
    expect(await testDb.$transaction((tx) => nextNumber(tx))).toBe("FA-2099-000001");
    await expect(
      testDb.$transaction(async (tx) => {
        await nextNumber(tx);
        throw new Error("paiement annulé après le tirage");
      }),
    ).rejects.toThrow("paiement annulé");
    expect(await testDb.$transaction((tx) => nextNumber(tx))).toBe("FA-2099-000002");
  });
});
