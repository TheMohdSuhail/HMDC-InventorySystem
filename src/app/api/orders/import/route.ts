import { NextResponse } from "next/server";
import { z } from "zod";
import { readSheet } from "read-excel-file/node";
import { unzipSync, strFromU8 } from "fflate";
import { currentUser, checkOrigin } from "@/lib/auth";
import { InventoryError } from "@/lib/errors";
import {
  commitImport,
  importSchema,
  previewImport,
  sheetToLines,
} from "@/lib/order-import";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function readFile(file: File) {
  if (file.size === 0 || file.size > 2 * 1024 * 1024)
    throw new InventoryError("Choose an Excel XLSX file up to 2 MB");
  if (!file.name.toLowerCase().endsWith(".xlsx"))
    throw new InventoryError("Supported files: .xlsx. Save older Excel files as .xlsx.");
  const bytes = Buffer.from(await file.arrayBuffer());
  let total = 0;
  let count = 0;
  const sheets = unzipSync(bytes, {
    filter: (entry) => {
      total += entry.originalSize;
      count++;
      if (total > 16 * 1024 * 1024 || entry.originalSize > 8 * 1024 * 1024 || count > 128)
        throw new InventoryError("Workbook is too large after decompression");
      return entry.name.startsWith("xl/worksheets/");
    },
  });
  if (Object.values(sheets).some((v) => /<(?:\w+:)?f[\s>]/.test(strFromU8(v))))
    throw new InventoryError("Excel formulas are not supported. Paste values only before importing.");
  return sheetToLines((await readSheet(bytes, 1)) as unknown[][]);
}

/**
 * POST multipart {file, ownerId} → reads the sheet and previews it.
 * POST JSON {mode: "preview" | "commit", ownerId, lines} → checks or saves those lines.
 */
export async function POST(request: Request) {
  const user = await currentUser();
  if (!user) return NextResponse.json({ error: "Please log in" }, { status: 401 });
  try {
    checkOrigin(request);
    if (Number(request.headers.get("content-length") || 0) > 3 * 1024 * 1024)
      return NextResponse.json({ error: "File too large. Maximum 2 MB." }, { status: 413 });
    if (request.headers.get("content-type")?.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof File)) throw new InventoryError("Choose an Excel XLSX file");
      const lines = await readFile(file);
      const ownerId = String(form.get("ownerId") || "CENTRAL");
      return NextResponse.json({ lines, ...(await previewImport(lines, user, ownerId)) });
    }
    const body = importSchema.parse(await request.json());
    const result =
      body.mode === "commit"
        ? await commitImport(body.lines, user, body.ownerId)
        : await previewImport(body.lines, user, body.ownerId);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (!(e instanceof InventoryError || e instanceof z.ZodError))
      console.error("Order import failed", e instanceof Error ? `${e.name}: ${e.message}` : e);
    return NextResponse.json(
      {
        error:
          e instanceof InventoryError
            ? e.message
            : e instanceof z.ZodError
              ? e.issues.map((i) => i.message).join("; ")
              : "Unable to read or import this file. Check it and try again.",
      },
      { status: 400 },
    );
  }
}
