import { describe, expect, it } from "vitest";

import { MicropageError, planRequiredError } from "../src/client/errors.js";
import { Http, eq, inList, parseRetryAfter } from "../src/client/http.js";
import { publishPost } from "../src/client/posts.js";
import { REMOTE_DEPLOY_TOKEN_HINTS, REMOTE_OAUTH_HINTS } from "../src/hints.js";
import { VERSION } from "../src/version.js";
import { FakeAuth, TEST_CONFIG, createFakeFetch, makeHttp } from "./helpers/fake-fetch.js";

describe("Http request headers", () => {
  it("sends the anon apikey, the user bearer and a versioned user agent", async () => {
    const fake = createFakeFetch({ body: { ok: true } });
    const http = new Http({ config: TEST_CONFIG, auth: new FakeAuth(["user-jwt"]), fetch: fake.fetch });

    await http.invoke("whoami-ish", { a: 1 });

    const [call] = fake.calls;
    expect(call?.method).toBe("POST");
    expect(call?.url).toBe("https://supabase.test/functions/v1/whoami-ish");
    expect(call?.headers.apikey).toBe("anon-key");
    expect(call?.headers.authorization).toBe("Bearer user-jwt");
    expect(call?.headers["user-agent"]).toBe(`micropage-mcp/${VERSION}`);
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.body).toEqual({ a: 1 });
  });

  it("uses the anon key as bearer when auth is off", async () => {
    const fake = createFakeFetch({ body: {} });
    const auth = new FakeAuth(["user-jwt"]);
    await makeHttp(fake, auth).request("POST", "https://supabase.test/functions/v1/x", { auth: false, body: {} });
    expect(fake.calls[0]?.headers.authorization).toBe("Bearer anon-key");
  });
});

describe("Http 401 handling", () => {
  it("refreshes once via the provider and retries with the new token", async () => {
    const fake = createFakeFetch({ status: 401, body: { message: "JWT expired" } }, { body: [{ id: 1 }] });
    const auth = new FakeAuth(["old", "new"]);

    const rows = await makeHttp(fake, auth).select("projects");

    expect(rows).toEqual([{ id: 1 }]);
    expect(auth.refreshCount).toBe(1);
    expect(fake.calls.map((c) => c.headers.authorization)).toEqual(["Bearer old", "Bearer new"]);
  });

  it("gives up after one retry and names the fix", async () => {
    const fake = createFakeFetch({ status: 401 }, { status: 401 });
    const auth = new FakeAuth(["old", "new"]);

    const err = await makeHttp(fake, auth).select("projects").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(MicropageError);
    expect((err as MicropageError).code).toBe("SESSION_EXPIRED");
    expect((err as MicropageError).message).toMatch(/micropage login/);
    expect(fake.calls).toHaveLength(2);
    expect(auth.refreshCount).toBe(1);
  });

  it("words the final 401 for a hosted connection without `micropage login`", async () => {
    for (const hints of [REMOTE_OAUTH_HINTS, REMOTE_DEPLOY_TOKEN_HINTS]) {
      const fake = createFakeFetch({ status: 401 }, { status: 401 });
      const http = new Http({ config: TEST_CONFIG, auth: new FakeAuth(["old", "new"]), fetch: fake.fetch, hints });
      const err = (await http.select("projects").catch((e: unknown) => e)) as MicropageError;
      expect(err.code).toBe("SESSION_EXPIRED");
      expect(err.message).toBe(hints.sessionInvalid);
      expect(err.message).not.toMatch(/micropage login|MICROPAGE_/);
    }
    const head = createFakeFetch({ status: 401 });
    const http = new Http({ config: TEST_CONFIG, auth: new FakeAuth(["only"]), fetch: head.fetch, hints: REMOTE_OAUTH_HINTS });
    await expect(http.count("projects")).rejects.toMatchObject({ message: REMOTE_OAUTH_HINTS.sessionInvalid });
  });

  it("does not retry when the provider has no new token", async () => {
    const fake = createFakeFetch({ status: 401 });
    const auth = new FakeAuth(["only"]);

    await expect(makeHttp(fake, auth).invoke("x")).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    expect(fake.calls).toHaveLength(1);
  });

  it("does not refresh on 401 for anon calls", async () => {
    const fake = createFakeFetch({ status: 401 });
    const auth = new FakeAuth(["a", "b"]);
    await expect(
      makeHttp(fake, auth).request("POST", "https://supabase.test/functions/v1/x", { auth: false }),
    ).rejects.toBeInstanceOf(MicropageError);
    expect(auth.refreshCount).toBe(0);
  });
});

