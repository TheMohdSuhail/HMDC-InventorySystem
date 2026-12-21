"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Download, FileUp, X } from "lucide-react";
import { toast } from "sonner";
import { excelFile, excelType } from "@/lib/excel";

type Line = { row: number; text: string; qty: string };
type Row = Line & {
  kind: "order" | "product" | "unknown";
  orderNo: string;
  product: string;
  result: "READY" | "SAVED" | "SKIPPED";
  remark: string;
};
type Summary = { orders: number; products: number; pieces: string; skipped: number };

/** Orders sent per request, so a big file never hits the server time limit. */
const ORDERS_PER_REQUEST = 20;

async function post(body: BodyInit, json: boolean) {
  const r = await fetch("/api/orders/import", {
    method: "POST",
    headers: json ? { "Content-Type": "application/json" } : undefined,
    body,
  });
  if (r.status === 401) location.assign("/login");
  const result = await r.json();
  if (!r.ok) throw new Error(result.error || "Import failed");
  return result;
}

function save(rows: Record<string, unknown>[], columns: string[], name: string) {
  const blob = new Blob([excelFile(rows, columns) as BlobPart], { type: excelType });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${name}.xlsx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const kindLabel = { order: "Order ID", product: "Product", unknown: "Unknown" } as const;
const resultClass = {
  READY: "status-placed",
  SAVED: "status-delivered",
  SKIPPED: "status-cancelled",
} as const;
const resultLabel = { READY: "Will add", SAVED: "Saved", SKIPPED: "Not added" } as const;

export default function OrderImport({
  ownerId,
  ownerName,
  close,
  saved,
}: {
  ownerId: string;
  ownerName: string;
  close: () => void;
  saved: () => Promise<void> | void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [onlySkipped, setOnlySkipped] = useState(false);

  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);

  function reset() {
    setRows(null);
    setSummary(null);
    setDone(false);
    setError("");
    setOnlySkipped(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  async function read(file: File) {
    reset();
    setFileName(file.name);
    setBusy("Reading file…");
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("ownerId", ownerId);
      const result = (await post(form, false)) as { rows: Row[]; summary: Summary };
      setRows(result.rows);
      setSummary(result.summary);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  async function commit() {
    if (!rows) return;
    // Split at order ID rows so every order travels with its own products.
    const chunks: Line[][] = [];
    let chunk: Line[] = [];
    let orders = 0;
    for (const r of rows) {
      if (r.kind === "order" && orders === ORDERS_PER_REQUEST) {
        chunks.push(chunk);
        chunk = [];
        orders = 0;
      }
      if (r.kind === "order") orders++;
      chunk.push({ row: r.row, text: r.text, qty: r.qty });
    }
    if (chunk.length) chunks.push(chunk);
    const results = new Map<number, Row>();
    const total: Summary = { orders: 0, products: 0, pieces: "0", skipped: 0 };
    setError("");
    try {
      for (let i = 0; i < chunks.length; i++) {
        setBusy(`Saving… part ${i + 1} of ${chunks.length}`);
        const result = (await post(
          JSON.stringify({ mode: "commit", ownerId, lines: chunks[i] }),
          true,
        )) as { rows: Row[]; summary: Summary };
        for (const r of result.rows) results.set(r.row, r);
        total.orders += result.summary.orders;
        total.products += result.summary.products;
        total.pieces = String(Number(total.pieces) + Number(result.summary.pieces));
        total.skipped += result.summary.skipped;
      }
      setRows(rows.map((r) => results.get(r.row) ?? r));
      setSummary(total);
      setDone(true);
      toast.success(
        `${total.orders} orders saved` + (total.skipped ? `, ${total.skipped} rows not added (see remarks)` : ""),
      );
    } catch (e) {
      // Parts already sent are saved; show them and report the failure.
      if (results.size) {
        setRows(rows.map((r) => results.get(r.row) ?? { ...r, result: "SKIPPED", remark: "Not sent — import stopped" }));
        setSummary(total);
        setDone(true);
      }
      setError(`Import stopped: ${(e as Error).message}`);
    } finally {
      setBusy("");
      await saved();
    }
  }

  const shown = useMemo(
    () => (rows ?? []).filter((r) => !onlySkipped || r.result === "SKIPPED"),
    [rows, onlySkipped],
  );

  function downloadResult() {
    save(
      (rows ?? []).map((r) => ({
        "Excel row": r.row,
        "Product Name": r.text,
        Qty: r.qty,
        "Read as": kindLabel[r.kind],
        "Order ID": r.orderNo,
        Product: r.product,
        Result: resultLabel[r.result],
        Remark: r.remark,
      })),
      ["Excel row", "Product Name", "Qty", "Read as", "Order ID", "Product", "Result", "Remark"],
      `sales-import-result-${new Date().toISOString().slice(0, 10)}`,
    );
  }

  return (
    <dialog
      ref={ref}
      className="dialog native-dialog wide import-dialog"
      aria-label="Upload sales from Excel"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="section-head">
        <div>
          <h2>Upload sales from Excel</h2>
          <p className="muted small">Selling from: {ownerName}</p>
        </div>
        <button type="button" className="icon-button" aria-label="Close" disabled={!!busy} onClick={close}>
          <X size={20} />
        </button>
      </div>

      {!rows && (
        <>
          <ol className="small import-help">
            <li>
              Column A: an <strong>order ID</strong> (e.g. TRL1023), then the <strong>barcodes or product names</strong>{" "}
              sold in that order, then the next order ID, and so on.
            </li>
            <li>Column B (optional): quantity. Empty means 1. The same product twice adds up.</li>
            <li>
              Rows that can&apos;t be saved — unknown salesperson code, unknown product, not enough stock, order
              already saved — are <strong>not added to sales</strong>; they are listed with a remark you can download.
            </li>
          </ol>
          <div className="import-pick">
            <label className="file-button">
              <FileUp size={18} aria-hidden />
              {busy || "Choose Excel file (.xlsx)"}
              <input
                ref={fileRef}
                type="file"
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                disabled={!!busy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void read(f);
                }}
              />
            </label>
            <button
              type="button"
              className="secondary"
              onClick={() =>
                save(
                  [
                    { "Product Name": "TRL1001", Qty: "" },
                    { "Product Name": "8901234567890", Qty: "" },
                    { "Product Name": "SHILAJEET 10GM", Qty: "2" },
                    { "Product Name": "TRL1002", Qty: "" },
                    { "Product Name": "HM 15 OIL 100ML", Qty: "" },
                  ],
                  ["Product Name", "Qty"],
                  "sales-import-sample",
                )
              }
            >
              <Download size={16} aria-hidden /> Sample file
            </button>
          </div>
        </>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {rows && summary && (
        <>
          <p className="small muted">
            {fileName} · {rows.length} rows
          </p>
          <div className="quantity-cards import-cards">
            {[
              [done ? "Orders saved" : "Orders to add", String(summary.orders)],
              [done ? "Product lines saved" : "Product lines", String(summary.products)],
              ["Pieces", Number(summary.pieces).toLocaleString("en-IN")],
              ["Rows not added", String(summary.skipped)],
            ].map(([label, value]) => (
              <section className="panel" key={label}>
                <p className="muted small">{label}</p>
                <strong className="quantity-number">{value}</strong>
              </section>
            ))}
          </div>
          <div className="import-actions">
            <label className="inline-check">
              <input type="checkbox" checked={onlySkipped} onChange={(e) => setOnlySkipped(e.target.checked)} /> Show
              only rows not added
            </label>
            <div className="import-buttons">
              <button type="button" className="secondary" onClick={downloadResult}>
                <Download size={16} aria-hidden /> {done ? "Download result with remarks" : "Download check with remarks"}
              </button>
              {done ? (
                <button type="button" onClick={close}>
                  Done
                </button>
              ) : (
                <>
                  <button type="button" className="secondary" disabled={!!busy} onClick={reset}>
                    Choose another file
                  </button>
                  <button type="button" disabled={!!busy || !summary.orders} onClick={() => void commit()}>
                    {busy || `Add ${summary.orders} orders to sales`}
                  </button>
                </>
              )}
            </div>
          </div>
          <div className="table-wrap import-table">
            <table>
              <thead>
                <tr>
                  <th>Row</th>
                  <th>Excel text</th>
                  <th>Qty</th>
                  <th>Read as</th>
                  <th>Order ID</th>
                  <th>Result</th>
                  <th>Remark</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.row} className={r.kind === "order" ? "import-order-row" : undefined}>
                    <td>{r.row}</td>
                    <td>
                      {r.kind === "order" ? <strong>{r.text}</strong> : r.text}
                      {r.product && r.product !== r.text && <div className="small muted">{r.product}</div>}
                    </td>
                    <td>{r.kind === "order" ? "" : r.qty}</td>
                    <td>{kindLabel[r.kind]}</td>
                    <td>{r.orderNo}</td>
                    <td>
                      <span className={`tag ${resultClass[r.result]}`}>{resultLabel[r.result]}</span>
                    </td>
                    <td className="small">{r.remark}</td>
                  </tr>
                ))}
                {!shown.length && (
                  <tr>
                    <td colSpan={7} className="empty">
                      Nothing to show
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </dialog>
  );
}
