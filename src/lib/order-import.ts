import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "./db";
import { D } from "./math";
import { InventoryError } from "./errors";
import { CENTRAL, type Actor } from "./quantity";
import { normalizeOrderNo, orderPrefix } from "./order-id";
import { retrying } from "./orders";
import {
  batchTransaction,
  lockOrders,
  lockStock,
  writeSales,
  type NewOrder,
  type SoldLine,
} from "./order-batch";

/**
 * Sales import from Excel. The sheet is one list read top to bottom:
 * an order ID row (e.g. TRL1023) followed by the product barcodes / names sold
 * in that order, then the next order ID, and so on. Column B may hold a quantity.
 *
 * Rows that cannot be saved (unknown salesperson code, unknown product, no stock,
 * order already saved) are not added to sales; they come back with a remark.
 */

type Tx = Prisma.TransactionClient;
export const MAX_IMPORT_LINES = 3000;

export type ImportLine = { row: number; text: string; qty: string };
export type ImportResult = "READY" | "SAVED" | "SKIPPED";
export type ImportRow = ImportLine & {
  kind: "order" | "product" | "unknown";
  orderNo: string;
  product: string;
  result: ImportResult;
  remark: string;
};

const lineSchema = z.object({
  row: z.number().int().min(1).max(100000),
  text: z.string().trim().min(1).max(191),
  qty: z
    .string()
    .trim()
    .regex(/^\d{1,9}(\.\d{1,3})?$/, "Quantity must be a number")
    .refine((v) => Number(v) > 0, "Quantity must be more than 0"),
});
export const importSchema = z.object({
  mode: z.enum(["preview", "commit"]),
  ownerId: z.string().min(1).max(191).default(CENTRAL),
  lines: z.array(lineSchema).min(1).max(MAX_IMPORT_LINES),
});

const cellText = (v: unknown) =>
  v == null ? "" : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).trim();

/** Turns the first sheet's cells into lines: column A is the text, column B an optional quantity. */
export function sheetToLines(table: unknown[][]): ImportLine[] {
  const lines: ImportLine[] = [];
  table.forEach((cells, i) => {
    const text = cellText(cells?.[0]).replace(/\s+/g, " ");
    if (!text) return;
    const rawQty = cellText(cells?.[1]);
    const qty = /^\d{1,9}(\.\d{1,3})?$/.test(rawQty) && Number(rawQty) > 0 ? rawQty : "1";
    lines.push({ row: i + 1, text: text.slice(0, 191), qty });
  });
  // A heading such as "Product Name" or "Barcode" on the first line is not data.
  if (
    lines.length &&
    lines[0].row === 1 &&
    /^(product|products|product name|item|items|barcode|barcodes|name|order|order id|sku|code)$/i.test(
      lines[0].text,
    )
  )
    lines.shift();
  if (!lines.length) throw new InventoryError("The sheet is empty. Put order IDs and products in column A.");
  if (lines.length > MAX_IMPORT_LINES)
    throw new InventoryError(`Maximum ${MAX_IMPORT_LINES} rows per import. Split the file.`);
  return lines;
}

const key = (v: string) => v.trim().replace(/\s+/g, " ").toLowerCase();
const tight = (v: string) => v.replace(/\s+/g, "").toLowerCase();

type Catalog = {
  find: (text: string) => { id: string; name: string; active: boolean } | undefined;
};

async function loadCatalog(tx: Tx | typeof db): Promise<Catalog> {
  const products = await tx.product.findMany({
    select: { id: true, name: true, sku: true, barcode: true, active: true },
  });
  const byCode = new Map<string, (typeof products)[number]>();
  const byName = new Map<string, (typeof products)[number] | null>();
  const byTight = new Map<string, (typeof products)[number] | null>();
  const add = (map: Map<string, (typeof products)[number] | null>, k: string, p: (typeof products)[number]) => {
    const seen = map.get(k);
    // Two products with the same name are ambiguous; keep null so neither is guessed.
    map.set(k, seen === undefined || seen?.id === p.id ? p : null);
  };
  for (const p of products) {
    if (p.barcode) byCode.set(key(p.barcode), p);
    if (p.sku && !byCode.has(key(p.sku))) byCode.set(key(p.sku), p);
    add(byName, key(p.name), p);
    add(byTight, tight(p.name), p);
  }
  return {
    find: (text) =>
      byCode.get(key(text)) ?? byName.get(key(text)) ?? byTight.get(tight(text)) ?? undefined,
  };
}

/** Rows grouped under the order ID above them. */
type Block = { orderNo: string; header?: ImportRow; items: ImportRow[] };

