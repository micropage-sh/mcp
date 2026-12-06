import { beforeEach, describe, expect, it } from "vitest";

import { parseBuildRef, resetOwnLeftovers, saveDraft, type SaveDraftInput } from "../src/client/builds.js";
import { formatDeployEvent, pollDeployStatus, type Clock } from "../src/client/deploy-events.js";
import { MicropageError } from "../src/client/errors.js";
import {
  MAX_SOURCE_BYTES,
  checkPageSource,
  collectParseIssues,
  concatPages,
  concatPagesWithMap,
  injectLlmsTxt,
  mapDiagnostics,
  mapLine,
  normalizeLlmsTxt,
  parsePageSource,
  type PageFile,
} from "../src/client/pages.js";
import { createFakeFetch, makeHttp, type RecordedCall } from "./helpers/fake-fetch.js";

describe("concatPages", () => {
  it("puts landing.page first, sorts the rest by name, trims, skips empty extras, joins with a blank line", () => {
    expect(
      concatPages([
        { name: "zeta.page", content: "Z\n" },
        { name: "Beta.page", content: "B" },
        { name: "landing.page", content: "\n\nL\n\n" },
        { name: "alpha.page", content: "A" },
        { name: "blank.page", content: " \n " },
      ]),
    ).toBe("L\n\nB\n\nA\n\nZ");
  });

  it("works without a landing.page", () => {
    expect(concatPages([{ name: "b.page", content: "B" }, { name: "a.page", content: "A" }])).toBe("A\n\nB");
  });

  it("rejects bad names, duplicates, all-empty and oversized input", () => {
    expect(() => concatPages([])).toThrow(/at least one page/);
    expect(() => concatPages([{ name: "index.html", content: "x" }])).toThrow(/not valid/);
    expect(() => concatPages([{ name: "dir/a.page", content: "x" }])).toThrow(/not valid/);
    expect(() => concatPages([{ name: ".page", content: "x" }])).toThrow(/not valid/);
    expect(() => concatPages([{ name: "a.page", content: "x" }, { name: "a.page", content: "y" }])).toThrow(/twice/);
    expect(() => concatPages([{ name: "a.page", content: " " }])).toThrow(/empty/);
    expect(() => concatPages([{ name: "a.page", content: "x".repeat(MAX_SOURCE_BYTES + 1) }])).toThrow(/limit/);
  });
});

/** Every merged line maps back to the same text in its file; separators map to null. */
function expectRoundTrip(pages: PageFile[]): void {
  const { text, map } = concatPagesWithMap(pages);
  expect(text).toBe(concatPages(pages));
  const merged = text.split("\n");
  const byName = new Map(pages.map((p) => [p.name, p.content.split("\n")]));
  merged.forEach((line, i) => {
    const at = mapLine(map, i + 1);
    if (at === null) {
      expect(line, `merged line ${i + 1}`).toBe("");
      return;
    }
    const fileLines = byName.get(at.file)!;
    expect(fileLines[at.line - 1]!.trim(), `merged line ${i + 1} -> ${at.file}:${at.line}`).toBe(line.trim());
  });
  expect(mapLine(map, merged.length + 1)).toBeNull();
  expect(mapLine(map, 0)).toBeNull();
}

