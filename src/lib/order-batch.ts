import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db } from "./db";
import { D } from "./math";
import { InventoryError } from "./errors";
import { CENTRAL, lockProducts, padded, type Actor } from "./quantity";
import { StaleRead, canSell, retrying, scanSchema } from "./orders";
import { OPEN_STATUSES, STATUS_LABELS, orderPrefix, type OrderStatus } from "./order-id";

/**
 * Saving many order lines at once. The database is a network trip away, so the
 * time to save depends on the number of queries, not on the number of rows:
 * everything here uses one query per table however many lines there are.
 */

type Tx = Prisma.TransactionClient;
const ISOLATION = {
  // Rows are locked explicitly below; stricter levels only add gap locks that
  // make two people entering new orders at the same time deadlock.
  isolationLevel: "ReadCommitted",
  timeout: 30000,
  maxWait: 10000,
} as const;

export const batchTransaction = <T>(fn: (tx: Tx) => Promise<T>) => db.$transaction(fn, ISOLATION);

type LockedOrder = { id: string; orderNo: string; ownerId: string; status: string };

/** Locks the saved orders among these IDs. Always taken before product locks. */
export async function lockOrders(tx: Tx, orderNos: string[]) {
  if (!orderNos.length) return new Map<string, LockedOrder>();
  const rows = await tx.$queryRaw<LockedOrder[]>`
    SELECT id, orderNo, ownerId, status FROM SalesOrder
    WHERE orderNo IN (${Prisma.join(padded([...new Set(orderNos)].sort()))}) ORDER BY orderNo FOR UPDATE`;
  return new Map(rows.map((o) => [o.orderNo, o]));
}

const at = (ownerId: string, productId: string) => `${ownerId}\n${productId}`;

/** Locks products and returns them with a running count of the stock left at each location. */
export async function lockStock(tx: Tx, productIds: string[], ownerIds: string[]) {
  const products = await lockProducts(tx, productIds);
  const left = new Map<string, Prisma.Decimal>();
  for (const p of products.values()) left.set(at(CENTRAL, p.id), new Prisma.Decimal(p.stock));
  const branches = [...new Set(ownerIds)].filter((id) => id !== CENTRAL).sort();
  if (branches.length && products.size)
    for (const b of await tx.$queryRaw<{ ownerId: string; productId: string; quantity: Prisma.Decimal }[]>`
      SELECT ownerId, productId, quantity FROM LocationBalance
      WHERE ownerId IN (${Prisma.join(padded(branches))}) AND productId IN (${Prisma.join(padded([...products.keys()]))})
      ORDER BY ownerId, productId FOR UPDATE`)
      left.set(at(b.ownerId, b.productId), new Prisma.Decimal(b.quantity));
  return {
    products,
    available: (ownerId: string, productId: string) => left.get(at(ownerId, productId)) ?? new Prisma.Decimal(0),
    /** Takes stock if there is enough. */
    take(ownerId: string, productId: string, quantity: string) {
      const rest = (left.get(at(ownerId, productId)) ?? new Prisma.Decimal(0)).minus(quantity);
      if (rest.lt(0)) return false;
      left.set(at(ownerId, productId), rest);
      return true;
    },
  };
}

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 23).replace("T", " ");

/**
 * Inserts any number of rows with one unchanging statement (see `padded`): the
 * rows travel as a single JSON value. Table and column names come from this file only.
 */