function classify(lines: ImportLine[], catalog: Catalog) {
  const rows: ImportRow[] = [];
  const blocks: Block[] = [];
  const productIds = new Map<ImportRow, string>();
  let block: Block | null = null;
  for (const line of lines) {
    const product = catalog.find(line.text);
    const row: ImportRow = {
      ...line,
      kind: "unknown",
      orderNo: "",
      product: "",
      result: "READY",
      remark: "",
    };
    rows.push(row);
    if (product) {
      row.kind = "product";
      row.product = product.name;
      productIds.set(row, product.id);
      if (!product.active) {
        row.result = "SKIPPED";
        row.remark = "Product is archived — not added";
      }
    } else if (!/\s/.test(line.text) && orderPrefix(line.text)) {
      // Not a product and shaped like an order ID: starts a new order.
      row.kind = "order";
      row.orderNo = normalizeOrderNo(line.text);
      block = { orderNo: row.orderNo, header: row, items: [] };
      blocks.push(block);
      continue;
    } else {
      row.result = "SKIPPED";
      row.remark = "Product not found (no barcode, SKU or name matches) — not added";
    }
    if (block) {
      row.orderNo = block.orderNo;
      block.items.push(row);
    } else if (row.result === "READY") {
      row.result = "SKIPPED";
      row.remark = "No order ID above this product — not added";
    }
  }
  return { rows, blocks, productIds };
}

/** Marks every row of a block that cannot become an order. */
function skipBlock(block: Block, remark: string) {
  for (const r of [block.header!, ...block.items])
    if (r.result === "READY") {
      r.result = "SKIPPED";
      r.remark = remark;
    }
}

async function checkOwner(user: Actor, ownerId: string) {
  if (user.role !== "ADMIN" && user.role !== "BRANCH_MANAGER")
    throw new InventoryError("Sales are not available for your role");
  const owner = user.role === "ADMIN" ? ownerId : user.id;
  if (owner !== CENTRAL) {
    const branch = await db.user.findUnique({ where: { id: owner } });
    if (!branch?.active || branch.role !== "BRANCH_MANAGER")
      throw new InventoryError("Choose central warehouse or an active branch");
  }
  return owner;
}

async function stockOf(ownerId: string, ids: string[]) {
  const stock = new Map<string, Prisma.Decimal>();
  if (!ids.length) return stock;
  if (ownerId === CENTRAL) {
    for (const p of await db.product.findMany({ where: { id: { in: ids } }, select: { id: true, stock: true } }))
      stock.set(p.id, p.stock);
  } else {
    for (const b of await db.locationBalance.findMany({
      where: { ownerId, productId: { in: ids } },
      select: { productId: true, quantity: true },
    }))
      stock.set(b.productId, b.quantity);
  }
  return stock;
}

/**
 * Checks every row without saving. Each order is checked against what the
 * orders above it in the same file will already have taken from stock.
 */
async function plan(lines: ImportLine[], owner: string) {
  const catalog = await loadCatalog(db);
  const { rows, blocks, productIds } = classify(lines, catalog);
  const codes = [...new Set(blocks.map((b) => orderPrefix(b.orderNo)!))];
  const team = new Map(
    (await db.teamMember.findMany({ where: { code: { in: codes } } })).map((m) => [m.code, m]),
  );
  const existing = new Set(
    (
      await db.salesOrder.findMany({
        where: { orderNo: { in: blocks.map((b) => b.orderNo) } },
        select: { orderNo: true },
      })
    ).map((o) => o.orderNo),
  );
  const stock = await stockOf(owner, [...new Set(productIds.values())]);
  const used = new Map<string, Prisma.Decimal>();
  const seen = new Set<string>();
  for (const block of blocks) {
    const code = orderPrefix(block.orderNo)!;
    const member = team.get(code);
    if (!member)
      skipBlock(
        block,
        block.items.length
          ? `Salesperson code ${code} not found — not added to sales`
          : `"${block.header!.text}" is not a product, and no salesperson has code ${code} — not added`,
      );
    else if (!member.active) skipBlock(block, `Salesperson ${code} is disabled — not added to sales`);
    else if (existing.has(block.orderNo))
      skipBlock(block, `Duplicate: order ${block.orderNo} is already saved — skipped`);
    else if (seen.has(block.orderNo))
      skipBlock(block, `Order ${block.orderNo} appears again in this file — skipped`);
    seen.add(block.orderNo);
    if (block.header!.result !== "READY") continue;
    for (const item of block.items) {
      if (item.result !== "READY") continue;
      const id = productIds.get(item)!;
      const after = (used.get(id) ?? D(0)).plus(item.qty);
      const have = stock.get(id) ?? D(0);
      if (after.gt(have)) {
        item.result = "SKIPPED";
        item.remark = `Not enough stock (available ${have.minus(used.get(id) ?? 0).toString()}) — not added`;
      } else used.set(id, after);
    }
    if (!block.items.some((i) => i.result === "READY"))
      skipBlock(block, block.items.length ? "No product in this order could be added" : "No products under this order ID");
    else block.header!.remark = `New order for ${member!.name}`;
  }
  return { rows, blocks, productIds };
}

function summary(rows: ImportRow[], done: boolean) {
  const ok: ImportResult = done ? "SAVED" : "READY";
  return {
    orders: rows.filter((r) => r.kind === "order" && r.result === ok).length,
    products: rows.filter((r) => r.kind !== "order" && r.result === ok).length,
    pieces: rows
      .filter((r) => r.kind !== "order" && r.result === ok)
      .reduce((n, r) => n.plus(r.qty), D(0))
      .toString(),
    skipped: rows.filter((r) => r.result === "SKIPPED").length,
  };
}