describe("concatPagesWithMap", () => {
  it("maps merged lines to file lines, mirroring the CLI's merge", () => {
    const pages = [
      { name: "zeta.page", content: "Z1\nZ2\n" },
      { name: "landing.page", content: "\n\nL1\nL2\n\n" },
      { name: "about.page", content: "\n\n\nA1\n\nA3" },
      { name: "blank.page", content: " \n " },
    ];
    const { text, map } = concatPagesWithMap(pages);
    expect(text).toBe("L1\nL2\n\nA1\n\nA3\n\nZ1\nZ2");
    expect(map.files).toEqual([
      { name: "landing.page", startLine: 1, lineCount: 2, leadingLines: 2 },
      { name: "about.page", startLine: 4, lineCount: 3, leadingLines: 3 },
      { name: "zeta.page", startLine: 8, lineCount: 2, leadingLines: 0 },
    ]);
    expect(mapLine(map, 1)).toEqual({ file: "landing.page", line: 3 });
    expect(mapLine(map, 3)).toBeNull();
    expect(mapLine(map, 4)).toEqual({ file: "about.page", line: 4 });
    expect(mapLine(map, 6)).toEqual({ file: "about.page", line: 6 });
    expect(mapLine(map, 9)).toEqual({ file: "zeta.page", line: 2 });
    expectRoundTrip(pages);
  });

  it("keeps an empty landing.page as one line and skips other empty files", () => {
    const pages = [
      { name: "landing.page", content: "  \n\n" },
      { name: "a.page", content: "\n" },
      { name: "b.page", content: "B" },
    ];
    const { text, map } = concatPagesWithMap(pages);
    expect(text).toBe("\n\nB");
    expect(map.files).toEqual([
      { name: "landing.page", startLine: 1, lineCount: 1, leadingLines: 0 },
      { name: "b.page", startLine: 3, lineCount: 1, leadingLines: 0 },
    ]);
    expect(mapLine(map, 2)).toBeNull();
    expect(mapLine(map, 3)).toEqual({ file: "b.page", line: 1 });
  });

  it("counts a BOM and CRLF leading lines like the trim does", () => {
    const pages = [
      { name: "landing.page", content: "\uFEFF\r\n\r\n[site]\r\ntitle: A\r\n" },
      { name: "x.page", content: "\r\n[X -> /x]\r\n/// section\r\np: x\r\n" },
    ];
    const { map } = concatPagesWithMap(pages);
    expect(mapLine(map, 1)).toEqual({ file: "landing.page", line: 3 });
    expect(mapLine(map, 2)).toEqual({ file: "landing.page", line: 4 });
    expect(mapLine(map, 3)).toBeNull();
    expect(mapLine(map, 4)).toEqual({ file: "x.page", line: 2 });
    expect(mapLine(map, 6)).toEqual({ file: "x.page", line: 4 });
    expectRoundTrip(pages);
  });

  it("validates exactly like concatPages", () => {
    expect(() => concatPagesWithMap([])).toThrow(/at least one page/);
    expect(() => concatPagesWithMap([{ name: "../a.page", content: "x" }])).toThrow(/not valid/);
    expect(() => concatPagesWithMap([{ name: "a.page", content: "\n " }])).toThrow(/empty/);
  });
});

describe("mapDiagnostics", () => {
  const { map } = concatPagesWithMap([
    { name: "landing.page", content: "\n[Home -> /]\n/// section\nimg: <- a.png" },
    { name: "b.page", content: "[B -> /b]\n/// section\nbuton: Go -> /x" },
  ]);

  it("maps lines and fixes to files, keeping column, code and message", () => {
    expect(
      mapDiagnostics(
        [
          { line: 3, column: 1, severity: "warning", code: "missing-alt", message: "Image has no alt text" },
          { line: 7, column: 1, severity: "hint", code: "unknown-tag", message: "Did you mean button:?", fix: { line: 7, replace: "button: Go -> /x" } },
          { severity: "hint", code: "too-many-diagnostics", message: "3 more not shown" },
        ],
        map,
      ),
    ).toEqual([
      { file: "landing.page", line: 4, column: 1, severity: "warning", code: "missing-alt", message: "Image has no alt text" },
      {
        file: "b.page",
        line: 3,
        column: 1,
        severity: "hint",
        code: "unknown-tag",
        message: "Did you mean button:?",
        fix: { file: "b.page", line: 3, replace: "button: Go -> /x" },
      },
      { severity: "hint", code: "too-many-diagnostics", message: "3 more not shown" },
    ]);
  });

  it("reads unknown severities as hints, keeps merged lines it cannot map, drops unmappable fixes and drops malformed entries", () => {
    expect(
      mapDiagnostics(
        [
          { line: 4, severity: "fatal", code: "x", message: "on the separator" },
          { line: 99, column: 2, severity: "error", code: "y", message: "past the end", fix: { line: 99, replace: "z" } },
          { line: 0, column: 3, severity: "error", code: "z", message: "bad line" },
          { severity: "error", code: "f", message: "bad fix", fix: { line: 1, replace: "a\nb" } },
          { severity: "error", message: "no code" },
          null,
          "text",
          [],
        ],
        map,
      ),
    ).toEqual([
      { line: 4, severity: "hint", code: "x", message: "on the separator" },
      { line: 99, column: 2, severity: "error", code: "y", message: "past the end" },
      { severity: "error", code: "z", message: "bad line" },
      { severity: "error", code: "f", message: "bad fix" },
    ]);
  });

  it("caps at 51 entries and clips long messages", () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ severity: "warning", code: "c", message: `m${i}` }));
    expect(mapDiagnostics(many, map)).toHaveLength(51);
    expect(mapDiagnostics([{ severity: "warning", code: "c", message: "x".repeat(1000) }], map)[0]!.message).toHaveLength(300);
  });
});