function insertRows(tx: Tx, table: string, rows: Record<string, string>[], onDuplicate = "") {
  const names = Object.keys(rows[0]);
  const columns = names.map((c) => `\`${c}\``).join(", ");
  const paths = names.map((c) => `\`${c}\` TEXT PATH '$.${c}'`).join(", ");
  return tx.$executeRaw`
    INSERT INTO ${Prisma.raw(`${table} (${columns})`)}
    SELECT ${Prisma.raw(names.map((c) => `j.\`${c}\``).join(", "))}
    FROM JSON_TABLE(${JSON.stringify(rows)}, '$[*]' COLUMNS (${Prisma.raw(paths)})) AS j
    ${Prisma.raw(onDuplicate)}`;
}

export type NewOrder = { id: string; orderNo: string; ownerId: string; teamMemberId: string };
export type SoldLine = {
  order: { id: string; orderNo: string; ownerId: string };
  product: { id: string; averageCost: Prisma.Decimal };
  quantity: string;
};

/** Writes new orders and sold lines. Rows must be locked, and stock taken, with lockStock first. */
export async function writeSales(
  tx: Tx,
  user: Actor,
  { created, lines, source }: { created: NewOrder[]; lines: SoldLine[]; source?: "excel" },
) {
  if (!lines.length) return;
  const now = Date.now();
  const updatedAt = new Date(now);
  if (created.length) {
    await insertRows(
      tx,
      "SalesOrder",
      created.map((o, n) => ({
        id: o.id,
        orderNo: o.orderNo,
        ownerId: o.ownerId,
        teamMemberId: o.teamMemberId,
        createdById: user.id,
        status: "PLACED",
        // Orders keep the sequence they were entered in when sorted by time.
        createdAt: stamp(now + n),
        updatedAt: stamp(now + n),
      })),
    );
    await insertRows(
      tx,
      "AuditLog",
      created.map((o) => ({
        id: randomUUID(),
        createdAt: stamp(now),
        action: "ORDER_CREATE",
        reference: o.id,
        actorId: user.id,
        detail: JSON.stringify({ orderNo: o.orderNo, ownerId: o.ownerId, ...(source ? { source } : {}) }),
      })),
    );
  }

  const central = lines.filter((l) => l.order.ownerId === CENTRAL);
  if (central.length) {
    await insertRows(
      tx,
      "StockMovement",
      central.map((l) => ({
        id: randomUUID(),
        createdAt: stamp(now),
        productId: l.product.id,
        type: "ORDER",
        bucket: "SELLABLE",
        quantity: D(l.quantity).neg().toString(),
        unitCost: l.product.averageCost.toString(),
        reference: l.order.id,
        reason: `Order ${l.order.orderNo} by ${user.email || user.id}${source ? " (Excel import)" : ""}`,
      })),
    );
    const sold = sum(central, (l) => l.product.id);
    const changed = await tx.$executeRaw`
      UPDATE Product SET stock = stock - CASE id ${amounts(sold)} END, updatedAt = ${updatedAt}
      WHERE id IN (${Prisma.join(padded([...sold.keys()]))})`;
    if (changed !== sold.size) throw new InventoryError("Stock changed while saving. Please retry.");
  }
  const branches = new Set(lines.map((l) => l.order.ownerId).filter((id) => id !== CENTRAL));
  for (const ownerId of branches) {
    const sold = sum(lines.filter((l) => l.order.ownerId === ownerId), (l) => l.product.id);
    const changed = await tx.$executeRaw`
      UPDATE LocationBalance SET quantity = quantity - CASE productId ${amounts(sold)} END
      WHERE ownerId = ${ownerId} AND productId IN (${Prisma.join(padded([...sold.keys()]))})`;
    if (changed !== sold.size) throw new InventoryError("Stock changed while saving. Please retry.");
  }

  const items = sum(lines, (l) => at(l.order.id, l.product.id));
  await insertRows(
    tx,
    "SalesOrderItem",
    [...items].map(([key, quantity], n) => {
      const [orderId, productId] = key.split("\n");
      return {
        id: randomUUID(),
        orderId,
        productId,
        quantity: quantity.toString(),
        // A millisecond apart, so lines are listed in the order they were scanned.
        createdAt: stamp(now + n),
        updatedAt: stamp(now),
      };
    }),
    "ON DUPLICATE KEY UPDATE quantity = SalesOrderItem.quantity + VALUES(quantity), updatedAt = VALUES(updatedAt)",
  );

  const fresh = new Set(created.map((o) => o.id));
  const touched = [...new Set(lines.map((l) => l.order.id))].filter((id) => !fresh.has(id));
  if (touched.length)
    await tx.$executeRaw`UPDATE SalesOrder SET updatedAt = ${updatedAt} WHERE id IN (${Prisma.join(padded(touched))})`;
}

function sum(lines: SoldLine[], key: (l: SoldLine) => string) {
  const totals = new Map<string, Prisma.Decimal>();
  for (const l of lines) totals.set(key(l), (totals.get(key(l)) ?? new Prisma.Decimal(0)).plus(l.quantity));
  return totals;
}
const amounts = (totals: Map<string, Prisma.Decimal>) =>
  Prisma.join(
    // A repeated WHEN never matches, so padding cannot count anything twice.
    padded([...totals]).map(([id, q]) => Prisma.sql`WHEN ${id} THEN CAST(${q.toString()} AS DECIMAL(18,3))`),
    " ",
  );

// ---------------------------------------------------------------------------
// Scans sent by the sale entry queue

export const MAX_BATCH = 50;
const batchSchema = z.object({
  jobs: z
    .array(z.object({ id: z.string().uuid(), kind: z.enum(["check", "scan"]) }).passthrough())
    .min(1)
    .max(MAX_BATCH)
    .refine((jobs) => new Set(jobs.map((j) => j.id)).size === jobs.length, "Each scan can be sent only once"),
});
const base = scanSchema.pick({ orderNo: true, ownerId: true }).extend({
  id: z.string().uuid(),
  // The sale entry the job belongs to: a refused order ID also refuses its scans.
  entry: z.string().max(64),
});
const jobSchema = z.discriminatedUnion("kind", [
  base.extend({ kind: z.literal("check") }),
  base.extend({ kind: z.literal("scan"), code: scanSchema.shape.code, quantity: scanSchema.shape.quantity }),
]);
type ScanProduct = { id: string; name: string };
export type JobResult = {
  id: string;
  /** Why the job was refused; sending it again will not help until something changes. */
  error?: string;
  /** The order ID was already saved before this entry. */
  duplicate?: boolean;
  product?: ScanProduct;
};

const same = new Intl.Collator("en", { sensitivity: "base" });

/**
 * Saves queued scans in the order given, all in one transaction. Every job is
 * checked on its own, so a refused scan never holds back the others. Job IDs
 * make it safe to send the same batch again after a lost answer.
 */
export async function saveScanBatch(raw: unknown, user: Actor) {
  canSell(user);
  const { jobs: sent } = batchSchema.parse(raw);
  const invalid = new Map<string, JobResult>();
  const jobs = sent.flatMap((j) => {
    const parsed = jobSchema.safeParse(j);
    if (parsed.success) return [parsed.data];
    invalid.set(j.id, { id: j.id, error: parsed.error.issues.map((i) => i.message).join("; ") });
    return [];
  });
  const scans = jobs.filter((j) => j.kind === "scan");
  const orderNos = [...new Set(jobs.map((j) => j.orderNo))];
  const codes = [...new Set(scans.map((j) => j.code))];
  const ownerOf = (j: { ownerId: string }) => (user.role === "ADMIN" ? j.ownerId : user.id);
  const owners = [...new Set(scans.map(ownerOf))].filter((id) => id !== CENTRAL);

  const { results, team, moved } = await retrying(async () => {
    const [done, found, team, branches, saved] = await Promise.all([
      db.operation.findMany({ where: { key: { in: padded(jobs.map((j) => j.id)) } } }),
      codes.length
        ? db.product.findMany({
            where: { OR: [{ barcode: { in: padded(codes) } }, { sku: { in: padded(codes) } }, { name: { in: padded(codes) } }] },
            select: { id: true, name: true, barcode: true, sku: true },
          })
        : [],
      db.teamMember.findMany({ where: { code: { in: padded([...new Set(orderNos.map((no) => orderPrefix(no)!))]) } } }),
      owners.length
        ? db.user.findMany({
            where: { id: { in: owners }, active: true, role: "BRANCH_MANAGER" },
            select: { id: true },
          })
        : [],
      db.salesOrder.findMany({
        where: { orderNo: { in: padded(orderNos) } },
        select: { id: true, orderNo: true, ownerId: true, status: true },
      }),
    ]);
    const finished = new Map(done.map((o) => [o.key, o]));
    const members = new Map(team.map((m) => [m.code, m]));
    const branchIds = new Set(branches.map((b) => b.id));
    const product = (code: string) => {
      const exact = found.find((p) => p.barcode === code) ?? found.find((p) => p.sku === code);
      if (exact) return exact;
      const loose = found.filter((p) => [p.barcode, p.sku, p.name].some((v) => v && same.compare(v, code) === 0));
      return loose.length === 1 ? loose[0] : undefined;
    };
    const wanted = new Map(codes.map((code) => [code, product(code)]));

    // Saved by an earlier attempt, but no longer under that order ID.
    const moved = new Map<string, string>();
    /** A refusal is wrong if the same scan was saved by another attempt in the meantime. */
    const confirm = async (tx: Tx, results: Map<string, JobResult>) => {
      const refused = [...results.values()].filter((r) => (r.error || r.duplicate) && !finished.has(r.id));
      if (refused.length && (await tx.operation.count({ where: { key: { in: jobs.map((j) => j.id).filter((id) => !finished.has(id)) } } })))
        throw new StaleRead();
    };

    const decide = (orders: Map<string, LockedOrder>, stock?: Awaited<ReturnType<typeof lockStock>>) => {
      const results = new Map<string, JobResult>();
      const blocked = new Map<string, string>();
      const created: (NewOrder & { entry: string })[] = [];
      const lines: SoldLine[] = [];
      const record: { key: string; action: string; result: string }[] = [];
      const checked = new Map<string, string>();
      const teamError = (orderNo: string) => {
        const code = orderPrefix(orderNo)!;
        const member = members.get(code);
        if (!member) return `No team member has code ${code}. Add them under Team first.`;
        return member.active ? "" : `Team member ${code} is disabled`;
      };
      const denied = (o: LockedOrder) =>
        user.role === "ADMIN" || o.ownerId === user.id ? "" : "This order belongs to another location";
      for (const job of jobs) {
        const prior = finished.get(job.id);
        if (prior) {
          if (prior.action !== (job.kind === "scan" ? "ORDER_SCAN" : "ORDER_CHECK"))
            results.set(job.id, { id: job.id, error: "Request key already used" });
          else if (job.kind === "check") results.set(job.id, { id: job.id });
          else {
            const { orderId, product } = JSON.parse(prior.result) as { orderId: string; product: ScanProduct };
            if (orders.get(job.orderNo)?.id !== orderId) moved.set(job.id, orderId);
            results.set(job.id, { id: job.id, product });
          }
          continue;
        }
        const order = orders.get(job.orderNo);
        if (job.kind === "check") {
          const error = order ? denied(order) : teamError(job.orderNo);
          if (error) blocked.set(job.entry, error);
          else if (order)
            blocked.set(
              job.entry,
              `Duplicate order ID ${job.orderNo} — it was already saved, so this scan was not added`,
            );
          else checked.set(job.entry, job.id);
          results.set(job.id, { id: job.id, ...(error ? { error } : order ? { duplicate: true } : {}) });
          continue;
        }
        const refuse = (error: string) => results.set(job.id, { id: job.id, error });
        const item = wanted.get(job.code);
        const ownerId = order?.ownerId ?? ownerOf(job);
        const error =
          blocked.get(job.entry) ||
          (order && denied(order)) ||
          (order && !OPEN_STATUSES.includes(order.status)
            ? `Order ${order.orderNo} is ${STATUS_LABELS[order.status as OrderStatus] ?? order.status}. Change its status back to Placed to add products.`
            : "") ||
          (!item && `No product found for "${job.code}"`) ||
          (!order && teamError(job.orderNo)) ||
          (!order && ownerId !== CENTRAL && !branchIds.has(ownerId) && "Choose central warehouse or an active branch");
        if (error) {
          refuse(error);
          continue;
        }
        // Without locks this pass only finds out whether there is anything to save.
        const row = stock?.products.get(item!.id);
        if (stock) {
          if (!row) {
            refuse(`No product found for "${job.code}"`);
            continue;
          }
          if (!row.active) {
            refuse(`Product is archived: ${row.name}`);
            continue;
          }
          if (!stock.take(ownerId, row.id, job.quantity)) {
            refuse(`Not enough stock${ownerId === CENTRAL ? "" : " at this branch"}: ${row.name}`);
            continue;
          }
        }
        let target = order;
        if (!target) {
          const id = randomUUID();
          const teamMemberId = members.get(orderPrefix(job.orderNo)!)!.id;
          created.push({ id, orderNo: job.orderNo, ownerId, teamMemberId, entry: job.entry });
          target = { id, orderNo: job.orderNo, ownerId, status: "PLACED" };
          orders.set(job.orderNo, target);
        }
        lines.push({
          order: target,
          product: { id: item!.id, averageCost: row?.averageCost ?? new Prisma.Decimal(0) },
          quantity: job.quantity,
        });
        const saved = { id: item!.id, name: row?.name ?? item!.name };
        record.push({ key: job.id, action: "ORDER_SCAN", result: JSON.stringify({ orderId: target.id, product: saved }) });
        results.set(job.id, { id: job.id, product: saved });
      }
      // If this batch is sent again, its own new orders must not look like duplicates.
      for (const o of created) {
        const key = checked.get(o.entry);
        if (key) record.push({ key, action: "ORDER_CHECK", result: JSON.stringify({ orderId: o.id }) });
      }
      return { results, created, lines, record };
    };

    const first = decide(new Map(saved.map((o) => [o.orderNo, o])));
    if (!first.lines.length) {
      await confirm(db, first.results);
      return { results: first.results, team, moved };
    }
    const productIds = [...wanted.values()].flatMap((p) => (p ? [p.id] : []));
    return batchTransaction(async (tx) => {
      const orders = await lockOrders(tx, orderNos);
      const locations = [...first.lines.map((l) => l.order.ownerId), ...[...orders.values()].map((o) => o.ownerId)];
      const stock = await lockStock(tx, productIds, locations);
      const { results, created, lines, record } = decide(orders, stock);
      await confirm(tx, results);
      await writeSales(tx, user, {
        created: created.map(({ id, orderNo, ownerId, teamMemberId }) => ({ id, orderNo, ownerId, teamMemberId })),
        lines,
      });
      // The unique key makes the whole batch roll back if the same scan is being saved twice at once.
      if (record.length)
        await insertRows(tx, "Operation", record.map((r) => ({ ...r, createdAt: stamp(Date.now()) })));
      return { results, team, moved };
    });
  });

  if (moved.size) {
    const kept = new Set(
      (await db.salesOrder.findMany({ where: { id: { in: [...moved.values()] } }, select: { id: true } })).map((o) => o.id),
    );
    for (const [id, orderId] of moved)
      if (!kept.has(orderId)) results.set(id, { id, error: "This order was deleted after the scan was saved" });
  }

  // Orders as they are now, for the screen.
  const shown = [
    ...new Set(jobs.filter((j) => !results.get(j.id)?.error).map((j) => j.orderNo)),
  ];
  const [orders, items] = shown.length
    ? await Promise.all([
        db.salesOrder.findMany({ where: { orderNo: { in: padded(shown) } } }),
        db.salesOrderItem.findMany({ where: { order: { orderNo: { in: padded(shown) } } }, orderBy: { createdAt: "asc" } }),
      ])
    : [[], []];
  return {
    results: sent.map((j) => invalid.get(j.id) ?? results.get(j.id)!),
    orders: Object.fromEntries(
      orders.map((o) => {
        const member = team.find((m) => m.id === o.teamMemberId);
        return [
          o.orderNo,
          {
            ...o,
            teamMember: { id: o.teamMemberId, name: member?.name ?? "", code: member?.code ?? orderPrefix(o.orderNo)! },
            items: items.filter((i) => i.orderId === o.id),
          },
        ];
      }),
    ),
  };
}
