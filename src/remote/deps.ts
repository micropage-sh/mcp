import type { HostLookup } from "../client/assets.js";
import type { AuthProvider } from "../client/auth-provider.js";
import { BearerAuthProvider } from "../client/bearer-auth.js";
import { Http, type FetchLike } from "../client/http.js";
import { PlanGate, PlanTierCache } from "../client/tier.js";
import type { ServerDeps } from "../context.js";
import { ConfirmationTokens, NO_PERMISSIONS } from "../guards.js";
import { REMOTE_DEPLOY_TOKEN_HINTS, REMOTE_OAUTH_HINTS } from "../hints.js";
import { REMOTE_MAX_ASSET_BYTES, deniedHostsFor, remoteConfig, type Env } from "./config.js";
import type { PermissionStore } from "./permissions.js";
import type { VerifiedAuth } from "./verifier.js";

/** Long-lived pieces shared by every request an isolate serves. */
export interface RemoteShared {
  fetch: FetchLike;
  now: () => number;
  lookupHost: HostLookup;
  tierCache: PlanTierCache;
  permissions: PermissionStore;
}

export interface DepsForOptions {
  /** Host the request arrived at; `{url}` uploads never fetch it. */
  requestHost?: string;
  onPermissionsError?: (err: unknown) => void;
  onToolError?: (tool: string, err: unknown) => void;
}

/**
 * ServerDeps for one verified request. Everything user-specific is built
 * here, per request; only caches keyed by user (plan tier, permissions) and
 * the confirmation-token key outlive it. The key is a Worker secret shared by
 * every isolate, and tokens are bound to the user's sub, so a token minted for
 * one user never verifies for another.
 */
export async function depsFor(verified: VerifiedAuth, env: Env, shared: RemoteShared, options: DepsForOptions = {}): Promise<ServerDeps> {
  const config = remoteConfig(env);
  const hints = verified.kind === "oauth" ? REMOTE_OAUTH_HINTS : REMOTE_DEPLOY_TOKEN_HINTS;
  const auth: AuthProvider = verified.kind === "oauth" ? new BearerAuthProvider(verified.token) : verified.provider;
  const http = new Http({ config, auth, fetch: shared.fetch, hints });
  const permissions =
    verified.kind === "oauth"
      ? await shared.permissions.get(http, verified.sub, verified.clientId, options.onPermissionsError)
      : NO_PERMISSIONS;
  return {
    config,
    auth,
    http,
    tier: new PlanGate({ http, auth, cache: shared.tierCache, now: shared.now, hints }),
    permissions,
    confirmationTokens: new ConfirmationTokens({ key: env.MCP_CONFIRM_KEY ?? "", now: shared.now }),
    uploads: {
      lookupHost: shared.lookupHost,
      deniedHosts: deniedHostsFor(env, options.requestHost),
      fetchExternal: shared.fetch,
      maxBytes: REMOTE_MAX_ASSET_BYTES,
    },
    hints,
    ...(options.onToolError ? { onToolError: options.onToolError } : {}),
  };
}

/**
 * ServerDeps for a request without a token, which may only list what the
 * server offers. Registration reads permissions, hints and the upload cap, so
 * those are the values a newly connected OAuth user gets (no permissions row:
 * every switch off), and the listing never shows more than that user would
 * see. Everything a tool handler would call throws, so even a handler reached
 * by mistake cannot touch the network or act as anyone.
 */
export function discoveryDeps(env: Env, options: Pick<DepsForOptions, "requestHost"> = {}): ServerDeps {
  const refuse = (what: string) => (): never => {
    throw new Error(`An unauthenticated discovery request tried to use ${what}.`);
  };
  return {
    config: remoteConfig(env),
    auth: unusable<AuthProvider>("auth"),
    http: unusable<Http>("http"),
    tier: unusable<PlanGate>("tier"),
    permissions: NO_PERMISSIONS,
    confirmationTokens: unusable<ConfirmationTokens>("confirmationTokens"),
    uploads: {
      lookupHost: refuse("lookupHost"),
      deniedHosts: deniedHostsFor(env, options.requestHost),
      fetchExternal: refuse("fetchExternal"),
      maxBytes: REMOTE_MAX_ASSET_BYTES,
    },
    hints: REMOTE_OAUTH_HINTS,
  };
}

/** An object any property read of which throws. */
function unusable<T>(name: string): T {
  return new Proxy(Object.create(null) as object, {
    get(_target, prop) {
      throw new Error(`An unauthenticated discovery request tried to use ${name}.${String(prop)}.`);
    },
  }) as T;
}