describe("parsePageSource", () => {
  const config = { buildCompilerUrl: "https://bc.test/" };

  it("asks for diagnostics and detaches them from the build JSON", async () => {
    const fake = createFakeFetch();
    fake.push({ body: { site: {}, pages: [], manifest: {}, diagnostics: [{ severity: "hint", code: "c", message: "m" }] } });
    const res = await parsePageSource(makeHttp(fake), config, { text: "x", projectId: 7, buildId: 30 });
    expect(fake.calls[0]!.url).toBe("https://bc.test/parse");
    expect(fake.calls[0]!.body).toEqual({ text: "x", project_id: 7, build_id: 30, version: "2", diagnostics: true });
    expect(res).toEqual({ json: { site: {}, pages: [], manifest: {} }, diagnostics: [{ severity: "hint", code: "c", message: "m" }] });
  });

  it("returns null diagnostics when an older compiler sends none, or sends something else", async () => {
    const fake = createFakeFetch();
    fake.push({ body: { site: {}, pages: [] } });
    fake.push({ body: { site: {}, pages: [], diagnostics: "nope" } });
    const http = makeHttp(fake);
    expect(await parsePageSource(http, config, { text: "x", projectId: 7, buildId: null })).toEqual({ json: { site: {}, pages: [] }, diagnostics: null });
    expect(await parsePageSource(http, config, { text: "x", projectId: 7, buildId: null })).toEqual({ json: { site: {}, pages: [] }, diagnostics: null });
  });
});

