import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import ts from "typescript";
import { escapeReceiptHtml } from "../../supabase/functions/_shared/receipt-html";

type Row = Record<string, any>;
const victimId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";

function database(rows: Row[], provider = false) {
  const mutations: Row[] = [];
  const admin = {
    from(table: string) {
      const filters: Array<(row: Row) => boolean> = [];
      let update: Row | undefined;
      let inserted: Row | undefined;
      const run = () => {
        if (table === "otp_providers") return { data: { provider_name: "resend", config_json: {} } };
        if (inserted) { rows.push(inserted); mutations.push({ inserted }); return { error: null }; }
        const selected = rows.filter(row => filters.every(filter => filter(row)));
        if (update) {
          for (const row of selected) { mutations.push({ id: row.id, ...update }); Object.assign(row, update); }
        }
        return { data: selected, count: provider ? 0 : selected.length, error: null };
      };
      const query: any = {
        select: () => query,
        eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return query; },
        gt: (key: string, value: string) => { filters.push(row => row[key] > value); return query; },
        gte: () => query,
        order: () => query,
        limit: () => query,
        update: (value: Row) => { update = value; return query; },
        insert: (value: Row) => { inserted = value; return query; },
        maybeSingle: async () => { const result = run(); return { ...result, data: Array.isArray(result.data) ? result.data[0] : result.data }; },
        then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject),
      };
      return query;
    },
    auth: { admin: {
      listUsers: async () => ({ data: { users: [{ id: "test-user", email: "919999999999@phone.gyandootnova.in" }] } }),
      generateLink: async () => ({ data: { properties: { hashed_token: "test-session" } } }),
    } },
  };
  return { admin, mutations };
}

function loadFunction(name: string, admin: unknown, fetcher = vi.fn(async () => new Response("{}")), returnName?: string) {
  const source = readFileSync(`supabase/functions/${name}/index.ts`, "utf8").replace(/^import[\s\S]*?;\s*$/gm, "");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText.replace(/export \{\};?/g, "");
  let handler: (req: Request) => Promise<Response> = async () => new Response(null, { status: 500 });
  const serve = (callback: typeof handler) => { handler = callback; };
  const result = new Function("serve", "createClient", "Deno", "crypto", "decryptKey", "fetch", "escapeReceiptHtml", "normalizeCurrency", "paypalAmount", "PAYPAL_API_BASE", `${compiled}\n${returnName ? `return ${returnName};` : ""}`)(
    serve, () => admin, { env: { get: () => "test-only" }, serve }, webcrypto, async (value: unknown) => value,
    fetcher, escapeReceiptHtml, (value: string) => value || "INR", String, "https://example.invalid",
  );
  return returnName ? result : handler;
}

async function otpRow(id: string): Promise<Row> {
  const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode("123456"));
  return { id, phone: "+919999999999", channel: "sms", used: false, attempts: 0,
    code_hash: Buffer.from(digest).toString("hex"), expires_at: new Date(Date.now() + 600000).toISOString() };
}

const request = (body: Row) => new Request("https://example.invalid", { method: "POST", body: JSON.stringify(body) });

