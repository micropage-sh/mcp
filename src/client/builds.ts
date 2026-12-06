import * as z from "zod";

import type { MicropageConfig } from "./config.js";
import { MicropageError, type MicropageErrorOptions } from "./errors.js";
import { eq, gt, inList, is, lt, type Http } from "./http.js";
import {
  collectParseIssues,
  countPages,
  injectLlmsTxt,
  mapDiagnostics,
  normalizeLlmsTxt,
  parsePageSource,
  type MappedDiagnostic,
  type PageSourceMap,
} from "./pages.js";

/** Values of the builds.status enum that mean a publish is under way. */
export const IN_PROGRESS_STATUSES: ReadonlySet<string> = new Set(["publishing", "in_progress"]);

/** A build in one of these states is still a working copy and may be overwritten. */
export const EDITABLE_STATUSES: readonly string[] = ["draft", "failed"];

export const isEditable = (status: string | null | undefined): boolean => EDITABLE_STATUSES.includes(status ?? "");

/**
 * A publishing build older than this is treated as stuck, not in flight.
 * The publisher's per-project build semaphore expires after 15 minutes, so a
 * real build cannot still be running by then.
 */
export const STALE_PUBLISHING_MS = 30 * 60 * 1000;

export interface BuildRow {
  id: number;
  number: number | null;
  status: string | null;
  created_at?: string | null;
  updated_at: string | null;
  failure_reason: string | null;
}

export const BUILD_ROW_COLUMNS = "id,number,status,created_at,updated_at,failure_reason";

// ---------------------------------------------------------------------------
// Build references
// ---------------------------------------------------------------------------

/** The `build` / `version` input build-scoped tools take. */
export const BuildRefInput = z
  .union([z.number().int().nonnegative(), z.string().trim().min(1).max(40)])
  .describe(
    'Which build: its number ("v12" or 12, as list_builds shows) or its id ("id:4567", as save_page returns). ' +
      "A bare number is read as a build number first, then as an id.",
  );

export type BuildRef =
  /** `id:123`: the global builds.id. */
  | { kind: "id"; value: number }
  /** `v12` or `12`: the per-project build number; a bare number falls back to an id. */
  | { kind: "number"; value: number; idFallback: boolean };

