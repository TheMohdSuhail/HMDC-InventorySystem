import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
const enabled = !!process.env.TEST_DATABASE_URL;
if (enabled) {
  if (!new URL(process.env.TEST_DATABASE_URL!).pathname.startsWith("/inventory_validation_"))
    throw new Error("Dedicated test database required");
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}
const { db } = await import("../src/lib/db");
const { executeQuantity } = await import("../src/lib/quantity");
const orders = await import("../src/lib/orders");
const { previewImport, commitImport, sheetToLines } = await import("../src/lib/order-import");
const admin = { id: "import-admin", role: "ADMIN", email: "admin@test.invalid" };

const letters = () =>
  Array.from({ length: 10 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
const stock = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).stock.toString();

describe("sheetToLines", () => {
  it("drops the heading and blank rows and reads column B as quantity", () => {
    expect(
      sheetToLines([["Product Name"], ["TRL1"], [null], ["Oil  60ML", 3], ["X", "abc"]]),
    ).toEqual([
      { row: 2, text: "TRL1", qty: "1" },
      { row: 4, text: "Oil 60ML", qty: "3" },
      { row: 5, text: "X", qty: "1" },
    ]);
  });
});

describe.skipIf(!enabled)("sales import from Excel on MySQL", () => {
  afterAll(() => db.$disconnect());

  it("adds known orders and lists the rest with remarks", async () => {
    const code = letters();
    const unknown = letters();
    await orders.saveTeamMember({ name: "Import seller", code }, admin);
    const tag = randomUUID().slice(0, 8).toUpperCase();
    const oil = await db.product.create({
      data: { name: `HM 15 OIL ${tag} 100ML`, barcode: `B${tag}1`, purchasePrice: "0", sellingPrice: "0" },
    });
    const shilajeet = await db.product.create({
      data: { name: `SHILAJEET ${tag} 10GM`, barcode: `B${tag}2`, purchasePrice: "0", sellingPrice: "0" },
    });
    await executeQuantity(
      {
        requestKey: randomUUID(),
        type: "STOCK_IN",
        notes: "Import validation",
        items: [
          { productId: oil.id, quantity: "5" },
          { productId: shilajeet.id, quantity: "2" },
        ],
      },
      admin,
    );
    const first = `${code}${Date.now()}`;
    const second = `${first}2`;
    const lines = sheetToLines([
      ["Product Name"],
      [first],
      [oil.name.toLowerCase()], // name match ignores case
      [`B${tag}2`], // barcode
      [`SHILAJEET ${tag} 10GM`], // same product again → quantity 2
      ["NO SUCH PRODUCT 1KG"],
      [`${unknown}052`], // unknown salesperson code
      [oil.barcode],
      [second],
      [shilajeet.barcode], // only 2 in stock, both used above
      [oil.barcode, 2],
    ]);

    const preview = await previewImport(lines, admin, "CENTRAL");
    expect(preview.summary).toMatchObject({ orders: 2, products: 4, pieces: "5" });
    expect(await stock(oil.id)).toBe("5");

    const result = await commitImport(lines, admin, "CENTRAL");
    const byRow = new Map(result.rows.map((r) => [r.row, r]));
    expect(byRow.get(6)!.remark).toMatch(/Product not found/);
    expect(byRow.get(7)!.remark).toMatch(new RegExp(`Salesperson code ${unknown} not found`));
    expect(byRow.get(8)!.result).toBe("SKIPPED");
    expect(byRow.get(10)!.remark).toMatch(/Not enough stock/);
    expect(byRow.get(11)!.result).toBe("SAVED");

    expect(await stock(oil.id)).toBe("2");
    expect(await stock(shilajeet.id)).toBe("0");
    const saved = await db.salesOrder.findUniqueOrThrow({ where: { orderNo: first }, include: { items: true } });
    expect(saved.items.map((i) => i.quantity.toString()).sort()).toEqual(["1", "2"]);
    expect(await db.salesOrder.findFirst({ where: { orderNo: `${unknown}052` } })).toBeNull();

    // Importing the same file again saves nothing: both orders are duplicates.
    const again = await commitImport(lines, admin, "CENTRAL");
    expect(again.summary.orders).toBe(0);
    expect(again.rows.find((r) => r.row === 2)!.remark).toMatch(/already saved/);
    expect(await stock(oil.id)).toBe("2");
  });
});
