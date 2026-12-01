import {
  maybeRevokeAppleTokens,
  userHasAppleIdentity,
} from "../_shared/apple_token_revoke.ts";
import { revokeUserOauthGrants } from "../_shared/oauth_grant_cleanup.ts";

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-notepad-client",
};

export type DeleteAccountUser = {
  id: string;
} & Parameters<typeof userHasAppleIdentity>[0];

export type DeleteAccountDeps = {
  env: (name: string) => string | undefined;
  fetchImpl: typeof fetch;
  nowSeconds: () => number;
  warn: (payload: Record<string, unknown>) => void;
  getUser: (
    authorization: string,
  ) => Promise<{ user: DeleteAccountUser | null; unavailable?: boolean }>;
  revokeGrants?: typeof revokeUserOauthGrants;
  deleteAuthUser: (userId: string) => Promise<{ error: unknown }>;
};

const AUTH_DELETE_LOG_CODES = new Set([
  "unexpected_failure",
  "user_not_found",
  "not_admin",
  "bad_jwt",
  "validation_failed",
  "over_request_rate_limit",
  "request_timeout",
]);

function logAuthDeleteFailure(error: unknown): void {
  const { status, code } = typeof error === "object" && error !== null
    ? error as { status?: unknown; code?: unknown }
    : {};
  console.error(
    "Could not delete auth user",
    typeof status === "number" && Number.isInteger(status) &&
      status >= 100 && status <= 599
      ? status
      : "unknown",
    typeof code === "string" && AUTH_DELETE_LOG_CODES.has(code)
      ? code
      : "unknown",
  );
}

export const MAX_DELETION_BODY_BYTES = 16 * 1024;

function jsonHeaders(): Record<string, string> {
  return corsHeaders;
}

async function readLimitedText(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(bytes.subarray(0, length));
}

async function readDeletionBody(
  request: Request,
): Promise<
  { appleAuthorizationCode?: string; expectedUserId?: string } | null
> {
  try {
    const text = await readLimitedText(request, MAX_DELETION_BODY_BYTES);
    if (text === null) return null;
    // Native clients intentionally send no body when no Apple code is needed.
    if (text === "") return {};
    const body = JSON.parse(text);
    if (
      !body || typeof body !== "object" || Array.isArray(body) ||
      (body.expectedUserId !== undefined &&
        typeof body.expectedUserId !== "string") ||
      (body.appleAuthorizationCode !== undefined &&
        typeof body.appleAuthorizationCode !== "string")
    ) return null;
    return body;
  } catch {
    return null;
  }
}

export async function handleDeleteAccount(
  request: Request,
  deps: DeleteAccountDeps,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...corsHeaders, allow: "POST" },
    });
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return new Response("Unauthorized", { status: 401, headers: corsHeaders });
  }

  for (
    const name of [
      "SUPABASE_URL",
      "SUPABASE_ANON_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
    ]
  ) {
    if (!deps.env(name)?.trim()) {
      console.error("Edge Function configuration error", `Missing ${name}`);
      return new Response("Server configuration error", {
        status: 500,
        headers: corsHeaders,
      });
    }
  }

  const { user, unavailable } = await deps.getUser(authHeader);
  if (unavailable) {
    return new Response("Could not delete account", {
      status: 503,
      headers: corsHeaders,
    });
  }
  if (!user) {
    return new Response("Unauthorized", { status: 401, headers: corsHeaders });
  }

  const body = await readDeletionBody(request);
  if (body === null) {
    return new Response("Invalid deletion request body", {
      status: 400,
      headers: corsHeaders,
    });
  }
  if (body.expectedUserId !== undefined && body.expectedUserId !== user.id) {
    return new Response(
      "Your signed-in account changed. Please reopen account deletion and try again.",
      { status: 409, headers: corsHeaders },
    );
  }
  const revokeGrants = deps.revokeGrants ?? revokeUserOauthGrants;
  const cleanup = await revokeGrants({
    authorization: authHeader,
    cleanupUrl: deps.env("MCP_GRANT_CLEANUP_URL"),
    fetchImpl: deps.fetchImpl,
  });
  if (!cleanup.ok) {
    console.error("Could not revoke OAuth grants", cleanup.reason);
    return new Response("Could not revoke connected agents", {
      status: 503,
      headers: corsHeaders,
    });
  }

  const appleAuthorizationCode = typeof body.appleAuthorizationCode === "string"
    ? body.appleAuthorizationCode.trim() || undefined
    : undefined;
  let appleRevocation = userHasAppleIdentity(user)
    ? "manual_required"
    : "not_applicable";
  try {
    appleRevocation = await maybeRevokeAppleTokens({
      user,
      authorizationCode: appleAuthorizationCode,
      env: deps.env,
      fetchImpl: deps.fetchImpl,
      nowSeconds: deps.nowSeconds(),
      warn: deps.warn,
    });
  } catch {
    deps.warn({
      event: "apple_token_revoke",
      outcome: "failed",
      reason: "unexpected_error",
    });
  }

  // Auth-user cascades remove app data atomically and bypass exhausted write budgets.
  try {
    const { error: deleteError } = await deps.deleteAuthUser(user.id);
    if (deleteError) throw deleteError;
  } catch (deleteError) {
    logAuthDeleteFailure(deleteError);
    return new Response("Could not delete account", {
      status: 500,
      headers: corsHeaders,
    });
  }

  return Response.json({
    ok: true,
    ...(appleRevocation !== "not_applicable" ? { appleRevocation } : {}),
  }, { headers: jsonHeaders() });
}
