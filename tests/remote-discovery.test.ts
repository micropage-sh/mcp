import { readFileSync } from "node:fs";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createWorker, type RemoteWorker } from "../src/remote/app.js";
import type { Env, RateLimiter } from "../src/remote/config.js";
import { discoveryDeps } from "../src/remote/deps.js";
import { SERVER_ICONS, SERVER_NAME, createServer } from "../src/server.js";
import { makeJwt } from "./helpers/session.js";

// A request without an Authorization header may list what the server offers
// (initialize, tools/list, ...) and nothing else; every other bare request
// gets exactly the 401 challenge a token-less request always got.

const SUPABASE = "https://sb.example.test";
const RESOURCE = "https://mcp.example.test/mcp";
const PRM_URL = "https://mcp.example.test/.well-known/oauth-protected-resource/mcp";
const CLIENT_ID = "c0ffee00-0000-4000-8000-000000000001";

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const TOOLS_LIST = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const TOOL_CALL = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_projects", arguments: {} } };
const LEGACY_HEADERS = { "mcp-protocol-version": "2025-06-18" };

let calls: string[];
let logs: string[];
let worker: RemoteWorker;
let client: Client | undefined;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function route(input: string, init: RequestInit = {}): Promise<Response> {
  calls.push(`${init.method ?? "GET"} ${input}`);
  const url = new URL(input);
  const bearer = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
  const sub = (JSON.parse(Buffer.from(bearer.split(".")[1] ?? "", "base64url").toString() || "{}") as { sub?: string }).sub;
  if (url.pathname === "/auth/v1/user" && sub === "user-a") return json({ id: sub, email: `${sub}@example.com` });
  if (url.pathname === "/auth/v1/user") return json({ code: 403, msg: "invalid claim: session not found" }, 403);
  if (url.pathname === "/rest/v1/mcp_connection_permissions") return json([]);
  if (url.pathname === "/rest/v1/customers") return json([{ plan_tier: "pro" }]);
  if (url.pathname === "/rest/v1/projects") return json([]);
  throw new Error(`unexpected ${init.method ?? "GET"} ${input}`);
}

function env(overrides: Partial<Env> = {}): Env {
  return { RESOURCE_URL: RESOURCE, SUPABASE_URL: SUPABASE, SUPABASE_ANON_KEY: "anon-key", MCP_CONFIRM_KEY: "confirm-key-".repeat(4), ...overrides };
}

