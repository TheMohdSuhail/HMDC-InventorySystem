import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
const { saveScanBatch } = await import("../src/lib/order-batch");
const { commitImport } = await import("../src/lib/order-import");
const admin = { id: "batch-admin", role: "ADMIN", email: "admin@test.invalid" };

const letters = () =>
  Array.from({ length: 10 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
let seq = 0;
const team = letters();
const nextNo = () => `${team}${Date.now()}${++seq}`;
const tag = () => randomUUID().replace(/-/g, "");

async function product(stock: number, data: Record<string, unknown> = {}) {
  const code = tag();
  const p = await db.product.create({
    data: { name: `P ${code}`, barcode: code, purchasePrice: "0", sellingPrice: "0", ...data },
  });
  if (stock)
    await executeQuantity(
      { requestKey: randomUUID(), type: "STOCK_IN", notes: "Batch", items: [{ productId: p.id, quantity: String(stock) }] },
      admin,
    );
  return { ...p, code };
}
const stockOf = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).stock.toString();
const check = (orderNo: string, entry: string) => ({ id: randomUUID(), kind: "check", entry, orderNo, ownerId: undefined });
const scan = (orderNo: string, entry: string, code: string, quantity = "1", ownerId = "CENTRAL") => ({
  id: randomUUID(),
  kind: "scan",
  entry,
  orderNo,
  ownerId,
  code,
  quantity,
});

describe.skipIf(!enabled)("saving queued scans together", () => {
  beforeAll(async () => {
    await orders.saveTeamMember({ name: "Batch seller", code: team }, admin);
  });
  afterAll(() => db.$disconnect());

  it("saves several orders at once and keeps stock, lines and history right", async () => {
    const [a, b] = [await product(10), await product(10)];
    const [n1, n2] = [nextNo(), nextNo()];
    const r = await saveScanBatch(
      {
        jobs: [
          check(n1, "e1"),
          scan(n1, "e1", b.code, "2"),
          scan(n1, "e1", a.code),
          scan(n1, "e1", b.code, "1.5"),
          check(n2, "e2"),
          scan(n2, "e2", a.name.toLowerCase(), "3"),
        ],
      },
      admin,
    );
    expect(r.results.every((x) => !x.error && !x.duplicate)).toBe(true);
    // Lines stay in the order they were scanned; repeated products add up.
    expect(r.orders[n1].items.map((i) => [i.productId, i.quantity.toString()])).toEqual([
      [b.id, "3.5"],
      [a.id, "1"],
    ]);
    expect(r.orders[n1].teamMember.code).toBe(team);
    expect(await stockOf(a.id)).toBe("6");
    expect(await stockOf(b.id)).toBe("6.5");
    const moved = await db.stockMovement.findMany({ where: { reference: r.orders[n1].id } });
    expect(moved.reduce((n, m) => n + Number(m.quantity), 0)).toBe(-4.5);
    expect(await db.auditLog.count({ where: { action: "ORDER_CREATE", reference: r.orders[n2].id } })).toBe(1);
  });

  it("refuses only the wrong scans", async () => {
    const [p, archived] = [await product(3), await product(5, { active: true })];
    await db.product.update({ where: { id: archived.id }, data: { active: false } });
    const no = nextNo();
    const r = await saveScanBatch(
      {
        jobs: [
          check(no, "e"),
          scan(no, "e", p.code, "2"),
          scan(no, "e", "missing-" + tag()),
          scan(no, "e", p.code, "2"),
          scan(no, "e", archived.code),
          scan(no, "e", p.code, "0"),
          scan(no, "e", p.code, "1"),
          scan("QQQQQQQQQZ1", "x", p.code),
        ],
      },
      admin,
    );
    expect(r.results.map((x) => x.error?.replace(/[":].*/, "").trim() ?? "ok")).toEqual([
      "ok",
      "ok",
      "No product found for",
      "Not enough stock",
      "Product is archived",
      expect.any(String),
      "ok",
      "No team member has code QQQQQQQQQZ. Add them under Team first.",
    ]);
    expect(await stockOf(p.id)).toBe("0");
    expect(r.orders[no].items).toHaveLength(1);
  });

  it("leaves nothing behind when every scan of a new order is refused", async () => {
    const no = nextNo();
    const r = await saveScanBatch({ jobs: [check(no, "e"), scan(no, "e", (await product(0)).code)] }, admin);
    expect(r.results[1].error).toMatch(/^Not enough stock/);
    expect(await db.salesOrder.count({ where: { orderNo: no } })).toBe(0);
  });

  it("blocks scans entered under an order ID that already exists", async () => {
    const p = await product(5);
    const no = nextNo();
    await saveScanBatch({ jobs: [scan(no, "first", p.code)] }, admin);
    const r = await saveScanBatch({ jobs: [check(no, "again"), scan(no, "again", p.code)] }, admin);
    expect(r.results[0].duplicate).toBe(true);
    expect(r.results[1].error).toMatch(/^Duplicate order ID/);
    // Opened on purpose (no check): adds to the order.
    await saveScanBatch({ jobs: [scan(no, "opened", p.code)] }, admin);
    expect(await stockOf(p.id)).toBe("3");
    // Returned orders take no more scans.
    await orders.setOrderStatus({ id: r.orders[no].id, status: "RETURNED" }, admin);
    const closed = await saveScanBatch({ jobs: [scan(no, "late", p.code)] }, admin);
    expect(closed.results[0].error).toMatch(/is Returned/);
  });

  it("counts a batch once however often it is sent", async () => {
    const p = await product(20);
    const no = nextNo();
    const jobs = [check(no, "e"), scan(no, "e", p.code, "2"), scan(no, "e", p.code, "3")];
    // Two at once (as after a timeout), then again with more scans added behind.
    const both = await Promise.all([saveScanBatch({ jobs }, admin), saveScanBatch({ jobs }, admin)]);
    const later = await saveScanBatch({ jobs: [...jobs, scan(no, "e", p.code, "1")] }, admin);
    for (const r of [...both, later]) expect(r.results.filter((x) => x.error || x.duplicate)).toEqual([]);
    expect(later.orders[no].items[0].quantity.toString()).toBe("6");
    expect(await stockOf(p.id)).toBe("14");
    // Resent after the order got a new ID: still saved, not an error.
    const renamed = nextNo();
    await orders.updateOrder(
      { id: later.orders[no].id, orderNo: renamed, items: [{ productId: p.id, quantity: "6" }] },
      admin,
    );
    const moved = await saveScanBatch({ jobs: [jobs[1]] }, admin);
    expect(moved.results[0].error).toBeUndefined();
    await orders.deleteOrder({ id: later.orders[no].id }, admin);
    expect((await saveScanBatch({ jobs: [jobs[1]] }, admin)).results[0].error).toMatch(/deleted/);
    expect(await stockOf(p.id)).toBe("20");
  });

  it("never oversells when many people save at the same time", async () => {
    const [a, b] = [await product(10), await product(1000)];
    const shared = nextNo();
    await saveScanBatch({ jobs: [scan(shared, "s", b.code)] }, admin);
    const all = await Promise.all(
      Array.from({ length: 12 }, (_, n) => {
        const no = nextNo();
        return saveScanBatch(
          {
            jobs: [
              check(no, `e${n}`),
              ...(n % 2 ? [scan(no, `e${n}`, a.code), scan(no, `e${n}`, b.code)] : [scan(no, `e${n}`, b.code), scan(no, `e${n}`, a.code)]),
              scan(shared, "s", b.code),
            ],
          },
          admin,
        );
      }),
    );
    const refused = all.flatMap((r) => r.results).filter((r) => r.error);
    expect(refused.map((r) => r.error!.split(":")[0])).toEqual(["Not enough stock", "Not enough stock"]);
    expect(await stockOf(a.id)).toBe("0");
    expect(await stockOf(b.id)).toBe(String(1000 - 1 - 12 - 12));
  });

  it("sells from branch stock and keeps branches apart", async () => {
    const p = await product(10);
    const branches = await Promise.all(
      [0, 1].map(() =>
        db.user.create({ data: { email: `${tag()}@test.invalid`, passwordHash: "x", role: "BRANCH_MANAGER" } }),
      ),
    );
    const [mine, other] = branches.map((u) => ({ id: u.id, role: u.role, email: u.email }));
    await executeQuantity(
      { requestKey: randomUUID(), type: "ASSIGN", ownerId: mine.id, notes: "Batch", items: [{ productId: p.id, quantity: "4" }] },
      admin,
    );
    const no = nextNo();
    // The branch always sells from itself, whatever location the browser sends.
    const r = await saveScanBatch({ jobs: [scan(no, "e", p.code, "3"), scan(no, "e", p.code, "2")] }, mine);
    expect(r.orders[no].ownerId).toBe(mine.id);
    expect(r.results[1].error).toMatch(/^Not enough stock at this branch/);
    const left = await db.locationBalance.findUniqueOrThrow({
      where: { ownerId_productId: { ownerId: mine.id, productId: p.id } },
    });
    expect(left.quantity.toString()).toBe("1");
    expect(await stockOf(p.id)).toBe("6");
    const foreign = await saveScanBatch({ jobs: [check(no, "x"), scan(no, "x", p.code)] }, other);
    expect(foreign.results.map((x) => x.error)).toEqual(Array(2).fill("This order belongs to another location"));
    expect(foreign.orders).toEqual({});
    await expect(
      saveScanBatch({ jobs: [scan(no, "x", p.code)] }, { ...mine, role: "MANUFACTURER" }),
    ).rejects.toThrow("not available for your role");
  });

  it("imports many orders from Excel in groups", async () => {
    const [p, few] = [await product(100), await product(2)];
    const nos = Array.from({ length: 30 }, nextNo);
    let row = 0;
    const lines = nos.flatMap((no) => [
      { row: ++row, text: no, qty: "1" },
      { row: ++row, text: p.code, qty: "2" },
      { row: ++row, text: few.code, qty: "1" },
    ]);
    const r = await commitImport(lines, admin, "CENTRAL");
    expect(r.summary).toMatchObject({ orders: 30, products: 32, pieces: "62", skipped: 28 });
    expect(await stockOf(p.id)).toBe("40");
    expect(await stockOf(few.id)).toBe("0");
    expect(await db.salesOrder.count({ where: { orderNo: { in: nos } } })).toBe(30);
    // The same file again adds nothing.
    expect((await commitImport(lines, admin, "CENTRAL")).summary.orders).toBe(0);
    expect(await stockOf(p.id)).toBe("40");
  });
});