describe("compiler failures", () => {
  const config = { buildCompilerUrl: "https://bc.test" };
  const html = "<html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body><center><h1>413 Request Entity Too Large</h1></center></body>\r\n</html>";

  const fail = async (
    call: "parse" | "check",
    response: { status: number; body?: unknown; headers?: Record<string, string> },
  ): Promise<MicropageError> => {
    const http = makeHttp(createFakeFetch(response));
    const err = await (call === "parse"
      ? parsePageSource(http, config, { text: "x", projectId: 7, buildId: null })
      : checkPageSource(http, config, { text: "x", projectId: 7 })
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MicropageError);
    return err as MicropageError;
  };

  for (const call of ["parse", "check"] as const) {
    const code = call === "parse" ? "PARSE_FAILED" : "CHECK_FAILED";

    it(`${call}: 429 says rate limited with the Retry-After wait and no markup advice`, async () => {
      const err = await fail(call, {
        status: 429,
        body: { error: "Too many requests. Try again in 12 seconds." },
        headers: { "Retry-After": "12" },
      });
      expect(err.code).toBe(code);
      expect(err.status).toBe(429);
      expect(err.retryAfterSeconds).toBe(12);
      expect(err.message).toBe(
        "The build compiler is rate limiting this account (HTTP 429). Retry after 12 seconds; the markup is not the problem. Nothing was saved.",
      );
    });

    it(`${call}: 429 without Retry-After still says to wait and retry`, async () => {
      const err = await fail(call, { status: 429, body: { error: "Too many requests." } });
      expect(err.retryAfterSeconds).toBeUndefined();
      expect(err.message).toMatch(/rate limiting this account \(HTTP 429\)\. Wait a minute, then retry;/);
      expect(err.message).not.toMatch(/get_markup_reference/);
    });

    it(`${call}: 503 (JSON or proxy HTML) says temporarily unavailable, retry, no markup advice`, async () => {
      for (const response of [
        { status: 503, body: { error: "Could not build the page right now. Try again." } },
        { status: 502, body: "<html><body>502 Bad Gateway</body></html>", headers: { "content-type": "text/html" } },
      ]) {
        const err = await fail(call, response);
        expect(err.code).toBe(code);
        expect(err.message).toBe(
          `The build compiler is temporarily unavailable (HTTP ${response.status}). Retry shortly; the markup is not the problem. Nothing was saved.`,
        );
      }
    });

    it(`${call}: 413 shows the compiler's sentence and says to shorten, not to check the markup`, async () => {
      const err = await fail(call, { status: 413, body: { error: "This page is too large. The limit is 512 KB." } });
      expect(err.code).toBe(code);
      expect(err.message).toBe(
        "The build compiler refused the source as too large: POST /parse failed (HTTP 413): This page is too large. The limit is 512 KB. The limit applies to all pages merged together; shorten the pages. Nothing was saved.".replace(
          "/parse",
          `/${call}`,
        ),
      );
    });

    it(`${call}: an nginx HTML 413 is not dumped into the message`, async () => {
      const err = await fail(call, { status: 413, body: html, headers: { "content-type": "text/html" } });
      expect(err.message).not.toMatch(/<|html|center/i);
      expect(err.message).toMatch(/too large: POST \/\w+ failed \(HTTP 413\): HTTP 413\. The limit applies/);
    });
  }

  it("parse: a 422 limit or markup failure keeps the markup advice", async () => {
    const err = await fail("parse", { status: 422, body: { error: "Too many forms on this page. The limit is 20 per page." } });
    expect(err.code).toBe("PARSE_FAILED");
    expect(err.message).toBe(
      "The build compiler could not parse the source: POST /parse failed (HTTP 422): Too many forms on this page. The limit is 20 per page. Check the markup against get_markup_reference. Nothing was saved.",
    );
  });

  it("check: a 422 shows the compiler's sentence", async () => {
    const err = await fail("check", { status: 422, body: { error: "Too many images on this site. The limit is 500." } });
    expect(err.message).toBe(
      "The build compiler could not check the source: POST /check failed (HTTP 422): Too many images on this site. The limit is 500. Nothing was saved.",
    );
  });
});

describe("llms_txt and parse issues", () => {
  it("normalizes llms_txt like the CLI and injects it into site", () => {
    expect(normalizeLlmsTxt("  ")).toBeNull();
    expect(normalizeLlmsTxt("# A\n\n")).toBe("# A\n");
    expect(injectLlmsTxt({ pages: [] }, "x")).toEqual({ pages: [], site: { llms_txt: "x" } });
    expect(injectLlmsTxt({ site: { title: "T" } }, null)).toEqual({ site: { title: "T" } });
  });

  it("collects element errors and flags a site without pages", () => {
    expect(collectParseIssues({ site: { logo: { error: "File not found: logo.svg" } }, pages: [] })).toEqual([
      "No pages were produced. Add a page block such as `[Home -> /]` followed by `/// hero` or `/// section`.",
      "File not found: logo.svg",
    ]);
    expect(collectParseIssues({ site: {}, pages: [{ body: [] }] })).toEqual([]);
  });
});

describe("parseBuildRef", () => {
  it("reads numbers, vN and id:N", () => {
    expect(parseBuildRef(12)).toEqual({ kind: "number", value: 12, idFallback: true });
    expect(parseBuildRef(" v12 ")).toEqual({ kind: "number", value: 12, idFallback: false });
    expect(parseBuildRef("12")).toEqual({ kind: "number", value: 12, idFallback: true });
    expect(parseBuildRef("id:4567")).toEqual({ kind: "id", value: 4567 });
    expect(() => parseBuildRef("latest")).toThrow(/not a build reference/);
  });
});