export async function previewImport(lines: ImportLine[], user: Actor, ownerId: string) {
  const owner = await checkOwner(user, ownerId);
  const { rows } = await plan(lines, owner);
  return { rows, summary: summary(rows, false) };
}

/** Orders and product rows saved by one transaction: large enough to be quick, small enough to hold locks briefly. */
const CHUNK_ORDERS = 25;
const CHUNK_ITEMS = 500;

/** Saves ready orders in groups. If a group fails, its orders are saved one by one, so a bad order never blocks the rest. */
export async function commitImport(lines: ImportLine[], user: Actor, ownerId: string) {
  const owner = await checkOwner(user, ownerId);
  const { rows, blocks, productIds } = await plan(lines, owner);
  const groups: Block[][] = [];
  let size = 0;
  for (const block of blocks) {
    if (block.header!.result !== "READY") continue;
    const last = groups[groups.length - 1];
    if (!last || last.length >= CHUNK_ORDERS || size + block.items.length > CHUNK_ITEMS) {
      groups.push([block]);
      size = block.items.length;
    } else {
      last.push(block);
      size += block.items.length;
    }
  }
  const singles: Block[] = [];
  for (const group of groups) {
    const marks = group.flatMap((b) => [b.header!, ...b.items]).map((r) => ({ r, result: r.result, remark: r.remark }));
    try {
      await saveOrders(group, productIds, owner, user);
    } catch (e) {
      console.error("Order import group failed, saving one by one", e instanceof Error ? e.message : e);
      for (const m of marks) Object.assign(m.r, { result: m.result, remark: m.remark });
      singles.push(...group);
    }
  }
  for (const block of singles) {
    try {
      await saveOrders([block], productIds, owner, user);
    } catch (e) {
      const message =
        e instanceof InventoryError
          ? e.message
          : e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
            ? `Duplicate: order ${block.orderNo} is already saved`
            : "Could not save this order";
      if (!(e instanceof InventoryError)) console.error("Order import failed", e instanceof Error ? e.message : e);
      skipBlock(block, `${message} — skipped`);
    }
  }
  for (const r of rows) if (r.result === "READY") r.result = "SAVED";
  const result = summary(rows, true);
  await db.auditLog.create({
    data: {
      action: "ORDER_IMPORT",
      reference: owner,
      actorId: user.id,
      detail: JSON.stringify({
        ...result,
        skippedRows: rows
          .filter((r) => r.result === "SKIPPED")
          .slice(0, 300)
          .map((r) => ({ row: r.row, text: r.text, remark: r.remark })),
      }),
    },
  });
  return { rows, summary: result };
}

/** Saves these orders together in one transaction. Rows without enough stock are marked, not saved. */
async function saveOrders(blocks: Block[], productIds: Map<ImportRow, string>, owner: string, user: Actor) {
  const wanted = blocks.map((block) => ({ block, items: block.items.filter((i) => i.result === "READY") }));
  await retrying(() => {
    // Rows are re-marked on each attempt, so reset what a failed attempt changed.
    for (const { block, items } of wanted)
      for (const r of [block.header!, ...items]) {
        r.result = "READY";
        if (r !== block.header) r.remark = "";
      }
    return batchTransaction(async (tx) => {
      const existing = await lockOrders(tx, blocks.map((b) => b.orderNo));
      const members = new Map(
        (
          await tx.teamMember.findMany({
            where: { active: true, code: { in: blocks.map((b) => orderPrefix(b.orderNo)!) } },
          })
        ).map((m) => [m.code, m]),
      );
      const stock = await lockStock(tx, wanted.flatMap((w) => w.items.map((i) => productIds.get(i)!)), [owner]);
      const created: NewOrder[] = [];
      const lines: SoldLine[] = [];
      for (const { block, items } of wanted) {
        const member = members.get(orderPrefix(block.orderNo)!);
        if (existing.has(block.orderNo) || !member) {
          skipBlock(
            block,
            member
              ? `Duplicate: order ${block.orderNo} is already saved — skipped`
              : `Salesperson code ${orderPrefix(block.orderNo)} not found — skipped`,
          );
          continue;
        }
        const order = { id: randomUUID(), orderNo: block.orderNo, ownerId: owner, teamMemberId: member.id };
        const totals = new Map<string, Prisma.Decimal>();
        for (const item of items) {
          const product = stock.products.get(productIds.get(item)!);
          if (!product?.active || !stock.take(owner, product.id, item.qty)) {
            item.result = "SKIPPED";
            item.remark = product?.active
              ? `Not enough stock (available ${stock.available(owner, product.id).toString()}) — not added`
              : "Product is archived — not added";
          } else totals.set(product.id, (totals.get(product.id) ?? D(0)).plus(item.qty));
        }
        if (!totals.size) {
          skipBlock(block, "No product in this order had enough stock — skipped");
          continue;
        }
        created.push(order);
        for (const [id, q] of totals)
          lines.push({ order, product: stock.products.get(id)!, quantity: q.toString() });
      }
      await writeSales(tx, user, { created, lines, source: "excel" });
    });
  });
}
