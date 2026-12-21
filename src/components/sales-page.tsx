"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  FileUp,
  FolderOpen,
  Minus,
  Pencil,
  Plus,
  ScanLine,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useSalesOutbox } from "./sales-outbox";
import dynamic from "next/dynamic";
import type { Prisma } from "@prisma/client";
import type { Workspace } from "@/lib/workspace";
import {
  normalizeOrderNo,
  OPEN_STATUSES,
  ORDER_STATUSES,
  orderPrefix,
  STATUS_LABELS,
  stockNote,
  suggestTeamCode,
  TEAM_CODE,
  type OrderStatus,
} from "@/lib/order-id";

const Scanner = dynamic(() => import("./scanner"), { ssr: false });
const OrderImport = dynamic(() => import("./order-import"), { ssr: false });

type Json<T> = T extends Date
  ? string
  : T extends Prisma.Decimal
    ? string
    : T extends object
      ? { [K in keyof T]: Json<T[K]> }
      : T;
export type Data = Json<Workspace>;
export type Order = Data["orders"][number];
type Status = { kind: "ok" | "error" | "info"; text: string } | null;

const CENTRAL = "CENTRAL";
/** The scanned text "Next Row" (any case or spacing) means: go to the next order. */
const isNextRow = (value: string) =>
  /^next[\s_-]*(row|order)$/i.test(value.trim());
export const fmt = (v: unknown) =>
  Number(String(v ?? 0)).toLocaleString("en-IN", { maximumFractionDigits: 3 });
export const when = (s: string) =>
  new Date(s).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });

export async function api(method: "GET" | "POST", url: string, body?: unknown) {
  const r = await fetch(url, {
    method,
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) location.assign("/login");
  const result = await r.json();
  if (!r.ok) throw new Error(result.error || "Unable to save");
  return result;
}

// Opening an audio context is slow enough to feel on every scan, so one is kept.
let audio: AudioContext | undefined;
// Short beep so the user knows a scan landed without looking at the screen.
function beep(ok: boolean) {
  try {
    const ctx = (audio ??= new AudioContext());
    if (ctx.state === "suspended") void ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = ok ? 1200 : 300;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (ok ? 0.08 : 0.3));
  } catch {}
}

export function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog native-dialog wide"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="section-head">
        <h2>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="Close dialog"
          onClick={close}
        >
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export const statusLabel = (s: string) =>
  STATUS_LABELS[s as OrderStatus] ?? s;

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`tag status-${status.toLowerCase()}`}>
      {statusLabel(status)}
    </span>
  );
}