export function parseBuildRef(input: string | number): BuildRef {
  if (typeof input === "number") {
    if (!Number.isSafeInteger(input) || input < 0) throw invalidBuildRef(String(input));
    return { kind: "number", value: input, idFallback: true };
  }
  const s = input.trim();
  let m = /^id[:#\s]*(\d+)$/i.exec(s);
  if (m) return { kind: "id", value: Number(m[1]) };
  m = /^v\s*(\d+)$/i.exec(s);
  if (m) return { kind: "number", value: Number(m[1]), idFallback: false };
  m = /^(\d+)$/.exec(s);
  if (m) return { kind: "number", value: Number(m[1]), idFallback: true };
  throw invalidBuildRef(s);
}

function invalidBuildRef(s: string): MicropageError {
  return new MicropageError(
    "INVALID_BUILD",
    `"${s}" is not a build reference. Use a build number ("v12" or 12) or a build id ("id:4567"); list_builds shows both.`,
  );
}

/** Finds one build of the project; a bare number matches the build number first, then the id. */
export async function findBuild<T extends { id: number; number: number | null }>(
  http: Http,
  projectId: number,
  ref: BuildRef,
  columns: string = BUILD_ROW_COLUMNS,
): Promise<T> {
  const byProject = { project_id: eq(projectId) };
  let row: T | null = null;
  if (ref.kind === "id") {
    row = await http.selectOne<T>("builds", { select: columns, filters: { ...byProject, id: eq(ref.value) } });
  } else {
    row = await http.selectOne<T>("builds", { select: columns, filters: { ...byProject, number: eq(ref.value) } });
    if (!row && ref.idFallback) {
      row = await http.selectOne<T>("builds", { select: columns, filters: { ...byProject, id: eq(ref.value) } });
    }
  }
  if (!row) {
    const label = ref.kind === "id" ? `id ${ref.value}` : `v${ref.value}`;
    throw new MicropageError("BUILD_NOT_FOUND", `This project has no build ${label}. Call list_builds to see its builds.`);
  }
  return row;
}

export async function getBuildById<T>(http: Http, projectId: number, buildId: number, columns: string): Promise<T | null> {
  return http.selectOne<T>("builds", { select: columns, filters: { id: eq(buildId), project_id: eq(projectId) } });
}

/** Same write as the CLI's setActiveBuildId. null only restores a project that had no active build. */
export async function setActiveBuild(http: Http, projectId: number, buildId: number | null): Promise<void> {
  const rows = await http.patch("projects", { id: eq(projectId) }, { active_build_id: buildId });
  if (rows.length === 0) {
    throw new MicropageError("PROJECT_NOT_FOUND", "Could not update the project's active build (project not found or not yours).");
  }
}

/** A build of the project whose publish is still running, ignoring ones stuck for over STALE_PUBLISHING_MS. */
export async function findPublishingBuild(http: Http, projectId: number, nowMs: number): Promise<BuildRow | null> {
  const rows = await http.select<BuildRow>("builds", {
    select: BUILD_ROW_COLUMNS,
    filters: { project_id: eq(projectId), status: inList([...IN_PROGRESS_STATUSES]) },
    order: "updated_at.desc",
    limit: 5,
  });
  return (
    rows.find((r) => {
      const at = r.updated_at ? Date.parse(r.updated_at) : Number.NaN;
      return Number.isNaN(at) || nowMs - at < STALE_PUBLISHING_MS;
    }) ?? null
  );
}

/** Same call as the CLI's publish: sets the build to publishing and queues the publisher. */
export async function invokePublishBuild(http: Http, projectId: number, buildId: number): Promise<void> {
  await http.invoke("publish-build", { buildId, projectId });
}

// ---------------------------------------------------------------------------
// save_page: the editor's draft rule
// ---------------------------------------------------------------------------

interface ActiveBuildRow {
  id: number;
  number: number | null;
  status: string | null;
  llms_txt: string | null;
}

export interface SaveDraftInput {
  projectId: number;
  activeBuildId: number | null;
  /**
   * The projects.page_revision the edit is based on, read before the active
   * build. save_page refuses with PAGE_REVISION_CONFLICT when the page changed
   * since; null skips the check.
   */
  expectedRevision: number | null;
  /** Merged .page source (concatPagesWithMap). */
  text: string;
  /** Maps the compiler's merged-source lines back to the .page files. */
  sourceMap: PageSourceMap;
  /** undefined keeps the active build's llms.txt; "" removes it; anything else replaces it. */
  llmsTxt?: string | undefined;
}

export interface SaveDraftResult {
  build: { id: number; number: number | null; status: string | null };
  action: "updated_draft" | "created_draft";
  /** The build this one replaced as active, when a new draft was created. */
  previous_active_build_id: number | null;
  issues: string[];
  /** null when the compiler did not report diagnostics. */
  diagnostics: MappedDiagnostic[] | null;
  page_count: number;
  llms_txt: "kept" | "set" | "removed" | "none";
  /** The project's page revision after the save. */
  page_revision: number | null;
}

/** What the save_page database function returns. */
interface SavePageRpcResult {
  build_id: number;
  build_number: number | null;
  build_status: string | null;
  active_build_id: number;
  page_revision: number;
}

/**
 * The editor's rule (editor/app/controllers/editor.js), not the CLI's: the
 * project's active build is overwritten while it is a draft or failed;
 * otherwise a new draft is inserted with the CLI's payload and made active.
 *
 * Both paths end in the save_page database function, which in one transaction
 * checks the page revision, refuses a build that is no longer a draft or
 * failed (the publisher reads json_content when its job starts, minutes after
 * publish-build flipped the status), stores the content and makes the build
 * active.
 */
export async function saveDraft(
  http: Http,
  config: Pick<MicropageConfig, "buildCompilerUrl">,
  input: SaveDraftInput,
): Promise<SaveDraftResult> {
  const active =
    input.activeBuildId === null
      ? null
      : await getBuildById<ActiveBuildRow>(
          http,
          input.projectId,
          input.activeBuildId,
          "id,number,status,llms_txt:json_content->site->>llms_txt",
        );
  const reuse = active !== null && isEditable(active.status);

  let llms: string | null;
  let llmsState: SaveDraftResult["llms_txt"];
  if (input.llmsTxt === undefined) {
    llms = active?.llms_txt ?? null;
    llmsState = llms === null ? "none" : "kept";
  } else {
    llms = normalizeLlmsTxt(input.llmsTxt);
    llmsState = llms === null ? (active?.llms_txt ? "removed" : "none") : "set";
  }

  const compile = async (buildId: number) => {
    const parsed = await parsePageSource(http, config, { text: input.text, projectId: input.projectId, buildId });
    const json = injectLlmsTxt(parsed.json, llms);
    return {
      json,
      issues: collectParseIssues(json),
      diagnostics: parsed.diagnostics === null ? null : mapDiagnostics(parsed.diagnostics, input.sourceMap),
      page_count: countPages(json),
    };
  };

  const store = (buildId: number, json: unknown) =>
    http.rpc<SavePageRpcResult>("save_page", {
      p_project_id: input.projectId,
      p_build_id: buildId,
      p_raw_content: input.text,
      p_json_content: json,
      p_expected_revision: input.expectedRevision,
    });

  if (reuse) {
    const { json, issues, diagnostics, page_count } = await compile(active.id);
    let res: SavePageRpcResult;
    try {
      res = await store(active.id, json);
    } catch (err) {
      throw savePageRefusal(err, active.number) ?? err;
    }
    return {
      build: { id: res.build_id, number: res.build_number ?? active.number, status: res.build_status ?? active.status },
      action: "updated_draft",
      previous_active_build_id: null,
      issues,
      diagnostics,
      page_count,
      llms_txt: llmsState,
      page_revision: res.page_revision ?? null,
    };
  }

  // The row exists before parsing so the compiler stamps the build's own id
  // into the pages; it only becomes active once it holds compiled content.
  // An empty draft left by an earlier failed save is taken over rather than
  // forking another one on every retry.
  const created =
    (await claimEmptyDraft(http, input.projectId, input.activeBuildId, input.text)) ??
    (await insertDraft(http, input.projectId, input.text));

  const { json, issues, diagnostics, page_count } = await compile(created.id).catch((err: unknown) => {
    rememberLeftover(input.projectId, created.id);
    throw uncompiledDraft(err, created);
  });

  let res: SavePageRpcResult;
  try {
    res = await store(created.id, json);
  } catch (err) {
    const refusal = savePageRefusal(err, created.number);
    if (refusal?.code === "BUILD_STATE_CHANGED") throw refusal;
    // A revision conflict or a failed write leaves the new draft inactive and
    // uncompiled, so the retry takes it over instead of forking another.
    rememberLeftover(input.projectId, created.id);
    throw refusal ?? uncompiledDraft(err, created);
  }
  ownLeftovers.delete(input.projectId);
  return {
    build: {
      id: res.build_id,
      number: res.build_number ?? created.number ?? null,
      status: res.build_status ?? created.status ?? "draft",
    },
    action: "created_draft",
    previous_active_build_id: input.activeBuildId,
    issues,
    diagnostics,
    page_count,
    llms_txt: llmsState,
    page_revision: res.page_revision ?? null,
  };
}

/**
 * The save_page function's refusals as model-facing errors, or null for any
 * other failure. PostgREST sends RAISE ... USING ERRCODE 'PT409' as HTTP 409
 * with the reason in `message` and a JSON string in `details`.
 */
function savePageRefusal(err: unknown, buildNumber: number | null): MicropageError | null {
  if (!(err instanceof MicropageError) || !err.data || typeof err.data !== "object") return null;
  const body = err.data as { message?: unknown; details?: unknown };
  const details = parseDetails(body.details);
  const options = { ...(err.status === undefined ? {} : { status: err.status }), data: err.data, cause: err };
  if (err.status === 409 && body.message === "page_revision_conflict") {
    const current = typeof details.current_revision === "number" ? details.current_revision : null;
    return pageRevisionConflict(current, options);
  }
  if (err.status === 409 && body.message === "build_not_editable") {
    return draftMoved(buildNumber, typeof details.status === "string" ? details.status : "no longer a draft");
  }
  if (err.status === 404 && body.message === "build_not_found") return draftMoved(buildNumber, "deleted");
  if (err.status === 404 && body.message === "project_not_found") {
    return new MicropageError(
      "PROJECT_NOT_FOUND",
      "The project no longer exists in this account. Nothing was saved. Call list_projects to see valid projects.",
      options,
    );
  }
  return null;
}

function parseDetails(details: unknown): Record<string, unknown> {
  if (typeof details !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(details);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function pageRevisionConflict(current: number | null, options: MicropageErrorOptions = {}): MicropageError {
  const now = current === null ? "" : ` (now revision ${current})`;
  return new MicropageError(
    "PAGE_REVISION_CONFLICT",
    `The page changed since you read it${now}. Nothing was saved. Call get_page_source to re-read it, merge your ` +
      "edits, and call save_page again with that revision.",
    options,
  );
}

type DraftRow = { id: number; number: number | null; status: string | null };

/**
 * Another client's draft that has no compiled content yet may simply be
 * mid-save (inserted, still parsing), so only drafts at least this old are
 * taken over unless this process left them behind itself.
 */
export const LEFTOVER_MIN_AGE_MS = 120 * 1000;

/**
 * Drafts this process left uncompiled, by project id, so its own retry reuses
 * one at once. Best effort: lost on restart, and a hosted isolate may not see
 * the retry; the age-gated lookup covers those.
 */
const ownLeftovers = new Map<number, number>();
const OWN_LEFTOVERS_MAX = 500;

function rememberLeftover(projectId: number, buildId: number): void {
  ownLeftovers.delete(projectId);
  if (ownLeftovers.size >= OWN_LEFTOVERS_MAX) {
    const oldest = ownLeftovers.keys().next().value;
    if (oldest !== undefined) ownLeftovers.delete(oldest);
  }
  ownLeftovers.set(projectId, buildId);
}

/** Test hook: forget the drafts this process left behind. */
export function resetOwnLeftovers(): void {
  ownLeftovers.clear();
}

/**
 * A leftover from a failed save_page: a draft that never got compiled content
 * and is not active. Only rows with a higher id than the active build qualify,
 * so a draft abandoned before the current build became active (or the
 * template-less draft the editor seeds a new project with, once something else
 * replaced it) is left alone. Ids come from one sequence and only grow, so they
 * order rows reliably; created_at is only used for the age threshold.
 *
 * The raw_content write is filtered on the row still being an uncompiled
 * draft. That only skips rows filled, published or deleted since the lookup;
 * it does not make the claim exclusive, which is what the age threshold is for.
 * When nothing matches, a fresh draft is inserted instead.
 */
async function claimEmptyDraft(http: Http, projectId: number, activeBuildId: number | null, text: string): Promise<DraftRow | null> {
  const emptyDraft: Record<string, string> = { project_id: eq(projectId), status: eq("draft"), json_content: is("null") };
  if (activeBuildId !== null) emptyDraft.id = gt(activeBuildId);
  const claim = async (id: number) => {
    const rows = await http.patch<DraftRow>("builds", { ...emptyDraft, id: eq(id) }, { raw_content: text, parser_version: "2" });
    return rows[0] ?? null;
  };

  const own = ownLeftovers.get(projectId);
  if (own !== undefined && (activeBuildId === null || own > activeBuildId)) {
    const row = await claim(own);
    if (row) return row;
  }
  if (own !== undefined) ownLeftovers.delete(projectId);

  const leftover = await http.selectOne<DraftRow>("builds", {
    select: "id,number,status",
    filters: { ...emptyDraft, created_at: lt(new Date(Date.now() - LEFTOVER_MIN_AGE_MS).toISOString()) },
    order: "id.desc",
  });
  return leftover ? claim(leftover.id) : null;
}

async function insertDraft(http: Http, projectId: number, text: string): Promise<DraftRow> {
  const inserted = await http.insert<DraftRow>("builds", {
    project_id: projectId,
    raw_content: text,
    status: "draft",
    parser_version: "2",
  });
  const created = inserted[0];
  if (!created) throw new MicropageError("SAVE_FAILED", "Creating the draft build returned no row. Retry; if it persists, check list_builds.");
  return created;
}

/**
 * Failing to parse or store the compiled content after the draft row exists
 * leaves that row as an inactive, uncompiled draft. The active build is
 * untouched, so the model is told the project is unchanged and a retry is
 * safe, rather than "Nothing was saved".
 */
function uncompiledDraft(err: unknown, build: { id: number; number: number | null }): unknown {
  if (!(err instanceof MicropageError)) return err;
  let reason = err.message.replace(/\s*Nothing was saved\.$/, "");
  if (!/[.!?]$/.test(reason)) reason += ".";
  return new MicropageError(
    err.code,
    `${reason} Draft v${build.number ?? "?"} (id:${build.id}) holds no compiled pages and was not made active, ` +
      "so the project's active build and live site are unchanged. Fix the problem and call save_page again. A retry may reuse that empty draft; you can ignore it.",
    { ...(err.status === undefined ? {} : { status: err.status }), data: err.data, cause: err },
  );
}

function draftMoved(number: number | null, status: string): MicropageError {
  return new MicropageError(
    "BUILD_STATE_CHANGED",
    `Draft v${number ?? "?"} changed to "${status}" while saving (a publish started), so it was not overwritten. ` +
      `Nothing was saved. Call get_deploy_status to follow that publish, then call save_page again; it will create a new draft.`,
  );
}
