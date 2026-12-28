import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import ts from "typescript";
import { escapeHtml, postImagePaths } from "@/lib/escapeHtml";

type Row = Record<string, any>;

/** Runs a backend function's real source with stand-ins for its imports. */
function load(name: string, globals: Row) {
  const source = readFileSync(`supabase/functions/${name}/index.ts`, "utf8").replace(/^import[\s\S]*?;\s*$/gm, "");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } })
    .outputText.replace(/export \{\};?/g, "");
  let handler: (req: Request) => Promise<Response> = async () => new Response(null, { status: 500 });
  const serve = (cb: typeof handler) => { handler = cb; };
  const all: Row = {
    Deno: { env: { get: () => "test-only" }, serve }, serve, crypto: webcrypto,
    console: { log() {}, warn() {}, error() {} }, ...globals,
  };
  const names = Object.keys(all);
  new Function(...names, js)(...names.map((n) => all[n]));
  return (req: Request) => handler(req);
}

const post = (body: Row, headers: Row = {}) =>
  new Request("https://example.invalid", { method: "POST", body: JSON.stringify(body), headers });

describe("documents opened in a new window", () => {
  it("encodes a book title so stored markup cannot run in an invoice or certificate", () => {
    const out = escapeHtml(`<img src=x onerror="alert('1')">Gita & Vedas`);
    expect(out).toBe("&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;Gita &amp; Vedas");
  });
});

describe("removing a post", () => {
  it("finds the cover and inline pictures stored for that post, and nothing else", () => {
    const base = "https://backend.example.invalid/storage/v1/object/public";
    const paths = postImagePaths(
      `${base}/post-images/covers/a%20b.png`,
      `<p><img src="${base}/post-images/inline/1.webp?x=1"><img src="${base}/book-covers/keep.png"><img src="https://cdn.example.invalid/x.png"></p>`,
    );
    expect(paths).toEqual(["covers/a b.png", "inline/1.webp"]);
  });
});

describe("sign-in code requests", () => {
  const run = async (alreadySent: number) => {
    const inserts: Row[] = [];
    const client = {
      from(table: string) {
        let recipientOnly = false;
        const q: any = {
          select: () => q, gte: () => q, maybeSingle: async () => ({ data: { provider_name: "resend", config_json: {} }, error: null }),
          eq: (k: string) => { if (k === "phone") recipientOnly = true; return q; },
          insert: async (v: Row) => { inserts.push({ table, ...v }); return { error: null }; },
          then: (ok: (v: unknown) => unknown) => Promise.resolve({ count: recipientOnly ? alreadySent : 0 }).then(ok),
        };
        return q;
      },
    };
    const fetcher = vi.fn(async () => new Response("{}"));
    const handler = load("phone-otp-send", { createClient: () => client, fetch: fetcher, decryptKey: async (v: string) => v });
    const res = await handler(post({ recipient: "reader@example.invalid", channel: "email" }));
    return { res, body: await res.json(), inserts, fetcher };
  };

  it("answers the same way whether or not the recipient is over its limit, and sends nothing when it is", async () => {
    const normal = await run(0);
    const limited = await run(3);
    expect(normal.res.status).toBe(200);
    expect(normal.fetcher).toHaveBeenCalledTimes(1);
    expect(limited.res.status).toBe(200);
    expect(Object.keys(limited.body).sort()).toEqual(Object.keys(normal.body).sort());
    expect(limited.body.success).toBe(true);
    expect(limited.body.challenge_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(limited.inserts).toEqual([]);
    expect(limited.fetcher).not.toHaveBeenCalled();
  });
});

describe("coupon offer emails", () => {
  const run = async (emails: string[]) => {
    const sent: Row[] = [];
    class Resend { emails = { send: async (m: Row) => { sent.push(m); } }; }
    const client = {
      auth: {
        getUser: async () => ({ data: { user: { id: "admin-1" } }, error: null }),
        admin: { listUsers: async () => ({ data: { users: [{ email: "Member@Example.invalid" }] }, error: null }) },
      },
      rpc: async () => ({ data: true }),
      from(table: string) {
        const q: any = {
          select: () => q, not: () => q, order: () => q,
          range: async () => ({ data: table === "purchases" ? [{ guest_email: "guest@example.invalid" }] : [], error: null }),
        };
        return q;
      },
    };
    const handler = load("send-coupon-email", { createClient: () => client, Resend });
    const res = await handler(post(
      { emails, coupon_code: "SAVE10", discount_label: "10%", message: "<script>x</script>" },
      { Authorization: "Bearer token" },
    ));
    return { res, body: await res.json(), sent };
  };

  it("mails only registered members and past customers, and skips strangers", async () => {
    const { res, body, sent } = await run(["member@example.invalid", "guest@example.invalid", "stranger@example.invalid"]);
    expect(res.status).toBe(200);
    expect(sent.map((m) => m.to[0]).sort()).toEqual(["guest@example.invalid", "member@example.invalid"]);
    expect(body.skipped).toBe(1);
    expect(sent[0].html).not.toContain("<script>");
  });

  it("refuses a list made only of strangers", async () => {
    const { res, sent } = await run(["stranger@example.invalid"]);
    expect(res.status).toBe(400);
    expect(sent).toEqual([]);
  });
});
