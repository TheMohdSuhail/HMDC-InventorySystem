import { db } from "./db";
import { CENTRAL, type Actor } from "./quantity";
import { InventoryError } from "./errors";
import { salesWorkspace } from "./orders";

export const catalogSelect = {
  id: true,
  name: true,
  sku: true,
  barcode: true,
  category: true,
  expiryDate: true,
  unit: true,
  active: true,
} as const;
export async function workspace(user: Actor) {
  if (!["ADMIN", "BRANCH_MANAGER", "MANUFACTURER", "USER"].includes(user.role))
    throw new InventoryError("Unknown role");
  const admin = user.role === "ADMIN";
  const manufacturer = user.role === "MANUFACTURER";
  // Independent reads run in parallel over the connection pool. A transaction would
  // force them through one connection, one network round trip after another. This is
  // display data only; every write re-checks stock inside its own transaction.
  const balancesQuery = manufacturer
    ? Promise.resolve([])
    : db.locationBalance.findMany({
        where: admin ? {} : { ownerId: user.id },
      });
  const productsQuery = (async () =>
    db.product.findMany({
      where:
        admin || manufacturer
          ? {}
          : { id: { in: (await balancesQuery).map((b) => b.productId) } },
      select: {
        ...catalogSelect,
        ...(admin
          ? {
              stock: true,
              damaged: true,
              expired: true,
              quarantined: true,
              minStock: true,
              notes: true,
            }
          : {}),
      },
      orderBy: { name: "asc" },
    }))();
  const [
    balances,
    products,
    history,
    users,
    settings,
    sales,
    suppliers,
    purchases,
    legacySales,
    legacyReturns,
  ] = await Promise.all([
    balancesQuery,
    productsQuery,
    // Manufacturers see only what the warehouse sent back to them.
    // Fingerprints and request keys are unnecessary in responses.
    db.quantityEvent.findMany({
      where: admin
        ? {}
        : manufacturer
          ? { ownerId: user.id, type: "MFG_RETURN" }
          : { ownerId: user.id },
      select: {
        id: true,
        type: true,
        condition: true,
        actorId: true,
        ownerId: true,
        sourceId: true,
        notes: true,
        createdAt: true,
        items: true,
      },
      orderBy: { createdAt: "desc" },
    }),
    admin
      ? db.user.findMany({
          select: { id: true, email: true, role: true, active: true },
          orderBy: { email: "asc" },
        })
      : [],
    db.settings.findUnique({
      where: { id: 1 },
      select: { name: true, minStock: true, dateFormat: true },
    }),
    salesWorkspace(db, user),
    admin ? db.supplier.findMany() : [],
    admin
      ? db.purchaseOrder.findMany({
          select: {
            id: true,
            number: true,
            supplierId: true,
            status: true,
            items: {
              select: {
                id: true,
                productId: true,
                quantity: true,
                received: true,
              },
            },
          },
        })
      : [],
    admin
      ? db.sale.findMany({
          select: {
            id: true,
            number: true,
            status: true,
            customer: true,
            createdAt: true,
            items: {
              select: {
                id: true,
                productId: true,
                quantity: true,
                returned: true,
              },
            },
          },
          orderBy: { createdAt: "desc" },
        })
      : [],
    admin
      ? db.salesReturn.findMany({
          select: {
            id: true,
            number: true,
            reason: true,
            createdAt: true,
            items: {
              select: { productId: true, quantity: true, condition: true },
            },
          },
        })
      : [],
  ]);
  const balanceOf = new Map<string, (typeof balances)[number]>();
  for (const b of balances)
    if (!balanceOf.has(b.productId)) balanceOf.set(b.productId, b);
  return {
    user: { id: user.id, email: user.email || "", role: user.role },
    ...sales,
    central: CENTRAL,
    products: products.map((p) => {
      const hasCentralStock = "stock" in p;
      const balance = balanceOf.get(p.id);
      return {
        ...p,
        damaged: hasCentralStock
          ? p.damaged
          : manufacturer
            ? undefined
            : (balance?.damaged ?? "0"),
        expired: hasCentralStock
          ? p.expired
          : manufacturer
            ? undefined
            : (balance?.expired ?? "0"),
        quarantined: hasCentralStock
          ? p.quarantined
          : manufacturer
            ? undefined
            : (balance?.quarantined ?? "0"),
        stock: hasCentralStock
          ? p.stock
          : manufacturer
            ? undefined
            : (balance?.quantity ?? "0"),
        minStock: hasCentralStock ? p.minStock : undefined,
        notes: hasCentralStock ? p.notes : undefined,
      };
    }),
    balances,
    events: history,
    users,
    settings: settings ?? {
      name: "Herbal Maza",
      minStock: "5",
      dateFormat: "dd/MM/yyyy",
    },
    suppliers,
    purchases,
    legacySales,
    legacyReturns,
  };
}
export type Workspace = Awaited<ReturnType<typeof workspace>>;
