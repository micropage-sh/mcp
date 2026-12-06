import { PRICING_URL, STDIO_HINTS, type ModeHints } from "../hints.js";

export { PRICING_URL };

export type MicropageErrorCode =
  | "NOT_LOGGED_IN"
  | "SESSION_EXPIRED"
  | "AUTH_EXPIRED"
  | "HTTP"
  | "TIMEOUT"
  | "NETWORK"
  | "CONFIRM_REQUIRED"
  | "CONFIRM_INVALID"
  | "DISABLED"
  | "NOT_ALLOWED_IN_DEPLOY_TOKEN_MODE"
  | "PLAN_REQUIRED"
  | "PAGE_HAS_ERRORS"
  | "PAGE_CHECK_UNAVAILABLE"
  | "BUILD_CHANGED"
  | "PAGE_REVISION_CONFLICT"
  | (string & {});

export interface MicropageErrorOptions {
  status?: number;
  data?: unknown;
  cause?: unknown;
  /** From a 429's Retry-After header, in whole seconds. */
  retryAfterSeconds?: number;
}

/**
 * The one error type the client and guards throw. `message` is written for
 * the model: it says what went wrong and names the call or argument that
 * fixes it, because the model sees nothing else.
 */
export class MicropageError extends Error {
  readonly code: MicropageErrorCode;
  readonly status: number | undefined;
  readonly data: unknown;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: MicropageErrorCode, message: string, options: MicropageErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "MicropageError";
    this.code = code;
    this.status = options.status;
    this.data = options.data;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export function isMicropageError(err: unknown): err is MicropageError {
  return err instanceof MicropageError;
}

/**
 * Server tier refusals carry `code: "plan_required"` in the body while reusing
 * 402/403, which also mean "not yours" or "invalid token". Returns the
 * PLAN_REQUIRED error for such a body, or null so callers fall back to the
 * status code. Without upgrade links (hosted connections) the refusal is the
 * reason alone.
 */
export function planRequiredError(
  data: unknown,
  options: MicropageErrorOptions = {},
  hints: Pick<ModeHints, "upgradeLinks"> = STDIO_HINTS,
): MicropageError | null {
  if (!data || typeof data !== "object") return null;
  const body = data as Record<string, unknown>;
  if (body.code !== "plan_required") return null;
  const tierLabel = body.required_tier === "pro_plus" ? "Pro+" : body.required_tier === "pro" ? "Pro" : null;
  // Server messages written for the editor may end in a relative "Upgrade at /pricing.";
  // drop it so the absolute link below, if any, is the only one.
  const serverReason =
    typeof body.error === "string" ? body.error.trim().replace(/\s*Upgrade at \S+$/i, "").trim() : "";
  const reason =
    serverReason ||
    `This needs ${tierLabel ? `the ${tierLabel} plan` : "a higher micropage plan"}.`;
  const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
  if (!hints.upgradeLinks) return new MicropageError("PLAN_REQUIRED", sentence, { ...options, data });
  const url = (typeof body.upgrade_url === "string" && body.upgrade_url) || PRICING_URL;
  return new MicropageError("PLAN_REQUIRED", `${sentence} Upgrade at ${url}.`, { ...options, data });
}