const oauthToken = (sub: string) => makeJwt({ sub, email: `${sub}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600, client_id: CLIENT_ID });

const call = (init: RequestInit, e: Env = env()) => worker.fetch(new Request(RESOURCE, init), e);

const rpc = (authorization: string | null, body: unknown, headers: Record<string, string> = {}, e: Env = env()) =>
  call(
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authorization !== null ? { authorization } : {}),
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    e,
  );

/** The JSON-RPC message(s) in a response, whether it came as JSON or as an SSE stream. */
async function messages(res: Response): Promise<Array<Record<string, unknown>>> {
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    return text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5)) as Record<string, unknown>);
  }
  const parsed = JSON.parse(text) as Record<string, unknown> | Array<Record<string, unknown>>;
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function expectChallenge(res: Response): Promise<void> {
  expect(res.status).toBe(401);
  const challenge = res.headers.get("www-authenticate") ?? "";
  expect(challenge).toMatch(/^Bearer /);
  expect(challenge).toContain(`resource_metadata="${PRM_URL}"`);
  await res.text();
}

async function connect(token: string | null): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: (url, init) => worker.fetch(new Request(url, init), env()),
    ...(token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {}),
  });
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

const entries = () => logs.map((l) => JSON.parse(l) as Record<string, unknown>);

beforeEach(() => {
  calls = [];
  logs = [];
  worker = createWorker({ fetch: route, lookupHost: async () => [], log: (line) => logs.push(line) });
});
afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("unauthenticated discovery", () => {
  it("answers initialize with 200 and serverInfo, icons included, without asking Supabase", async () => {
    const res = await rpc(null, INIT);
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const [msg] = await messages(res);
    const result = msg!.result as { serverInfo: { name: string; icons?: unknown } };
    expect(result.serverInfo.name).toBe(SERVER_NAME);
    expect(result.serverInfo.icons).toEqual(SERVER_ICONS);
    expect(calls).toEqual([]);
  });

  it("answers tools/list with 200 and the tool names", async () => {
    const res = await rpc(null, TOOLS_LIST, LEGACY_HEADERS);
    expect(res.status).toBe(200);
    const [msg] = await messages(res);
    const names = (msg!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toContain("list_projects");
    expect(names).toContain("publish_build");
    expect(calls).toEqual([]);
  });

  it("acknowledges notifications/initialized and answers ping, prompts/list and resources/list", async () => {
    expect((await rpc(null, INITIALIZED, LEGACY_HEADERS)).status).toBe(202);
    for (const method of ["ping", "prompts/list", "resources/list", "resources/templates/list"]) {
      const res = await rpc(null, { jsonrpc: "2.0", id: 9, method }, LEGACY_HEADERS);
      expect(res.status, method).toBe(200);
      const [msg] = await messages(res);
      expect(msg!.error, method).toBeUndefined();
    }
    expect(calls).toEqual([]);
  });

  it("serves an SDK client's connect and listTools without a token", async () => {
    const c = await connect(null);
    const { tools } = await c.listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(c.getServerVersion()?.name).toBe(SERVER_NAME);
    expect(calls).toEqual([]);
  });

  it("lists exactly what a newly connected OAuth user sees: no delete, send or submission extras", async () => {
    const anonymous = await connect(null);
    const bare = (await anonymous.listTools()).tools;
    await anonymous.close();
    const authed = await connect(oauthToken("user-a"));
    const signedIn = (await authed.listTools()).tools;
    expect(bare).toEqual(signedIn);
    const names = bare.map((t) => t.name);
    expect(names).not.toContain("delete_project");
    expect(names).not.toContain("list_submissions");
    expect(JSON.stringify(bare.find((t) => t.name === "upload_asset")!.inputSchema)).not.toContain('"path"');
  });

  it("logs the request with auth none and the method, and no error", async () => {
    await (await rpc(null, TOOLS_LIST, LEGACY_HEADERS)).text();
    expect(entries().at(-1)).toMatchObject({ event: "request", route: "mcp", method: "tools/list", status: 200, auth: "none" });
    expect(entries().at(-1)!.error_code).toBeUndefined();
  });

  it("keeps the Origin check and CORS", async () => {
    expect((await rpc(null, INIT, { origin: "https://evil.example" })).status).toBe(403);
    const allowed = await rpc(null, INIT, { origin: "https://claude.ai" }, env({ ALLOWED_ORIGINS: "claude.ai" }));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://claude.ai");
  });

  it("is not rate-limited, and a refused bare call is not counted", async () => {
    const keys: string[] = [];
    const limiter: RateLimiter = { limit: async ({ key }) => (keys.push(key), { success: false }) };
    const e = env({ IP_LIMITER: limiter });
    const ip = { "cf-connecting-ip": "203.0.113.9" };
    expect((await rpc(null, INIT, ip, e)).status).toBe(200);
    await expectChallenge(await rpc(null, TOOL_CALL, ip, e));
    expect(keys).toEqual([]);
  });
});

describe("everything else without a token gets the 401 challenge", () => {
  it("tools/call", async () => {
    await expectChallenge(await rpc(null, TOOL_CALL, LEGACY_HEADERS));
    expect(calls).toEqual([]);
    expect(entries().at(-1)).toMatchObject({ status: 401, method: "tools/call", tool: "list_projects" });
    expect(entries().at(-1)!.auth).toBeUndefined();
  });

  it("a batch with any non-discovery member", async () => {
    await expectChallenge(await rpc(null, [TOOLS_LIST, TOOL_CALL], LEGACY_HEADERS));
    await expectChallenge(await rpc(null, [INIT, { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "micropage://x" } }]));
    await expectChallenge(await rpc(null, [], LEGACY_HEADERS));
  });

  it("methods outside the allowlist, responses, and unparseable or oversized bodies", async () => {
    for (const body of [
      { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "micropage://reference" } },
      { jsonrpc: "2.0", id: 6, method: "prompts/get", params: { name: "x" } },
      { jsonrpc: "2.0", id: 7, method: "subscriptions/listen", params: {} },
      { jsonrpc: "2.0", id: 8, result: {} },
      { jsonrpc: "2.0", id: 9 },
      "null",
      "{not json",
      "",
      { ...INIT, pad: "x".repeat(70 * 1024) },
    ]) {
      await expectChallenge(await rpc(null, body, LEGACY_HEADERS));
    }
    expect(calls).toEqual([]);
  });

  it("a discovery body that is not sent as JSON", async () => {
    await expectChallenge(await call({ method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(INIT) }));
  });

  it("GET (the SSE stream) and DELETE (session end)", async () => {
    for (const method of ["GET", "DELETE"]) {
      await expectChallenge(await call({ method, headers: { accept: "text/event-stream" } }));
    }
  });

  it("an SDK client's tool call after an unauthenticated connect", async () => {
    const c = await connect(null);
    await expect(c.callTool({ name: "list_projects", arguments: {} })).rejects.toThrow(/Missing Authorization header/);
  });

  it("an SDK client with an auth provider is sent to sign in by the first 401, then retries with the token", async () => {
    let token: string | undefined;
    const challenges: string[] = [];
    const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
      fetch: (url, init) => worker.fetch(new Request(url, init), env()),
      authProvider: {
        token: async () => token,
        onUnauthorized: async ({ response }) => {
          challenges.push(response.headers.get("www-authenticate") ?? "");
          token = oauthToken("user-a");
        },
      },
    });
    client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(transport);
    const result = await client.callTool({ name: "list_projects", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(challenges.length).toBeGreaterThan(0);
    expect(challenges[0]).toContain(`resource_metadata="${PRM_URL}"`);
  });
});

describe("a request with an Authorization header keeps the token path", () => {
  it("refuses a bad bearer on initialize and tools/list", async () => {
    await expectChallenge(await rpc("Bearer not-a-valid-token", INIT));
    await expectChallenge(await rpc("Bearer not-a-valid-token", TOOLS_LIST, LEGACY_HEADERS));
    expect(entries().at(-1)).toMatchObject({ status: 401, error_code: "invalid_token" });
  });

  it("refuses a revoked token on initialize", async () => {
    await expectChallenge(await rpc(`Bearer ${oauthToken("user-b")}`, INIT));
  });

  it("refuses an empty or non-Bearer Authorization header instead of treating it as absent", async () => {
    for (const authorization of ["", "   ", "Basic dXNlcjpwYXNz"]) {
      const res = await rpc(authorization, INIT);
      expect(res.status, JSON.stringify(authorization)).toBe(401);
      await res.text();
    }
  });

  it("serves initialize and tool calls for a valid token as before, logged as oauth", async () => {
    const res = await rpc(`Bearer ${oauthToken("user-a")}`, INIT);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"serverInfo"');
    const c = await connect(oauthToken("user-a"));
    const result = await c.callTool({ name: "list_projects", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(entries().some((e) => e.method === "tools/call" && e.auth === "oauth" && e.status === 200)).toBe(true);
  });
});

describe("discoveryDeps", () => {
  it("builds a server whose tool handlers cannot reach the network or a user", async () => {
    const server = createServer({ era: "legacy" } as Parameters<typeof createServer>[0], discoveryDeps(env()));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    for (const name of ["list_projects", "whoami"]) {
      const res = await client.callTool({ name, arguments: {} });
      expect(res.isError, name).toBe(true);
      expect(JSON.stringify(res.content), name).toMatch(/unauthenticated discovery request/);
    }
    expect(calls).toEqual([]);
  });
});

describe("server.json", () => {
  it("lists the same icons the server reports in initialize", () => {
    const srv = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8")) as { icons?: unknown };
    expect(srv.icons).toEqual(SERVER_ICONS);
    for (const icon of SERVER_ICONS) expect(icon.src).toMatch(/^https:\/\//);
  });
});