describe("Http errors", () => {
  it("surfaces the server's message with method, path and status", async () => {
    const fake = createFakeFetch({ status: 403, body: { error: "Custom domains need a paid plan" } });
    const err = (await makeHttp(fake).invoke("save-custom-domain", {}).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("HTTP");
    expect(err.status).toBe(403);
    expect(err.message).toBe("POST /functions/v1/save-custom-domain failed (HTTP 403): Custom domains need a paid plan");
  });

  it("maps a plan_required body to PLAN_REQUIRED, keeping status and data", async () => {
    const body = {
      error: "Custom domains require the Pro plan.",
      code: "plan_required",
      required_tier: "pro",
      upgrade_url: "https://micropage.sh/pricing",
    };
    const fake = createFakeFetch({ status: 403, body });
    const err = (await makeHttp(fake).invoke("save-custom-domain", {}).catch((e: unknown) => e)) as MicropageError;
    expect(err).toBeInstanceOf(MicropageError);
    expect(err.code).toBe("PLAN_REQUIRED");
    expect(err.status).toBe(403);
    expect(err.data).toEqual(body);
    expect(err.message).toBe("Custom domains require the Pro plan. Upgrade at https://micropage.sh/pricing.");
  });

  it("maps a 402 plan_required too", async () => {
    const fake = createFakeFetch({ status: 402, body: { error: "Nope", code: "plan_required", required_tier: "pro_plus", upgrade_url: "https://x.test/up" } });
    const err = (await makeHttp(fake).invoke("x").catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("PLAN_REQUIRED");
    expect(err.status).toBe(402);
    expect(err.message).toBe("Nope. Upgrade at https://x.test/up.");
  });

  it("keeps a short plain-text body but not a proxy's HTML page", async () => {
    const plain = createFakeFetch({ status: 500, body: "upstream exploded", headers: { "content-type": "text/plain" } });
    await expect(makeHttp(plain).invoke("x")).rejects.toThrow("POST /functions/v1/x failed (HTTP 500): upstream exploded");

    const html = "<html><head><title>413 Request Entity Too Large</title></head><body>nginx</body></html>";
    for (const headers of [{ "content-type": "text/html" }, { "content-type": "text/plain" }]) {
      const fake = createFakeFetch({ status: 413, body: html, headers });
      const err = (await makeHttp(fake).invoke("x").catch((e: unknown) => e)) as MicropageError;
      expect(err.message).toBe("POST /functions/v1/x failed (HTTP 413): HTTP 413");
      expect(err.data).toBe(html);
    }
  });

  it("carries a 429's Retry-After as retryAfterSeconds, and only for 429", async () => {
    const limited = createFakeFetch({ status: 429, body: { error: "Slow down." }, headers: { "Retry-After": "7" } });
    const err = (await makeHttp(limited).invoke("x").catch((e: unknown) => e)) as MicropageError;
    expect(err).toMatchObject({ code: "HTTP", status: 429, retryAfterSeconds: 7 });
    expect(err.message).toBe("POST /functions/v1/x failed (HTTP 429): Slow down.");

    const unavailable = createFakeFetch({ status: 503, body: { error: "Down." }, headers: { "Retry-After": "7" } });
    const err503 = (await makeHttp(unavailable).invoke("x").catch((e: unknown) => e)) as MicropageError;
    expect(err503.retryAfterSeconds).toBeUndefined();
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    const now = Date.parse("2026-11-29T12:00:00Z");
    expect(parseRetryAfter("30", now)).toBe(30);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
    expect(parseRetryAfter("Sun, 29 Nov 2026 12:00:09 GMT", now)).toBe(9);
    expect(parseRetryAfter("Sun, 29 Nov 2026 11:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter("", now)).toBeUndefined();
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter("-5", now)).toBeUndefined();
  });

  it("leaves a bare 403 as HTTP", async () => {
    const fake = createFakeFetch({ status: 403, body: { error: "Forbidden", code: "something_else" } });
    await expect(makeHttp(fake).invoke("x")).rejects.toMatchObject({ code: "HTTP", status: 403 });
  });

  it("maps a timeout to a TIMEOUT error", async () => {
    const http = new Http({
      config: TEST_CONFIG,
      auth: new FakeAuth(),
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    });
    await expect(http.invoke("slow")).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("maps a thrown fetch to a NETWORK error", async () => {
    const http = new Http({
      config: TEST_CONFIG,
      auth: new FakeAuth(),
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(http.invoke("x")).rejects.toMatchObject({ code: "NETWORK" });
  });
});

describe("Http PostgREST helpers", () => {
  it("builds select URLs with filters, order and limit", async () => {
    const fake = createFakeFetch({ body: [] });
    await makeHttp(fake).select("builds", {
      select: "id,status",
      filters: { project_id: eq(7), status: inList(["draft", "failed"]) },
      order: "created_at.desc",
      limit: 5,
    });
    const url = new URL(fake.calls[0]!.url);
    expect(url.pathname).toBe("/rest/v1/builds");
    expect(url.searchParams.get("select")).toBe("id,status");
    expect(url.searchParams.get("project_id")).toBe("eq.7");
    expect(url.searchParams.get("status")).toBe("in.(draft,failed)");
    expect(url.searchParams.get("order")).toBe("created_at.desc");
    expect(url.searchParams.get("limit")).toBe("5");
  });

  it("asks for the representation on insert and patch", async () => {
    const fake = createFakeFetch({ status: 201, body: [{ id: 9 }] }, { body: [{ id: 9 }] });
    const http = makeHttp(fake);
    await http.insert("builds", { status: "draft" });
    await http.patch("builds", { id: eq(9) }, { json_content: {} });
    expect(fake.calls[0]?.headers.prefer).toBe("return=representation");
    expect(fake.calls[1]?.method).toBe("PATCH");
    expect(new URL(fake.calls[1]!.url).searchParams.get("id")).toBe("eq.9");
  });

  it("refuses an unfiltered patch without calling the network", async () => {
    const fake = createFakeFetch();
    await expect(makeHttp(fake).patch("builds", {}, { status: "x" })).rejects.toBeInstanceOf(MicropageError);
    expect(fake.calls).toHaveLength(0);
  });

  it("encodes invokeGet params into the query string", async () => {
    const fake = createFakeFetch({ body: {} });
    await makeHttp(fake).invokeGet("get-file-url", { project_id: "7", filename: "a b.png" });
    const url = new URL(fake.calls[0]!.url);
    expect(fake.calls[0]?.method).toBe("GET");
    expect(url.searchParams.get("filename")).toBe("a b.png");
  });
});

describe("Http.count", () => {
  it("sends HEAD with Prefer: count=exact and reads the total from Content-Range", async () => {
    const fake = createFakeFetch({ headers: { "content-range": "0-999/3573" } });
    const n = await makeHttp(fake).count("newsletter_subscribers", { form_id: eq("f1"), unsubscribed_at: "is.null" });
    expect(n).toBe(3573);
    const [call] = fake.calls;
    expect(call?.method).toBe("HEAD");
    expect(call?.headers.prefer).toBe("count=exact");
    expect(call?.headers.authorization).toBe("Bearer token-1");
    const q = new URL(call!.url).searchParams;
    expect(q.get("form_id")).toBe("eq.f1");
    expect(q.get("unsubscribed_at")).toBe("is.null");
  });

  it("reads an empty result's */0", async () => {
    expect(await makeHttp(createFakeFetch({ headers: { "content-range": "*/0" } })).count("forms")).toBe(0);
  });

  it("retries once after a 401 like every other request", async () => {
    const fake = createFakeFetch({ status: 401 }, { headers: { "content-range": "*/7" } });
    expect(await makeHttp(fake, new FakeAuth(["old", "new"])).count("forms")).toBe(7);
    expect(fake.calls.map((c) => c.headers.authorization)).toEqual(["Bearer old", "Bearer new"]);
  });

  it("fails loudly without a Content-Range rather than guessing", async () => {
    const err = await makeHttp(createFakeFetch({ body: [] })).count("forms").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MicropageError);
    expect((err as MicropageError).message).toMatch(/no row count/);
  });

  it("reports HTTP errors", async () => {
    const err = await makeHttp(createFakeFetch({ status: 500, body: { message: "boom" } })).count("forms").catch((e: unknown) => e);
    expect((err as MicropageError).status).toBe(500);
  });
});

describe("planRequiredError", () => {
  it("is null for bodies without code plan_required", () => {
    expect(planRequiredError(null)).toBeNull();
    expect(planRequiredError("plan_required")).toBeNull();
    expect(planRequiredError({ error: "x" })).toBeNull();
  });

  it("falls back to the tier and the pricing page when the body is sparse", () => {
    expect(planRequiredError({ code: "plan_required", required_tier: "pro_plus" })?.message).toBe(
      "This needs the Pro+ plan. Upgrade at https://micropage.sh/pricing.",
    );
    expect(planRequiredError({ code: "plan_required" })?.message).toBe(
      "This needs a higher micropage plan. Upgrade at https://micropage.sh/pricing.",
    );
  });
});

describe("publishPost plan refusals", () => {
  it("reports plan_required as PLAN_REQUIRED with the post-state note", async () => {
    const fake = createFakeFetch({
      status: 402,
      body: { error: "Newsletter sends require a Pro plan.", code: "plan_required", required_tier: "pro", upgrade_url: "https://micropage.sh/pricing" },
    });
    const err = (await publishPost(makeHttp(fake), 7, "hello").catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("PLAN_REQUIRED");
    expect(err.status).toBe(402);
    expect(err.message).toMatch(/Newsletter sends require a Pro plan\. Upgrade at https:\/\/micropage\.sh\/pricing\./);
    expect(err.message).toMatch(/check with list_posts/);
  });

  it("keeps PLAN_LIMIT for a bare 402 (monthly send limit)", async () => {
    const fake = createFakeFetch({ status: 402, body: { error: "Monthly newsletter send limit of 1000 reached for your plan." } });
    await expect(publishPost(makeHttp(fake), 7, "hello")).rejects.toMatchObject({ code: "PLAN_LIMIT", status: 402 });
  });
});

describe("plan refusals on a hosted connection", () => {
  const BODY = {
    error: "Newsletter sends require a Pro plan. Upgrade at /pricing.",
    code: "plan_required",
    required_tier: "pro",
    upgrade_url: "https://micropage.sh/pricing",
  };

  it.each([
    ["OAuth", REMOTE_OAUTH_HINTS],
    ["deploy token", REMOTE_DEPLOY_TOKEN_HINTS],
  ])("%s: planRequiredError keeps the reason and drops every upgrade link", (_mode, hints) => {
    expect(planRequiredError(BODY, {}, hints)?.message).toBe("Newsletter sends require a Pro plan.");
    expect(planRequiredError({ code: "plan_required", required_tier: "pro_plus" }, {}, hints)?.message).toBe("This needs the Pro+ plan.");
    expect(planRequiredError({ code: "plan_required", error: "Nope" }, {}, hints)?.message).toBe("Nope.");
  });

  it.each([
    ["OAuth", REMOTE_OAUTH_HINTS],
    ["deploy token", REMOTE_DEPLOY_TOKEN_HINTS],
  ])("%s: Http and publishPost carry the hosted wording", async (_mode, hints) => {
    const http = new Http({ config: TEST_CONFIG, auth: new FakeAuth(), fetch: createFakeFetch({ status: 403, body: BODY }).fetch, hints });
    const err = (await http.request("GET", `${TEST_CONFIG.supabaseUrl}/rest/v1/x`).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("PLAN_REQUIRED");
    expect(err.message).toBe("Newsletter sends require a Pro plan.");

    const planHttp = new Http({ config: TEST_CONFIG, auth: new FakeAuth(), fetch: createFakeFetch({ status: 402, body: BODY }).fetch, hints });
    const plan = (await publishPost(planHttp, 7, "hello", hints).catch((e: unknown) => e)) as MicropageError;
    expect(plan.code).toBe("PLAN_REQUIRED");
    expect(plan.message).toMatch(/^micropage refused to send this post: Newsletter sends require a Pro plan\. Tell the user\./);
    expect(plan.message).not.toMatch(/upgrade|pricing/i);

    const limitHttp = new Http({
      config: TEST_CONFIG,
      auth: new FakeAuth(),
      fetch: createFakeFetch({ status: 402, body: { error: "Monthly newsletter send limit of 1000 reached for your plan." } }).fetch,
      hints,
    });
    const limit = (await publishPost(limitHttp, 7, "hello", hints).catch((e: unknown) => e)) as MicropageError;
    expect(limit.code).toBe("PLAN_LIMIT");
    expect(limit.message).toContain("count against a monthly recipient limit; tell the user. No email went out");
    expect(limit.message).not.toMatch(/upgrade|pricing/i);
  });
});

describe("planRequiredError message", () => {
  it("drops a relative upgrade hint written for the editor", async () => {
    const { planRequiredError } = await import("../src/client/errors.js");
    const err = planRequiredError({
      error: "Newsletter sends require a Pro plan. Upgrade at /pricing.",
      code: "plan_required",
      required_tier: "pro",
      upgrade_url: "https://micropage.sh/pricing",
    });
    expect(err?.message).toBe("Newsletter sends require a Pro plan. Upgrade at https://micropage.sh/pricing.");
  });
});
