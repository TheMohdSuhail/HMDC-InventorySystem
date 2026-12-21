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
const admin = { id: "retry-admin", role: "ADMIN", email: "admin@test.invalid" };

describe.skipIf(!enabled)("background scan retries", () => {
  afterAll(() => db.$disconnect());

  it("counts a resent scan once", async () => {
    const code = Array.from({ length: 10 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
    await orders.saveTeamMember({ name: "Retry seller", code }, admin);
    const tag = randomUUID().replace(/-/g, "");
    const p = await db.product.create({
      data: { name: tag, barcode: tag, purchasePrice: "0", sellingPrice: "0" },
    });
    await executeQuantity(
      { requestKey: randomUUID(), type: "STOCK_IN", notes: "Retry", items: [{ productId: p.id, quantity: "10" }] },
      admin,
    );
    const orderNo = `${code}${Date.now()}`;
    const requestKey = randomUUID();
    const scan = { orderNo, code: tag, quantity: "2", requestKey };
    // The same scan sent three times (two at once, as after a timeout) saves once.
    const [a, b] = await Promise.all([orders.scanToOrder(scan, admin), orders.scanToOrder(scan, admin)]);
    const c = await orders.scanToOrder(scan, admin);
    expect([a.repeated, b.repeated].sort()).toEqual([false, true]);
    expect(c.repeated).toBe(true);
    expect(c.order.items[0].quantity.toString()).toBe("2");
    expect((await db.product.findUniqueOrThrow({ where: { id: p.id } })).stock.toString()).toBe("8");
    // A new key is a new scan.
    await orders.scanToOrder({ ...scan, requestKey: randomUUID() }, admin);
    expect((await db.product.findUniqueOrThrow({ where: { id: p.id } })).stock.toString()).toBe("6");
  });
});