describe("formatDeployEvent", () => {
  it("formats the active domain wiring step like the CLI and falls back to type + payload", () => {
    expect(formatDeployEvent({ event_type: "deployment.domain_wiring", payload: { step: "active", hostname: "a.micropage.sh" } })).toBe(
      "deployment.domain_wiring: live — https://a.micropage.sh",
    );
    expect(formatDeployEvent({ event_type: "deployment.domain_wiring", payload: { step: "dns_ok", hostname: "a.micropage.sh" } })).toBe(
      'deployment.domain_wiring {"step":"dns_ok","hostname":"a.micropage.sh"}',
    );
    expect(formatDeployEvent({ event_type: "build.failed", payload: { step: "x" } })).toBe('build.failed {"step":"x"}');
    expect(formatDeployEvent({ event_type: "deployment.started", payload: null })).toBe("deployment.started");
  });
});

describe("pollDeployStatus", () => {
  function clock(): Clock & { t: number; sleeps: number[] } {
    const c = {
      t: 1_000,
      sleeps: [] as number[],
      now: () => c.t,
      sleep: async (ms: number) => {
        c.sleeps.push(ms);
        c.t += ms;
      },
    };
    return c;
  }

  /** Scripted polls: each entry is [build status, events returned for that poll]. */
  function script(polls: Array<[string, Array<{ id: number; event_type: string }>]>) {
    const fake = createFakeFetch();
    for (const [status, events] of polls) {
      fake.push({ body: [{ id: 5, number: 2, status, failure_reason: null, updated_at: null }] });
      fake.push({ body: events.map((e) => ({ ...e, payload: null, created_at: "t" })) });
    }
    return fake;
  }

  it("stops at a terminal event even while the status still says publishing", async () => {
    const fake = script([
      ["publishing", [{ id: 11, event_type: "build.enqueued" }]],
      ["publishing", [{ id: 12, event_type: "deployment.completed" }]],
    ]);
    const c = clock();
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 10, waitMs: 60_000, clock: c });
    expect(r).toMatchObject({ done: true, timed_out: false, after_event_id: 12, terminal_event: { type: "deployment.completed" } });
    expect(c.sleeps).toEqual([2000]);
    const q = new URL(fake.calls[1]!.url).searchParams;
    expect(q.get("id")).toBe("gt.10");
    expect(q.get("order")).toBe("id.asc");
    expect(new URL(fake.calls[3]!.url).searchParams.get("id")).toBe("gt.11");
  });

  it("does not end a publish wait on archive events", async () => {
    const fake = script([
      ["publishing", [{ id: 11, event_type: "archive.failed" }]],
      ["publishing", [{ id: 12, event_type: "archive.completed" }]],
      ["publishing", [{ id: 13, event_type: "build.failed" }]],
    ]);
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 10, waitMs: 60_000, clock: clock() });
    expect(r).toMatchObject({ done: true, after_event_id: 13, terminal_event: { type: "build.failed" } });
    expect(r.events.map((e) => e.id)).toEqual([11, 12, 13]);
  });

  it("without a cursor, stops when the build is no longer publishing", async () => {
    const fake = script([["failed", []]]);
    const r = await pollDeployStatus({
      http: makeHttp(fake),
      projectId: 7,
      buildId: 5,
      afterId: 0,
      waitMs: 60_000,
      clock: clock(),
      trustEvents: false,
    });
    expect(r).toMatchObject({ done: true, terminal_event: null, after_event_id: 0, waiting_for_start: false });
  });

  it("with a cursor, a status that is already settled does not end the wait (queued post rebuild)", async () => {
    const fake = script([
      ["deployed", []],
      ["deployed", []],
      ["deployed", [{ id: 21, event_type: "build.enqueued" }]],
      ["deployed", [{ id: 22, event_type: "deployment.completed" }]],
    ]);
    const c = clock();
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 20, waitMs: 60_000, clock: c });
    expect(r).toMatchObject({ done: true, waiting_for_start: false, after_event_id: 22, terminal_event: { id: 22 } });
    expect(c.sleeps).toEqual([2000, 2000, 2000]);
  });

  it("with a cursor, reports waiting_for_start while a draft active build has no new events", async () => {
    const fake = script([
      ["draft", []],
      ["draft", []],
    ]);
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 20, waitMs: 3_000, clock: clock() });
    expect(r).toMatchObject({ done: false, timed_out: true, waiting_for_start: true, after_event_id: 20 });
  });

  it("with a cursor, a status that moves away from publishing during the wait ends it", async () => {
    const fake = script([
      ["publishing", []],
      ["failed", []],
    ]);
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 20, waitMs: 60_000, clock: clock() });
    expect(r).toMatchObject({ done: true, terminal_event: null, waiting_for_start: false });
  });

  it("returns done false within waitMs, never sleeping or polling past the deadline", async () => {
    const fake = script([
      ["publishing", []],
      ["publishing", []],
    ]);
    const c = clock();
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 3, waitMs: 3_000, clock: c });
    expect(r).toMatchObject({ done: false, timed_out: true, after_event_id: 3, waiting_for_start: false });
    expect(c.sleeps).toEqual([2000]);
    // The last poll leaves at least one interval for its own requests.
    expect(c.t - 1_000).toBeLessThan(3_000);
  });

  it("waitMs 0 polls exactly once", async () => {
    const fake = script([["publishing", []]]);
    const c = clock();
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 0, waitMs: 0, clock: c });
    expect(r.done).toBe(false);
    expect(c.sleeps).toEqual([]);
    expect(fake.calls).toHaveLength(2);
  });

  it("drains a full page of events before returning, while the budget lasts", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, event_type: "deployment.domain_wiring" }));
    const fake = script([
      ["publishing", page],
      ["deployed", [{ id: 101, event_type: "deployment.completed" }]],
    ]);
    const c = clock();
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 0, waitMs: 10_000, clock: c });
    expect(r.events).toHaveLength(101);
    expect(r).toMatchObject({ after_event_id: 101, done: true });
    expect(c.sleeps).toEqual([]);
  });

  it("does not drain past the deadline; the cursor resumes on the next call", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, event_type: "deployment.domain_wiring" }));
    const fake = script([["publishing", page]]);
    const r = await pollDeployStatus({ http: makeHttp(fake), projectId: 7, buildId: 5, afterId: 0, waitMs: 0, clock: clock() });
    expect(r).toMatchObject({ after_event_id: 100, done: false });
    expect(fake.calls).toHaveLength(2);
  });

  it("swallows a throwing progress callback", async () => {
    const fake = script([["deployed", []]]);
    const calls: RecordedCall[] = fake.calls;
    const r = await pollDeployStatus({
      http: makeHttp(fake),
      projectId: 7,
      buildId: 5,
      afterId: 0,
      waitMs: 0,
      clock: clock(),
      trustEvents: false,
      onPoll: () => {
        throw new Error("boom");
      },
    });
    expect(r.done).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe("saveDraft through the save_page RPC", () => {
  const config = { buildCompilerUrl: "https://bc.test" };
  const RPC_URL = "https://supabase.test/rest/v1/rpc/save_page";
  const compiled = { site: { title: "New" }, pages: [{ meta: {}, body: [] }] };
  const input = (over: Partial<SaveDraftInput> = {}): SaveDraftInput => ({
    projectId: 7,
    activeBuildId: 30,
    expectedRevision: 3,
    text: "[site]\ntitle: New",
    sourceMap: concatPagesWithMap([{ name: "landing.page", content: "[site]\ntitle: New" }]).map,
    ...over,
  });
  const activeDraft = { body: [{ id: 30, number: 4, status: "draft", llms_txt: null }] };
  const activeDeployed = { body: [{ id: 30, number: 4, status: "deployed", llms_txt: null }] };
  const refusal = (status: number, message: string, details: unknown = null) => ({
    status,
    body: { code: `PT${status}`, message, details: details === null ? null : JSON.stringify(details), hint: null },
  });
  const rpcCalls = (calls: RecordedCall[]) => calls.filter((c) => c.url === RPC_URL);

  beforeEach(() => resetOwnLeftovers());

  it("overwrites an editable active build with one RPC call carrying the expected revision", async () => {
    const fake = createFakeFetch(
      activeDraft,
      { body: compiled },
      { body: { build_id: 30, build_number: 4, build_status: "draft", active_build_id: 30, page_revision: 4 } },
    );
    const res = await saveDraft(makeHttp(fake), config, input());

    const [rpc] = rpcCalls(fake.calls);
    expect(fake.calls).toHaveLength(3);
    expect(rpc!.method).toBe("POST");
    expect(rpc!.headers.authorization).toBe("Bearer token-1");
    expect(rpc!.headers.apikey).toBe("anon-key");
    expect(rpc!.body).toEqual({
      p_project_id: 7,
      p_build_id: 30,
      p_raw_content: "[site]\ntitle: New",
      p_json_content: compiled,
      p_expected_revision: 3,
    });
    expect(res).toMatchObject({ action: "updated_draft", build: { id: 30, number: 4, status: "draft" }, page_revision: 4 });
  });

  it("passes a null expected revision through, which skips the server check", async () => {
    const fake = createFakeFetch(
      activeDraft,
      { body: compiled },
      { body: { build_id: 30, build_number: 4, build_status: "draft", active_build_id: 30, page_revision: 9 } },
    );
    await saveDraft(makeHttp(fake), config, input({ expectedRevision: null }));
    expect((rpcCalls(fake.calls)[0]!.body as { p_expected_revision: unknown }).p_expected_revision).toBeNull();
  });

  it("maps page_revision_conflict to PAGE_REVISION_CONFLICT with the current revision", async () => {
    const fake = createFakeFetch(activeDraft, { body: compiled }, refusal(409, "page_revision_conflict", { current_revision: 5, active_build_id: 30 }));
    const err = (await saveDraft(makeHttp(fake), config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err).toBeInstanceOf(MicropageError);
    expect(err.code).toBe("PAGE_REVISION_CONFLICT");
    expect(err.status).toBe(409);
    expect(err.message).toBe(
      "The page changed since you read it (now revision 5). Nothing was saved. Call get_page_source to re-read it, " +
        "merge your edits, and call save_page again with that revision.",
    );
  });

  it("still reads as a conflict when the details are missing", async () => {
    const fake = createFakeFetch(activeDraft, { body: compiled }, refusal(409, "page_revision_conflict"));
    const err = (await saveDraft(makeHttp(fake), config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("PAGE_REVISION_CONFLICT");
    expect(err.message).toMatch(/^The page changed since you read it\. Nothing was saved\./);
  });

  it("maps build_not_editable to BUILD_STATE_CHANGED naming the new status", async () => {
    const fake = createFakeFetch(activeDraft, { body: compiled }, refusal(409, "build_not_editable", { build_id: 30, status: "publishing" }));
    const err = (await saveDraft(makeHttp(fake), config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("BUILD_STATE_CHANGED");
    expect(err.message).toMatch(/Draft v4 changed to "publishing".*Nothing was saved/);
  });

  it("maps build_not_found to BUILD_STATE_CHANGED (deleted) and project_not_found to PROJECT_NOT_FOUND", async () => {
    let fake = createFakeFetch(activeDraft, { body: compiled }, refusal(404, "build_not_found"));
    let err = (await saveDraft(makeHttp(fake), config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("BUILD_STATE_CHANGED");
    expect(err.message).toMatch(/changed to "deleted"/);

    fake = createFakeFetch(activeDraft, { body: compiled }, refusal(404, "project_not_found"));
    err = (await saveDraft(makeHttp(fake), config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("PROJECT_NOT_FOUND");
    expect(err.message).toMatch(/Nothing was saved/);
  });

  it("leaves other RPC failures as they are on the reuse path", async () => {
    const fake = createFakeFetch(activeDraft, { body: compiled }, { status: 500, body: { message: "boom" } });
    const err = (await saveDraft(makeHttp(fake), config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("HTTP");
    expect(err.message).toMatch(/rpc\/save_page failed \(HTTP 500\): boom/);
  });

  it("creates the draft raw-only, then stores and activates it through the RPC", async () => {
    const fake = createFakeFetch(
      activeDeployed,
      { body: [] },
      { status: 201, body: [{ id: 100, number: 5, status: "draft" }] },
      { body: compiled },
      { body: { build_id: 100, build_number: 5, build_status: "draft", active_build_id: 100, page_revision: 4 } },
    );
    const res = await saveDraft(makeHttp(fake), config, input());
    const insert = fake.calls[2]!;
    expect(insert.method).toBe("POST");
    expect(insert.body).toEqual({ project_id: 7, raw_content: "[site]\ntitle: New", status: "draft", parser_version: "2" });
    expect(rpcCalls(fake.calls)[0]!.body).toMatchObject({ p_build_id: 100, p_json_content: compiled, p_expected_revision: 3 });
    expect(fake.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    expect(res).toMatchObject({ action: "created_draft", build: { id: 100, number: 5 }, previous_active_build_id: 30, page_revision: 4 });
  });

  it("on a conflict after creating a draft, remembers it so the retry takes it over instead of inserting", async () => {
    const fake = createFakeFetch(
      activeDeployed,
      { body: [] },
      { status: 201, body: [{ id: 100, number: 5, status: "draft" }] },
      { body: compiled },
      refusal(409, "page_revision_conflict", { current_revision: 4, active_build_id: 30 }),
    );
    const http = makeHttp(fake);
    const err = (await saveDraft(http, config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("PAGE_REVISION_CONFLICT");
    expect(err.message).toMatch(/now revision 4/);

    fake.push(
      activeDeployed,
      { body: [{ id: 100, number: 5, status: "draft" }] },
      { body: compiled },
      { body: { build_id: 100, build_number: 5, build_status: "draft", active_build_id: 100, page_revision: 5 } },
    );
    const before = fake.calls.length;
    const res = await saveDraft(http, config, input({ expectedRevision: 4 }));
    const retry = fake.calls.slice(before);
    const claim = retry[1]!;
    expect(claim.method).toBe("PATCH");
    expect(new URL(claim.url).searchParams.get("id")).toBe("eq.100");
    expect(retry.filter((c) => c.method === "POST" && c.url.endsWith("/rest/v1/builds"))).toHaveLength(0);
    expect(rpcCalls(retry)[0]!.body).toMatchObject({ p_build_id: 100, p_expected_revision: 4 });
    expect(res).toMatchObject({ action: "created_draft", build: { id: 100 }, page_revision: 5 });
  });

  it("does not remember a created draft that started publishing", async () => {
    const fake = createFakeFetch(
      activeDeployed,
      { body: [] },
      { status: 201, body: [{ id: 100, number: 5, status: "draft" }] },
      { body: compiled },
      refusal(409, "build_not_editable", { build_id: 100, status: "publishing" }),
    );
    const http = makeHttp(fake);
    const err = (await saveDraft(http, config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.code).toBe("BUILD_STATE_CHANGED");
    expect(err.message).toMatch(/Draft v5 changed to "publishing"/);

    fake.push(activeDeployed, { body: [] }, { status: 201, body: [{ id: 101, number: 6, status: "draft" }] }, { body: compiled }, {
      body: { build_id: 101, build_number: 6, build_status: "draft", active_build_id: 101, page_revision: 4 },
    });
    const before = fake.calls.length;
    await saveDraft(http, config, input());
    const retry = fake.calls.slice(before);
    // Straight to the age-gated lookup: no claim attempt on build 100.
    expect(retry[1]!.method).toBe("GET");
    expect(retry.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("names the empty draft when the RPC fails for another reason after creating it", async () => {
    const fake = createFakeFetch(
      activeDeployed,
      { body: [] },
      { status: 201, body: [{ id: 100, number: 5, status: "draft" }] },
      { body: compiled },
      { status: 500, body: { message: "upstream down" } },
    );
    const err = (await saveDraft(makeHttp(fake), config, input()).catch((e: unknown) => e)) as MicropageError;
    expect(err.message).toMatch(/HTTP 500\): upstream down\. Draft v5 \(id:100\).*not made active/);
  });
});
