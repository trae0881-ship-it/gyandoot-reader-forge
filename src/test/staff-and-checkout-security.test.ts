import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import ts from "typescript";

type Row = Record<string, any>;

/** Minimal stand-in for the backend client: per-table rows, recorded writes. */
function backend(tables: Record<string, Row[]>, opts: { user?: Row | null; roles?: string[] } = {}) {
  const writes: Array<{ table: string; op: string; value: Row; ids: unknown[] }> = [];
  const client = {
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = [];
      let op: "select" | "update" | "insert" = "select";
      let value: Row = {};
      const run = () => {
        const rows = (tables[table] ??= []);
        if (op === "insert") {
          const row = { id: `new-${rows.length + 1}`, occurrences: 1, ...value };
          rows.push(row); writes.push({ table, op, value, ids: [row.id] });
          return { data: [row], count: 1, error: null };
        }
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        if (op === "update") {
          writes.push({ table, op, value, ids: hit.map((r) => r.id) });
          hit.forEach((r) => Object.assign(r, value));
        }
        return { data: hit, count: hit.length, error: null };
      };
      const one = async () => { const r = run(); return { ...r, data: r.data[0] ?? null }; };
      const q: any = {
        select: () => q,
        eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
        in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
        gte: (k: string, v: string) => { filters.push((r) => r[k] != null && r[k] >= v); return q; },
        is: () => q, limit: () => q, order: () => q,
        update: (v: Row) => { op = "update"; value = v; return q; },
        insert: (v: Row) => { op = "insert"; value = v; return q; },
        single: one, maybeSingle: one,
        then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
    rpc: async (_fn: string, args: Row) => ({ data: (opts.roles ?? []).includes(args?._role) }),
    auth: {
      getUser: async () => ({ data: { user: opts.user ?? null }, error: opts.user ? null : new Error("no user") }),
      admin: { getUserById: async () => ({ data: { user: null } }) },
    },
  };
  return { client, writes };
}

function load(name: string, client: unknown, fetcher: (...a: any[]) => Promise<Response>, extra: Row = {}) {
  const source = readFileSync(`supabase/functions/${name}/index.ts`, "utf8").replace(/^import[\s\S]*?;\s*$/gm, "");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } })
    .outputText.replace(/export \{\};?/g, "");
  let handler: (req: Request) => Promise<Response> = async () => new Response(null, { status: 500 });
  const serve = (cb: typeof handler) => { handler = cb; };
  const globals: Row = {
    createClient: () => client, Deno: { env: { get: () => "test-only" }, serve }, crypto: webcrypto, fetch: fetcher,
    corsHeaders: {}, normalizeCurrency: (v: string) => v || "INR", gatewayForCurrency: () => "razorpay",
    razorpayAmount: (a: number) => Math.round(a * 100), paypalAmount: String, PAYPAL_SUPPORTED: [], PAYPAL_API_BASE: "",
    escapeReceiptHtml: String, console: { log() {}, warn() {}, error() {} }, ...extra,
  };
  if (/const corsHeaders\b/.test(source)) delete globals.corsHeaders;
  const names = Object.keys(globals);
  const exported = new Function(...names, `${js}\nreturn typeof verifyRazorpay === "function" ? verifyRazorpay : undefined;`)(
    ...names.map((n) => globals[n]),
  );
  return { handler: (req: Request) => handler(req), exported };
}

const post = (body: Row, headers: Row = {}) =>
  new Request("https://example.invalid", { method: "POST", body: JSON.stringify(body), headers });
const noFetch = vi.fn(async () => new Response("{}"));

describe("checkout coupons", () => {
  const book = { id: "book-1", price: 500, is_free: false };
  const coupon = { id: "c1", is_active: true, discount_type: "percent", discount_value: 90 };
  const order = { type: "purchase", amount: 500, book_id: "book-1", coupon_id: "c1", buyer_currency: "INR" };

  it("a guest checkout cannot use a coupon", async () => {
    const db = backend({ books: [book], coupons: [coupon] });
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: "order_1" })));
    const res = await load("create-order", db.client, fetcher).handler(post({ ...order, guest_email: "guest@example.invalid" }));
    expect(res.status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
    expect(db.writes).toEqual([]);
  });

  it.each(["admin", "payments_manager"])("a staff member with the %s role cannot redeem a coupon", async (role) => {
    const db = backend(
      { books: [book], coupons: [coupon], user_roles: [{ user_id: "staff-1", role }] },
      { user: { id: "staff-1", email: "staff@example.invalid" } },
    );
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: "order_1" })));
    const res = await load("create-order", db.client, fetcher).handler(post(order, { Authorization: "Bearer token" }));
    expect(res.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Razorpay payment confirmation", () => {
  const sign = async (orderId: string, paymentId: string) => {
    const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode("test-only"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${orderId}|${paymentId}`));
    return Buffer.from(sig).toString("hex");
  };
  const purchase = () => ({ id: "p1", razorpay_order_id: "order_1", amount: 500, currency: "INR", status: "pending" });
  const payment = (status: string) => ({ order_id: "order_1", amount: 50000, currency: "INR", status });

  it("does not unlock a book while the payment is only authorized", async () => {
    const row = purchase();
    const db = backend({ purchases: [row] });
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith("/capture") ? new Response("{}", { status: 400 }) : new Response(JSON.stringify(payment("authorized"))));
    const { exported } = load("verify-payment", db.client, fetcher);
    const res = await exported(db.client, null, "order_1", "pay_1", await sign("order_1", "pay_1"), "purchase");
    expect(res.status).toBe(400);
    expect(row.status).toBe("pending");
  });

  it("does not unlock a book when Razorpay cannot confirm the payment", async () => {
    const row = purchase();
    const db = backend({ purchases: [row] });
    const { exported } = load("verify-payment", db.client, vi.fn(async () => new Response("down", { status: 500 })));
    const res = await exported(db.client, null, "order_1", "pay_1", await sign("order_1", "pay_1"), "purchase");
    expect(res.status).toBe(503);
    expect(row.status).toBe("pending");
  });
});

describe("originality check", () => {
  it("a books manager cannot change an article's review result", async () => {
    const db = backend(
      { posts: [{ id: "post-1", title: "t", content: "x".repeat(200), approval_status: "approved" }] },
      { user: { id: "bm-1", email: "bm@example.invalid" }, roles: ["books_manager"] },
    );
    const res = await load("content-originality-check", db.client, noFetch)
      .handler(post({ entity_type: "post", entity_id: "post-1" }, { Authorization: "Bearer token" }));
    expect(res.status).toBe(403);
    expect(db.writes).toEqual([]);
  });
});

describe("error reports", () => {
  it("a visitor cannot change another visitor's report of the same error", async () => {
    const db = backend({ app_errors: [] });
    const { handler } = load("app-error-report", db.client, noFetch);
    const body = { message: "Failed to fetch", stack: "Error\n at a.js:1", route: "/books" };
    await handler(post(body, { "x-forwarded-for": "203.0.113.1" }));
    const first = { ...(await db.client.from("app_errors").select()).data[0] };
    await handler(post(body, { "x-forwarded-for": "203.0.113.2" }));
    const rows = (await db.client.from("app_errors").select()).data;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(first);
    expect(db.writes.filter((w) => w.op === "update")).toEqual([]);
  });
});
