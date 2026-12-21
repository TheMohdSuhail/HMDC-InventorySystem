import { NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { currentUser, checkOrigin } from "@/lib/auth";
import { InventoryError } from "@/lib/errors";
import {
  deleteOrder,
  findOrder,
  listOrders,
  scanToOrder,
  searchOrders,
  setOrderStatus,
  updateOrder,
} from "@/lib/orders";
import { saveScanBatch } from "@/lib/order-batch";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** The database could not be reached, or did not answer in time. */
const databaseDown = (e: unknown) =>
  e instanceof Prisma.PrismaClientInitializationError ||
  (e instanceof Prisma.PrismaClientKnownRequestError &&
    ["P1001", "P1002", "P1008", "P1017", "P2024"].includes(e.code));

function failure(e: unknown) {
  const error =
    e instanceof InventoryError
      ? e.message
      : e instanceof z.ZodError
        ? e.issues.map((i) => i.message).join("; ")
        : e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
          ? "This order ID is already used"
          : databaseDown(e)
            ? "The database is not reachable right now"
            : "Unable to save. Refresh and retry.";
  const known = e instanceof InventoryError || e instanceof z.ZodError;
  if (!known)
    console.error("Order operation failed", e instanceof Error ? `${e.name}: ${e.message}` : "error");
  // 400 = the request itself is wrong (don't retry); 503 = server/database trouble (safe to retry).
  const duplicate = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
  return NextResponse.json({ error }, { status: known ? 400 : duplicate ? 409 : 503 });
}

/** GET /api/orders?no=TRL1023 — load an existing order (or null if new). */
export async function GET(request: Request) {
  try {
    const user = await currentUser();
    if (!user)
      return NextResponse.json({ error: "Please log in" }, { status: 401 });
    const params = new URL(request.url).searchParams;
    if (params.has("list"))
      return NextResponse.json(
        await listOrders(Object.fromEntries(params), user),
        { headers: { "Cache-Control": "no-store" } },
      );
    if (params.has("search"))
      return NextResponse.json(
        {
          orders: await searchOrders(
            {
              q: params.get("q") || "",
              status: params.get("status") || "",
              member: params.get("member") || "",
            },
            user,
          ),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    const no = params.get("no") || "";
    return NextResponse.json(
      { order: await findOrder(user, no) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    return failure(e);
  }
}

/** POST { action: "scans" | "scan" | "update" | "status" | "delete", ... } */
export async function POST(request: Request) {
  try {
    const user = await currentUser();
    if (!user)
      return NextResponse.json({ error: "Please log in" }, { status: 401 });
    checkOrigin(request);
    const body = await request.json();
    if (body?.action === "scans")
      return NextResponse.json(await saveScanBatch(body, user));
    if (body?.action === "scan")
      return NextResponse.json(await scanToOrder(body, user));
    if (body?.action === "update")
      return NextResponse.json(await updateOrder(body, user));
    if (body?.action === "status")
      return NextResponse.json(await setOrderStatus(body, user));
    if (body?.action === "delete")
      return NextResponse.json(await deleteOrder(body, user));
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (e) {
    return failure(e);
  }
}