describe("selected OTP security fixes", () => {
  it("rejects recipient-only guesses without touching a pending challenge", async () => {
    const row = await otpRow(victimId);
    const db = database([row]);
    const handler = loadFunction("phone-otp-verify", db.admin);
    const response = await handler(request({ recipient: row.phone, channel: "sms", code: "000000" }));
    expect(response.status).toBe(400);
    expect(db.mutations).toEqual([]);
    expect(row.used).toBe(false);
  });

  it("wrong guesses affect only the caller's challenge, not another pending code", async () => {
    const victim = await otpRow(victimId);
    const other = await otpRow(otherId);
    const db = database([victim, other]);
    const handler = loadFunction("phone-otp-verify", db.admin);
    for (let attempt = 0; attempt < 6; attempt++) {
      await handler(request({ recipient: other.phone, channel: "sms", code: "000000", challenge_id: otherId }));
    }
    expect(other.used).toBe(true);
    expect(victim.used).toBe(false);
    expect(victim.attempts).toBe(0);
  });

  it("accepts a correct challenge once and rejects replay", async () => {
    const row = await otpRow(victimId);
    const db = database([row]);
    const handler = loadFunction("phone-otp-verify", db.admin);
    const body = { recipient: row.phone, channel: "sms", code: "123456", challenge_id: row.id };
    expect(await (await handler(request(body))).json()).toMatchObject({ success: true, token_hash: "test-session" });
    expect((await handler(request(body))).status).toBe(400);
  });

  it("sending another code preserves an existing unexpired challenge", async () => {
    const victim = await otpRow(victimId);
    const rows = [victim];
    const db = database(rows, true);
    const handler = loadFunction("phone-otp-send", db.admin);
    const response = await handler(request({ recipient: "test@example.invalid", channel: "email" }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.challenge_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[1].id).toBe(body.challenge_id);
    expect(victim.used).toBe(false);
    expect(db.mutations.every(mutation => mutation.inserted)).toBe(true);
  });
});

describe("selected receipt security fix", () => {
  for (const type of ["purchase", "donation"]) {
    it(`encodes malicious names in the actual ${type} receipt`, async () => {
      const malicious = '<a href="https://attacker.invalid">click</a>';
      const rows: Record<string, Row> = {
        purchases: { book_id: "book", guest_email: "test@example.invalid", guest_name: malicious, amount: 10, currency: "INR", claim_token: 'token" onclick="bad' },
        books: { title: malicious, price: 10 },
        donations: { donor_name: malicious, donor_email: "test@example.invalid", amount: 10, currency: "INR" },
      };
      const admin = { from: (table: string) => {
        const query: any = { select: () => query, eq: () => query, single: async () => ({ data: rows[table] }) };
        return query;
      } };
      const fetcher = vi.fn(async () => new Response("{}"));
      const sendReceipt = loadFunction("verify-payment", admin, fetcher, "sendReceipt");
      await sendReceipt(admin, null, type, "test-order", malicious, "razorpay");
      expect(fetcher).toHaveBeenCalledOnce();
      const html = JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).html;
      expect(html).not.toContain(malicious);
      expect(html).toContain(escapeReceiptHtml(malicious));
      expect(html).not.toContain('onclick="bad');
    });
  }
});
describe("PayPal orders are bound to their buyer", () => {
  const order = "PAYPALORDER123";
  const run = async (row: Row, user: unknown, token?: string) => {
    const { admin } = database([{ razorpay_order_id: order, status: "pending", ...row }]);
    const fetcher = vi.fn(async () => new Response("{}"));
    const verifyPaypal = loadFunction("verify-payment", admin, fetcher, "verifyPaypal");
    const res: Response = await verifyPaypal(admin, user, order, "purchase", token);
    return { status: res.status, captured: fetcher.mock.calls.length > 0 };
  };

  it("rejects a guest order without its claim token", async () => {
    expect(await run({ user_id: null, claim_token: "secret-token" }, null)).toEqual({ status: 404, captured: false });
    expect(await run({ user_id: null, claim_token: "secret-token" }, null, "wrong")).toEqual({ status: 404, captured: false });
  });

  it("rejects an account order from a signed-out or different caller", async () => {
    expect(await run({ user_id: victimId, claim_token: null }, null)).toEqual({ status: 404, captured: false });
    expect(await run({ user_id: victimId, claim_token: null }, { id: otherId })).toEqual({ status: 404, captured: false });
  });

  it("lets the real buyer continue to capture", async () => {
    expect((await run({ user_id: null, claim_token: "secret-token" }, null, "secret-token")).captured).toBe(true);
    expect((await run({ user_id: victimId, claim_token: null }, { id: victimId })).captured).toBe(true);
  });
});

describe("sign-in codes cannot be sent without limit", () => {
  const send = async (rows: Row[], body: Row) => {
    const db = database(rows);
    const fetcher = vi.fn(async () => new Response("{}"));
    const handler = loadFunction("phone-otp-send", db.admin, fetcher);
    const res = await handler(new Request("https://example.invalid", { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, sent: fetcher.mock.calls.length, stored: db.mutations.length };
  };

  it("rejects a malformed recipient before any message is sent", async () => {
    expect(await send([], { recipient: "not-an-email", channel: "email" })).toEqual({ status: 400, sent: 0, stored: 0 });
    expect(await send([], { recipient: "12", channel: "sms" })).toEqual({ status: 400, sent: 0, stored: 0 });
  });

  it("stops sending once the site-wide limit is reached", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: String(i), phone: `+9190000000${String(i).padStart(2, "0")}` }));
    expect(await send(rows, { recipient: "+919812345678", channel: "sms" })).toEqual({ status: 429, sent: 0, stored: 0 });
  });

  it("stops after three codes to the same recipient, without revealing that recipient's activity", async () => {
    const rows = [1, 2, 3].map(i => ({ id: String(i), phone: "+919812345678" }));
    expect(await send(rows, { recipient: "+919812345678", channel: "sms" })).toEqual({ status: 200, sent: 0, stored: 0 });
  });
});