export function SalesPage({
  data,
  saved,
  stale = false,
  initialQuery = "",
}: {
  data: Data;
  saved: () => Promise<void> | void;
  /** `data` is a saved copy: recent orders must not be edited from it. */
  stale?: boolean;
  initialQuery?: string;
}) {
  const admin = data.user.role === "ADMIN";
  const [ownerId, setOwnerId] = useState(admin ? CENTRAL : data.user.id);
  const [orderInput, setOrderInput] = useState("");
  const [activeNo, setActiveNo] = useState("");
  const [current, setCurrent] = useState<Order | null>(null);
  const [code, setCode] = useState("");
  // Pieces the next scan adds; goes back to 1 after each scan.
  const [qty, setQty] = useState("1");
  const qtyRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<Status>(null);
  const [editing, setEditing] = useState<Order | null>(null);
  const [camera, setCamera] = useState<"order" | "product" | null>(null);
  const [importing, setImporting] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [statusFilter, setStatusFilter] = useState("");
  const [memberFilter, setMemberFilter] = useState("");
  const [results, setResults] = useState<Order[] | null>(null);
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLElement>(null);
  const orderRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  // The order entry being scanned; each opening of a new order ID gets its own.
  const entryRef = useRef("");

  const team = useMemo(
    () => new Map(data.team.map((m) => [m.code, m])),
    [data.team],
  );
  const products = useMemo(
    () => new Map(data.products.map((p) => [p.id, p])),
    [data.products],
  );
  const productCodes = useMemo(() => {
    // Barcode wins over SKU, SKU over name, as on the server.
    const codes = new Map<string, string>();
    for (const p of data.products) codes.set(p.name, p.name);
    for (const p of data.products) if (p.sku) codes.set(p.sku, p.name);
    for (const p of data.products) if (p.barcode) codes.set(p.barcode, p.name);
    return codes;
  }, [data.products]);
  // Suggestions while a product name is typed; scanned barcodes and SKUs need none.
  const suggestions = useMemo(() => {
    const typed = code.replace(/^[\d.]+\s*\*\s*/, "");
    const text = typed.trim().toLowerCase();
    if (text.length < 2 || !/[^\d]/.test(text) || productCodes.has(typed.trim())) return [];
    const amount = code.slice(0, code.length - typed.length);
    return data.products
      .filter((p) => p.active && p.name.toLowerCase().includes(text))
      .slice(0, 8)
      .map((p) => ({ id: p.id, value: amount + p.name }));
  }, [code, data.products, productCodes]);
  const branches = data.users.filter(
    (u) => u.role === "BRANCH_MANAGER" && u.active,
  );
  const ownerName = (id: string) =>
    id === CENTRAL
      ? "Central warehouse"
      : data.users.find((u) => u.id === id)?.email || "My branch";
  const productName = (id: string) => products.get(id)?.name || id;

  const activeRef = useRef("");
  const outbox = useSalesOutbox<Order>(data.user.id, {
    saved(job, result) {
      if (entryRef.current === job.entry && result.order) setCurrent(result.order);
      const line = result.order?.items.find((i) => i.productId === result.product.id);
      if (activeRef.current === job.orderNo)
        setStatus({
          kind: "ok",
          text: `Saved: +${fmt(job.quantity)} ${result.product.name}${line ? ` — now ${fmt(line.quantity)}` : ""} in ${job.orderNo}`,
        });
    },
    rejected(job, error) {
      beep(false);
      // Scans behind a duplicate order ID were already announced once.
      const quiet = job.kind === "scan" && error.startsWith("Duplicate order ID");
      const text =
        job.kind === "scan"
          ? `Not saved: ${job.code} in ${job.orderNo} — ${error}`
          : `Order ${job.orderNo}: ${error}`;
      setStatus({ kind: "error", text });
      if (!quiet) toast.error(text, { duration: 8000 });
      if (job.kind === "check" && entryRef.current === job.entry) newOrder();
    },
    duplicate(job, order) {
      beep(false);
      const text = `Duplicate entry: order ${job.orderNo} is already saved${order ? ` (${statusLabel(order.status)}, ${order.items.length} products, ${when(order.createdAt)})` : ""}. Scans made for it were NOT added — see "Not saved" below. Use Open on that order to add more products.`;
      toast.error(text, { duration: 10000 });
      if (entryRef.current === job.entry) {
        newOrder();
        setStatus({ kind: "error", text });
      }
    },
    idle() {
      // Reloading the whole workspace competes with saving, so wait for a pause in scanning.
      clearTimeout(reload.current);
      reload.current = setTimeout(() => {
        reload.current = undefined;
        latest.current();
      }, 1500);
    },
  });
  const reload = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef(() => {});
  latest.current = () => {
    void saved();
    void refreshSearch();
  };
  // Leaving the page must not lose the pending reload.
  const savedRef = useRef(saved);
  savedRef.current = saved;
  useEffect(
    () => () => {
      if (reload.current === undefined) return;
      clearTimeout(reload.current);
      reload.current = undefined;
      void savedRef.current();
    },
    [],
  );
  useEffect(() => {
    if (initialQuery) searchRef.current?.scrollIntoView({ behavior: "smooth" });
    else orderRef.current?.focus();
  }, [initialQuery]);

  // Search runs shortly after typing stops, and whenever a filter changes.
  const searchSeq = useRef(0);
  const runSearch = useMemo(
    () => async (q: string, status: string, member: string) => {
      if (!q.trim() && !status && !member) {
        setResults(null);
        return;
      }
      const seq = ++searchSeq.current;
      setSearching(true);
      try {
        const params = new URLSearchParams({ search: "1", q, status, member });
        const { orders } = (await api("GET", `/api/orders?${params}`)) as {
          orders: Order[];
        };
        if (seq === searchSeq.current) setResults(orders);
      } catch (e) {
        if (seq === searchSeq.current) toast.error((e as Error).message);
      } finally {
        if (seq === searchSeq.current) setSearching(false);
      }
    },
    [],
  );
  useEffect(() => {
    const t = setTimeout(
      () => void runSearch(query, statusFilter, memberFilter),
      300,
    );
    return () => clearTimeout(t);
  }, [query, statusFilter, memberFilter, runSearch]);
  const refreshSearch = () => runSearch(query, statusFilter, memberFilter);
  // The product box is disabled until an order is set, so focus after render.
  useEffect(() => {
    activeRef.current = activeNo;
    if (activeNo) codeRef.current?.focus();
  }, [activeNo]);

  /**
   * Validates the order ID and moves to the product box. An ID that is already
   * saved is a duplicate entry unless it was opened on purpose (`reopen`).
   */
  function openOrder(raw: string, reopen = false) {
    if (isNextRow(raw)) return newOrder();
    const no = normalizeOrderNo(raw);
    if (!no) return;
    const prefix = orderPrefix(no);
    if (!prefix) {
      beep(false);
      setStatus({
        kind: "error",
        text: `"${no}" is not a valid order ID. Use team code + number, e.g. TRL1023.`,
      });
      orderRef.current?.select();
      return;
    }
    const member = team.get(prefix);
    if (!member || !member.active) {
      beep(false);
      setStatus({
        kind: "error",
        text: member
          ? `Team member ${prefix} is disabled.`
          : `No team member has code ${prefix}. Add them on the Team page first.`,
      });
      orderRef.current?.select();
      return;
    }
    // Move on at once; the server check runs in the background, ahead of this order's scans.
    const entry = crypto.randomUUID();
    entryRef.current = entry;
    activeRef.current = no;
    setCurrent(null);
    setActiveNo(no);
    setOrderInput(no);
    setCode("");
    setStatus({
      kind: "info",
      text: reopen
        ? `Order ${no} (${member.name}) opened — scan more products to add.`
        : `Order ${no} for ${member.name} — scan products.`,
    });
    codeRef.current?.focus();
    if (reopen)
      void api("GET", `/api/orders?no=${encodeURIComponent(no)}`)
        .then(({ order }: { order: Order | null }) => {
          if (entryRef.current === entry) setCurrent(order);
        })
        .catch(() => {});
    else outbox.add({ kind: "check", entry, orderNo: no });
  }

  function newOrder() {
    entryRef.current = "";
    activeRef.current = "";
    setActiveNo("");
    setCurrent(null);
    setOrderInput("");
    setCode("");
    setStatus(null);
    orderRef.current?.focus();
  }

  /** Each scan saves immediately; scans are queued so they apply in order. */
  function scan(raw: string) {
    let value = raw.trim();
    setCode("");
    codeRef.current?.focus();
    if (!value) return;
    // A "Next Row" barcode finishes this order, same as the Next order button.
    if (isNextRow(value)) {
      beep(true);
      setQty("1");
      newOrder();
      if (camera) setCamera("order");
      return;
    }
    // "12*barcode" adds 12 pieces; otherwise use the Qty box.
    let pieces = qty.trim() || "1";
    const multi = /^(\d{1,9}(?:\.\d{1,3})?)\s*\*\s*(.+)$/.exec(value);
    if (multi) {
      pieces = multi[1];
      value = multi[2].trim();
    }
    if (!/^\d{1,9}(\.\d{1,3})?$/.test(pieces) || Number(pieces) <= 0) {
      beep(false);
      setStatus({ kind: "error", text: "Quantity must be a number above 0." });
      qtyRef.current?.select();
      return;
    }
    setQty("1");
    if (!activeNo) {
      setStatus({ kind: "error", text: "Enter or scan the order ID first." });
      orderRef.current?.focus();
      return;
    }
    // A scanned order ID in the product box starts the next order.
    const prefix = orderPrefix(value);
    if (!productCodes.has(value) && prefix && team.has(prefix)) {
      void openOrder(value);
      return;
    }
    clearTimeout(reload.current);
    outbox.add({
      kind: "scan",
      entry: entryRef.current,
      orderNo: activeNo,
      ownerId,
      code: value,
      quantity: pieces,
    });
    // Beep now so the operator keeps going; a failure later gives the error tone.
    beep(true);
    setStatus({ kind: "info", text: `Queued: +${fmt(pieces)} ${productCodes.get(value) ?? value} — saving in background` });
  }

  async function update(order: Order, items: { productId: string; quantity: string }[], orderNo = order.orderNo) {
    const result = (await api("POST", "/api/orders", {
      action: "update",
      id: order.id,
      orderNo,
      items,
    })) as { order: Order | null };
    if (current?.id === order.id) {
      setCurrent(result.order);
      if (result.order) {
        setActiveNo(result.order.orderNo);
        setOrderInput(result.order.orderNo);
      }
    }
    // The answer already holds the saved order; the rest of the screen catches up on its own.
    void saved();
    void refreshSearch();
    return result.order;
  }

  async function setQuantity(order: Order, productId: string, quantity: string) {
    // An edit sends every line, so it would undo scans that are still being saved.
    if (outbox.jobs.some((j) => j.orderNo === order.orderNo)) {
      setStatus({ kind: "error", text: "Scans for this order are still being saved. Change the quantity in a moment." });
      return;
    }
    try {
      await update(
        order,
        order.items.map((i) => ({
          productId: i.productId,
          quantity: i.productId === productId ? quantity : i.quantity,
        })),
      );
      setStatus({ kind: "ok", text: `Updated ${productName(productId)}` });
    } catch (e) {
      beep(false);
      setStatus({ kind: "error", text: (e as Error).message });
    }
    codeRef.current?.focus();
  }

  async function changeStatus(order: Order, status: string) {
    if (status === order.status) return;
    try {
      const result = (await api("POST", "/api/orders", {
        action: "status",
        id: order.id,
        status,
      })) as { order: Order };
      if (current?.id === order.id) setCurrent(result.order);
      toast.success(
        `${order.orderNo}: ${statusLabel(status)}${stockNote(order.status, status)}`,
      );
      void saved();
      void refreshSearch();
    } catch (e) {
      toast.error((e as Error).message, { duration: 8000 });
    }
  }

  function openInScanner(order: Order) {
    setOrderInput(order.orderNo);
    void openOrder(order.orderNo, true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const orderCard = (o: Order) => (
    <article key={o.id} className="recent-order">
      <div>
        <strong>{o.orderNo}</strong> <StatusBadge status={o.status} />
        <div className="small muted">
          {o.teamMember.name} ({o.teamMember.code}) · {when(o.createdAt)}
          {admin && ` · ${ownerName(o.ownerId)}`}
        </div>
        {o.statusNote && (
          <div className="small muted">Note: {o.statusNote}</div>
        )}
      </div>
      <ul className="small">
        {o.items.map((i) => (
          <li key={i.id}>
            {productName(i.productId)}: <strong>{fmt(i.quantity)}</strong>
          </li>
        ))}
      </ul>
      <div className="order-actions">
        <label className="small">
          Status
          <select
            value={o.status}
            onChange={(e) => void changeStatus(o, e.target.value)}
          >
            {ORDER_STATUSES.map((st) => (
              <option key={st} value={st}>
                {STATUS_LABELS[st]}
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          {OPEN_STATUSES.includes(o.status) && (
            <button
              className="secondary"
              title="Open in scanner to add products"
              onClick={() => openInScanner(o)}
            >
              <FolderOpen size={15} /> Open
            </button>
          )}
          <button className="secondary" onClick={() => setEditing(o)}>
            <Pencil size={15} /> Edit
          </button>
          <button className="danger" onClick={() => void remove(o)}>
            <Trash2 size={15} /> Delete
          </button>
        </div>
      </div>
    </article>
  );

  async function remove(order: Order) {
    if (
      !confirm(
        OPEN_STATUSES.includes(order.status)
          ? `Delete order ${order.orderNo}? Its ${order.items.length} product line(s) will go back to stock.`
          : `Delete order ${order.orderNo}? Its stock was already returned, so stock will not change.`,
      )
    )
      return;
    try {
      await api("POST", "/api/orders", { action: "delete", id: order.id });
      if (current?.id === order.id) newOrder();
      void saved();
      void refreshSearch();
      toast.success(`Order ${order.orderNo} deleted`);
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  const activeMember = activeNo ? team.get(orderPrefix(activeNo) || "") : null;
  const pieces = (o: Order) =>
    o.items.reduce((n, i) => n + Number(i.quantity), 0);
  const recent = data.orders.slice(0, 3);
  const waiting = outbox.jobs.filter((j) => j.kind === "scan").filter((j) => j.entry === entryRef.current);
  return (
    <>
      <div className="sales-layout">
      <section className="panel sales-entry">
        <div className="section-head">
          <h2>Sale entry</h2>
          <div className="sales-head-actions">
            <button
              type="button"
              className="secondary"
              disabled={!data.team.length}
              onClick={() => setImporting(true)}
            >
              <FileUp size={16} aria-hidden /> Upload Excel
            </button>
            <a className="export-link" href="/api/export?type=orders">
              Download orders Excel
            </a>
          </div>
        </div>
        {!data.team.length && (
          <p className="error" role="alert">
            Add team members on the Team page first. Order IDs must start with a
            team member&apos;s code.
          </p>
        )}
        <div className="form-grid sales-inputs">
          {admin && (
            <label>
              Sell from
              <select
                value={current ? current.ownerId : ownerId}
                disabled={!!current}
                onChange={(e) => setOwnerId(e.target.value)}
              >
                <option value={CENTRAL}>Central warehouse</option>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    Branch: {b.email}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            1. Order ID
            <div className="scan-field">
              <input
                ref={orderRef}
                className="scan-input"
                value={orderInput}
                placeholder="Type or scan, e.g. TRL1023"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setOrderInput(e.target.value.toUpperCase())}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === "Tab") {
                    if (!orderInput.trim()) return;
                    e.preventDefault();
                    void openOrder(orderInput);
                  }
                }}
              />
              <button
                type="button"
                className="secondary icon-button"
                aria-label="Scan order ID with camera"
                onClick={() => setCamera("order")}
              >
                <ScanLine size={18} />
              </button>
            </div>
            <span className="small muted">
              {activeMember
                ? `Salesperson: ${activeMember.name} (${activeMember.code})`
                : `Codes: ${data.team.filter((m) => m.active).map((m) => m.code).join(", ") || "none"}`}
            </span>
          </label>
          <label className="product-field">
            2. Quantity × product barcode / SKU
            <div className="scan-field">
              <input
                ref={qtyRef}
                className="scan-input qty-input"
                type="number"
                min="1"
                step="1"
                inputMode="numeric"
                value={qty}
                disabled={!activeNo}
                aria-label="Quantity for next scan"
                title="Pieces added by the next scan"
                onChange={(e) => setQty(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    codeRef.current?.focus();
                  }
                }}
              />
              <span aria-hidden className="muted">×</span>
              <input
                ref={codeRef}
                className="scan-input"
                value={code}
                list="sale-products"
                disabled={!activeNo}
                placeholder={
                  activeNo ? "Scan product or type its name" : "Enter order ID first"
                }
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    scan(code);
                  }
                  if (e.key === "Escape") newOrder();
                }}
              />
              <datalist id="sale-products">
                {suggestions.map((p) => (
                  <option key={p.id} value={p.value} />
                ))}
              </datalist>
              <button
                type="button"
                className="secondary icon-button"
                aria-label="Scan product with camera"
                disabled={!activeNo}
                onClick={() => setCamera("product")}
              >
                <ScanLine size={18} />
              </button>
            </div>
            <span className="small muted">
              {outbox.jobs.length
                ? `Saving in background: ${outbox.jobs.filter((j) => j.kind === "scan").length} scan(s)… keep scanning`
                : "Set Qty first for many pieces (or type 12*barcode). Scan \"Next Row\" or the next order ID to start a new order. Esc = new order."}
            </span>
          </label>
        </div>
        <p
          className={`sales-status ${status?.kind ?? ""}`}
          role="status"
          aria-live="polite"
        >
          {status?.text ?? "Scan or type an order ID and press Enter."}
        </p>
        {activeNo && (
          <div className="sales-current">
            <div className="section-head">
              <h3>
                {activeNo}{" "}
                {current && <StatusBadge status={current.status} />}{" "}
                <span className="small muted">
                  {current
                    ? `· ${ownerName(current.ownerId)} · ${current.items.length} products · ${fmt(pieces(current))} pcs`
                    : waiting.length
                      ? "· saving…"
                      : "· nothing scanned yet"}
                </span>
              </h3>
              <button className="secondary" onClick={newOrder}>
                Next order
              </button>
            </div>
            {current && (
              <OrderLines
                order={current}
                productName={productName}
                setQuantity={setQuantity}
              />
            )}
          </div>
        )}
        {activeNo && waiting.length > 0 && (
            <ul className="pending-scans" aria-label="Scans saving in background">
              {waiting.map((j) => (
                <li key={j.id}>
                  <span className="spinner-dot" aria-hidden /> Saving {fmt(j.quantity)} × {productCodes.get(j.code) ?? j.code}
                </li>
              ))}
            </ul>
          )}
        {outbox.problem && outbox.jobs.length > 0 && (
          <p className="sales-status error outbox-problem" role="alert">
            {outbox.jobs.length} waiting to save — {outbox.problem}. Your scans are kept on this device and will save
            automatically.{" "}
            <button type="button" className="link-button" onClick={outbox.retryNow}>
              Retry now
            </button>
          </p>
        )}
        {outbox.failed.length > 0 && (
          <div className="not-saved" role="region" aria-label="Scans not saved">
            <h3>
              Not saved ({outbox.failed.length}) <span className="small muted">— fix and retry, or remove</span>
            </h3>
            <ul>
              {outbox.failed.map((f) => (
                <li key={f.id}>
                  <div>
                    <strong>{f.orderNo}</strong> · {fmt(f.quantity)} × {f.code}
                    <div className="small error-text">{f.error}</div>
                  </div>
                  <div className="not-saved-actions">
                    <button type="button" className="secondary" onClick={() => outbox.retry(f.id)}>
                      Retry
                    </button>
                    <button
                      type="button"
                      className="danger icon-button"
                      aria-label={`Remove ${f.code} from not saved list`}
                      onClick={() => outbox.remove(f.id)}
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <aside className="panel sales-recent" inert={stale}>
        <h2>Last 3 entries</h2>
        {!recent.length && <p className="empty">No sales recorded yet</p>}
        <div className="recent-orders">{recent.map(orderCard)}</div>
      </aside>
      </div>

      <section className="panel" ref={searchRef}>
        <h2>Find order</h2>
        <div className="order-search">
          <label className="branch-search">
            <Search size={16} aria-hidden />
            <input
              type="search"
              value={query}
              placeholder="Order ID or part of it, e.g. TRL10"
              aria-label="Search by order ID"
              onChange={(e) => setQuery(e.target.value.toUpperCase())}
            />
          </label>
          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="">All statuses</option>
            {ORDER_STATUSES.map((st) => (
              <option key={st} value={st}>
                {STATUS_LABELS[st]}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by salesperson"
            value={memberFilter}
            onChange={(e) => setMemberFilter(e.target.value)}
          >
            <option value="">All salespeople</option>
            {data.team.map((m) => (
              <option key={m.id} value={m.id}>
                {m.code} — {m.name}
              </option>
            ))}
          </select>
        </div>
        {results === null ? (
          <p className="small muted">
            Type an order ID, or choose a status or salesperson, to see orders.
          </p>
        ) : searching && !results.length ? (
          <p className="small muted">Searching…</p>
        ) : !results.length ? (
          <p className="empty">No orders match.</p>
        ) : (
          <>
            <p className="small muted">
              {results.length === 50
                ? "Showing the latest 50 matches"
                : `${results.length} order(s)`}
            </p>
            <div className="recent-orders">{results.map(orderCard)}</div>
          </>
        )}
      </section>

      {editing && (
        <EditOrder
          order={editing}
          productName={productName}
          close={() => setEditing(null)}
          save={async (orderNo, items) => {
            await update(editing, items, orderNo);
            toast.success("Order updated");
            setEditing(null);
          }}
        />
      )}
      {importing && (
        <OrderImport
          ownerId={admin ? ownerId : data.user.id}
          ownerName={ownerName(admin ? ownerId : data.user.id)}
          close={() => setImporting(false)}
          saved={saved}
        />
      )}
      {camera && (
        <Scanner
          key={camera}
          actionLabel={camera === "order" ? "Use order ID" : "Add product"}
          continuous={camera === "product"}
          onScan={(value) => {
            if (camera === "order") {
              setCamera(null);
              setOrderInput(value.toUpperCase());
              void openOrder(value);
            } else scan(value);
          }}
          onClose={() => setCamera(null)}
        />
      )}
    </>
  );
}

function OrderLines({
  order,
  productName,
  setQuantity,
}: {
  order: Order;
  productName: (id: string) => string;
  setQuantity: (order: Order, productId: string, quantity: string) => Promise<void>;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Product</th>
            <th>Quantity</th>
            <th>Remove</th>
          </tr>
        </thead>
        <tbody>
          {order.items.map((i) => {
            const q = Number(i.quantity);
            return (
              <tr key={i.id}>
                <td>{productName(i.productId)}</td>
                <td>
                  <div className="qty-stepper">
                    <button
                      type="button"
                      className="secondary icon-button"
                      aria-label="Decrease quantity"
                      onClick={() =>
                        void setQuantity(order, i.productId, q > 1 ? String(q - 1) : "0")
                      }
                    >
                      <Minus size={15} />
                    </button>
                    <input
                      key={i.quantity}
                      className="line-qty"
                      type="number"
                      min="0"
                      step="1"
                      defaultValue={Number(i.quantity)}
                      aria-label={`Quantity of ${productName(i.productId)}`}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          e.currentTarget.blur();
                        }
                      }}
                      onBlur={(e) => {
                        const v = e.currentTarget.value.trim();
                        if (v === "" || Number(v) === q) {
                          e.currentTarget.value = String(q);
                          return;
                        }
                        void setQuantity(order, i.productId, Number(v) <= 0 ? "0" : v);
                      }}
                    />
                    <button
                      type="button"
                      className="secondary icon-button"
                      aria-label="Increase quantity"
                      onClick={() => void setQuantity(order, i.productId, String(q + 1))}
                    >
                      <Plus size={15} />
                    </button>
                  </div>
                </td>
                <td>
                  <button
                    type="button"
                    className="danger icon-button"
                    aria-label={`Remove ${productName(i.productId)}`}
                    onClick={() => void setQuantity(order, i.productId, "0")}
                  >
                    <Trash2 size={15} />
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function EditOrder({
  order,
  productName,
  close,
  save,
}: {
  order: Order;
  productName: (id: string) => string;
  close: () => void;
  save: (
    orderNo: string,
    items: { productId: string; quantity: string }[],
  ) => Promise<void>;
}) {
  const [orderNo, setOrderNo] = useState(order.orderNo);
  const [items, setItems] = useState(
    order.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Dialog title={`Edit order ${order.orderNo}`} close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            await save(
              normalizeOrderNo(orderNo),
              items.map((i) => ({
                productId: i.productId,
                quantity: !i.quantity || Number(i.quantity) <= 0 ? "0" : i.quantity,
              })),
            );
          } catch (e) {
            setError((e as Error).message);
            setBusy(false);
          }
        }}
      >
        <label>
          Order ID
          <input
            value={orderNo}
            required
            maxLength={64}
            onChange={(e) => setOrderNo(e.target.value.toUpperCase())}
          />
        </label>
        <div className="table-wrap" style={{ margin: "16px 0" }}>
          <table>
            <thead>
              <tr>
                <th>Product</th>
                <th>Quantity</th>
                <th>Remove</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i, n) => (
                <tr key={i.productId}>
                  <td>{productName(i.productId)}</td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={i.quantity}
                      aria-label={`Quantity of ${productName(i.productId)}`}
                      onChange={(e) =>
                        setItems((all) =>
                          all.map((x, k) =>
                            k === n ? { ...x, quantity: e.target.value } : x,
                          ),
                        )
                      }
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="danger icon-button"
                      aria-label={`Remove ${productName(i.productId)}`}
                      onClick={() =>
                        setItems((all) => all.filter((_, k) => k !== n))
                      }
                    >
                      <Trash2 size={15} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!items.length && (
            <p className="error small">
              All products removed — saving will delete this order.
            </p>
          )}
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button disabled={busy}>{busy ? "Saving…" : "Save changes"}</button>
          <button type="button" className="secondary" onClick={close}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function TeamPage({
  data,
  saved,
}: {
  data: Data;
  saved: () => Promise<void> | void;
}) {
  type Member = Data["team"][number];
  const [selected, setSelected] = useState<Member | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const stats = (id: string) =>
    data.teamSummary.find((s) => s.teamMemberId === id);
  const codeRef = useRef<HTMLInputElement>(null);
  const codeTouched = useRef(false);
  async function remove(m: Member) {
    if (!confirm(`Delete team member ${m.name} (${m.code})? This cannot be undone.`))
      return;
    try {
      await api("POST", "/api/team", { action: "delete", id: m.id });
      if (selected?.id === m.id) setSelected(null);
      toast.success(`Deleted ${m.name}`);
      await saved();
    } catch (e) {
      toast.error((e as Error).message, { duration: 8000 });
    }
  }
  return (
    <section className="panel">
      <div className="section-head">
        <h2>Sales team</h2>
        <span className="tag">Shared by warehouse and branches</span>
      </div>
      <p className="small muted">
        Each team member gets a short letter code. Order IDs start with that
        code followed by numbers — for example code <strong>TRL</strong> →
        order <strong>TRL1023</strong> — so every order shows who made the sale.
      </p>
      <div className="table-wrap" style={{ margin: "20px 0" }}>
        <table>
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Phone</th>
              <th>Status</th>
              <th>Orders / pieces</th>
              <th>Manage</th>
            </tr>
          </thead>
          <tbody>
            {data.team.map((m) => (
              <tr key={m.id}>
                <td>
                  <strong>{m.code}</strong>
                </td>
                <td>{m.name}</td>
                <td>{m.phone || "—"}</td>
                <td>{m.active ? "Active" : "Disabled"}</td>
                <td>
                  {stats(m.id)?.orders ?? 0} / {fmt(stats(m.id)?.pieces ?? 0)}
                </td>
                <td>
                  <div className="actions">
                    <button
                      className="secondary"
                      onClick={() => {
                        codeTouched.current = true;
                        setSelected(m);
                      }}
                    >
                      <Pencil size={15} /> Edit
                    </button>
                    <button
                      className="danger icon-button"
                      aria-label={`Delete ${m.name}`}
                      title="Delete team member"
                      onClick={() => void remove(m)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!data.team.length && <p className="empty">No team members yet</p>}
      </div>
      <h3 style={{ marginBottom: 16 }}>
        {selected ? `Edit ${selected.name}` : "Add team member"}
      </h3>
      <form
        key={selected?.id || "new"}
        onSubmit={async (e) => {
          e.preventDefault();
          const f = e.currentTarget;
          const fd = new FormData(f);
          const code = String(fd.get("code") || "").trim().toUpperCase();
          if (!TEAM_CODE.test(code)) {
            setError("Code must be 1 to 10 letters, e.g. TRL");
            return;
          }
          setBusy(true);
          setError("");
          try {
            await api("POST", "/api/team", {
              id: selected?.id,
              name: fd.get("name"),
              code,
              phone: fd.get("phone"),
              active: fd.get("active") === "on",
            });
            toast.success("Team member saved");
            setSelected(null);
            codeTouched.current = false;
            f.reset();
            await saved();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="form-grid">
          <label>
            Name
            <input
              name="name"
              required
              maxLength={191}
              defaultValue={selected?.name}
              onChange={(e) => {
                // Suggest initials as the code until the user types one.
                if (!codeTouched.current && codeRef.current)
                  codeRef.current.value = suggestTeamCode(e.target.value);
              }}
            />
          </label>
          <label>
            Code (letters only)
            <input
              ref={codeRef}
              name="code"
              required
              onChange={() => {
                codeTouched.current = true;
              }}
              maxLength={10}
              pattern="[A-Za-z]{1,10}"
              placeholder="TRL"
              style={{ textTransform: "uppercase" }}
              defaultValue={selected?.code}
            />
          </label>
          <label>
            Phone (optional)
            <input name="phone" maxLength={64} defaultValue={selected?.phone ?? ""} />
          </label>
          <label className="check-label">
            <input
              name="active"
              type="checkbox"
              defaultChecked={selected?.active ?? true}
            />
            Active
          </label>
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="actions">
          <button disabled={busy}>
            {busy ? "Saving…" : selected ? "Save changes" : "Add team member"}
          </button>
          {selected && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                codeTouched.current = false;
                setSelected(null);
              }}
            >
              Cancel
            </button>
          )}
          {selected && (
            <button
              type="button"
              className="danger"
              onClick={() => void remove(selected)}
            >
              <Trash2 size={15} /> Delete team member
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
