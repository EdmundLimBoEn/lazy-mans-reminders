import { exportJWK, generateKeyPair, SignJWT } from "npm:jose@6.2.10";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.112.1";
import {
  assertEquals,
  assertExists,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  APPLE_AUDIENCE,
  APPLE_CLIENT_SECRET_MAX_TTL_SECONDS,
  APPLE_KEYS_URL,
  APPLE_REVOKE_URL,
  APPLE_TOKEN_URL,
  mintAppleClientSecret,
} from "../_shared/apple_token_revoke.ts";
import { getDeleteAccountUser } from "./get_user.ts";
import {
  type DeleteAccountDeps,
  type DeleteAccountUser,
  handleDeleteAccount,
  MAX_DELETION_BODY_BYTES,
} from "./handler.ts";

const TEST_P256_PKCS8 = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgSgeLQ0cR6baPkocl
/Bn1F2PFdq0Vo/tI8qb5R3bBft2hRANCAATr7IIDJQ+sWtH91oiDZG+a9CyGC7LU
3d85+GBh9tRijHXF1qV2gNx6ghjmMlknjc1qvwtJAZo0zy4ELEqhkxV5
-----END PRIVATE KEY-----`;

const NOW_SECONDS = 1_700_000_000;
const APPLE_CLIENT_ID = "systems.edmundlim.LazyMansReminders";
const APPLE_TEAM_ID = "TEAMID1234";
const APPLE_KEY_ID = "KEYID12345";
const APPLE_SUBJECT = "linked-apple-subject";
const appleUser: DeleteAccountUser = {
  id: "11111111-1111-4111-8111-111111111111",
  identities: [{
    provider: "apple",
    identity_data: { sub: APPLE_SUBJECT },
  }],
};

const signingKeys = await generateKeyPair("RS256");
const publicJwk = {
  ...await exportJWK(signingKeys.publicKey),
  kid: "test-apple-key",
  alg: "RS256",
};

function appleIdToken(claims: Record<string, unknown> = {}) {
  return new SignJWT({
    iss: APPLE_AUDIENCE,
    aud: APPLE_CLIENT_ID,
    sub: APPLE_SUBJECT,
    iat: NOW_SECONDS,
    exp: NOW_SECONDS + 600,
    ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: publicJwk.kid })
    .sign(signingKeys.privateKey);
}

const validIdToken = await appleIdToken();

const googleUser: DeleteAccountUser = {
  id: "22222222-2222-4222-8222-222222222222",
  identities: [{ provider: "google" }],
};

type AppleCall = {
  url: string;
  body: string;
  contentType: string | null;
};

function supabaseEnv(): Record<string, string> {
  return {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
  };
}

function appleEnv(): Record<string, string> {
  return {
    ...supabaseEnv(),
    APPLE_TEAM_ID,
    APPLE_KEY_ID,
    APPLE_CLIENT_ID,
    APPLE_PRIVATE_KEY: TEST_P256_PKCS8,
  };
}

function decodeJwt(
  jwt: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const [headerPart, payloadPart] = jwt.split(".");
  const decode = (part: string) => {
    const padded = part.replaceAll("-", "+").replaceAll("_", "/");
    const pad = "=".repeat((4 - padded.length % 4) % 4);
    return JSON.parse(atob(padded + pad)) as Record<string, unknown>;
  };
  return { header: decode(headerPart), payload: decode(payloadPart) };
}

function form(body: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(body));
}

async function runDelete(input: {
  user: DeleteAccountUser | null;
  getUser?: DeleteAccountDeps["getUser"];
  body?: unknown;
  rawBody?: BodyInit;
  env?: Record<string, string | undefined>;
  token?: Response | ((body: string) => Response);
  revoke?: Response | ((body: string) => Response);
  keys?: Response;
  grants?: { ok: false; reason: "incomplete" | "unreachable" };
  authError?: unknown;
  authRejection?: unknown;
  throwToken?: boolean;
  hangToken?: boolean;
}): Promise<{
  response: Response;
  appleCalls: AppleCall[];
  warnings: Record<string, unknown>[];
  deletedTables: string[];
  deletedUserId: string | null;
  grantCleanupCalls: number;
}> {
  const appleCalls: AppleCall[] = [];
  const warnings: Record<string, unknown>[] = [];
  const deletedTables: string[] = [];
  let grantCleanupCalls = 0;
  let deletedUserId: string | null = null;
  const envMap = input.env ?? appleEnv();

  const fetchImpl: typeof fetch = (requestUrl, init) => {
    const url = String(requestUrl);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    if (url.startsWith("https://appleid.apple.com/")) {
      appleCalls.push({
        url,
        body,
        contentType: headers.get("content-type"),
      });
      if (url === APPLE_TOKEN_URL) {
        if (input.hangToken) {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Timed out", "AbortError")),
              { once: true },
            );
          });
        }
        if (input.throwToken) return Promise.reject(new Error("network down"));
        const token = input.token ??
          Response.json({
            access_token: "access-token",
            refresh_token: "refresh-token",
            id_token: validIdToken,
          });
        return Promise.resolve(
          typeof token === "function" ? token(body) : token,
        );
      }
      if (url === APPLE_REVOKE_URL) {
        const revoke = input.revoke ?? new Response(null, { status: 200 });
        return Promise.resolve(
          typeof revoke === "function" ? revoke(body) : revoke,
        );
      }
      if (url === APPLE_KEYS_URL) {
        return Promise.resolve(
          input.keys ?? Response.json({ keys: [publicJwk] }),
        );
      }
      return Promise.resolve(
        new Response("unexpected apple url", { status: 500 }),
      );
    }
    return Promise.resolve(new Response("unexpected url", { status: 500 }));
  };

  // Trap the old pre-cascade DELETE path: an exhausted budget must not block auth deletion.
  const deps: DeleteAccountDeps & {
    deleteRows: (table: string, userId: string) => Promise<{ error: unknown }>;
  } = {
    env: (name) => envMap[name],
    fetchImpl,
    nowSeconds: () => NOW_SECONDS,
    warn: (payload) => warnings.push(payload),
    getUser: input.getUser ?? (() => Promise.resolve({ user: input.user })),
    revokeGrants: () => {
      grantCleanupCalls++;
      return Promise.resolve(input.grants ?? { ok: true });
    },
    deleteRows: (table, _userId) => {
      deletedTables.push(table);
      return Promise.resolve({
        error: "rate_limited",
      });
    },
    deleteAuthUser: (userId) => {
      assertEquals(grantCleanupCalls, 1);
      if (input.authRejection !== undefined) {
        return Promise.reject(input.authRejection);
      }
      if (!input.authError) deletedUserId = userId;
      return Promise.resolve({ error: input.authError ?? null });
    },
  };

  const headers: Record<string, string> = {
    Authorization: "Bearer user-jwt",
  };
  let requestBody = input.rawBody;
  if (input.body !== undefined) {
    headers["Content-Type"] = "application/json";
    requestBody = JSON.stringify(input.body);
  }

  const response = await handleDeleteAccount(
    new Request("https://example.supabase.co/functions/v1/delete-account", {
      method: "POST",
      headers,
      body: requestBody,
    }),
    deps,
  );

  return {
    response,
    appleCalls,
    warnings,
    deletedTables,
    deletedUserId,
    grantCleanupCalls,
  };
}

async function assertDeleted(
  result: Awaited<ReturnType<typeof runDelete>>,
  userId: string,
) {
  assertEquals(result.response.status, 200);
  const body = await result.response.json();
  assertEquals(body.ok, true);
  if (userId === appleUser.id) {
    assertEquals(
      body.appleRevocation,
      result.warnings.length ? "manual_required" : "revoked",
    );
  } else {
    assertEquals(body.appleRevocation, undefined);
  }
  assertEquals(result.deletedTables, []);
  assertEquals(result.deletedUserId, userId);
}

Deno.test("account-deletion preflight allows the web client's request headers", async () => {
  let post: Request | undefined;
  const client = createClient("https://example.supabase.co", "test-anon-key", {
    global: {
      headers: { "x-notepad-client": "web" },
      fetch: (input, init) => {
        post = new Request(input, init);
        return Promise.resolve(Response.json({ ok: true }));
      },
    },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { error } = await client.functions.invoke("delete-account", {
    method: "POST",
    body: { expectedUserId: googleUser.id },
  });
  assertEquals(error, null);
  assertExists(post);
  assertEquals(post.headers.get("x-notepad-client"), "web");

  // The SDK headers, including the JSON content type, are not CORS-safelisted.
  const requestedHeaders = [...post.headers.keys()];
  const unexpected = () => {
    throw new Error("Preflights must not use deletion dependencies");
  };
  const response = await handleDeleteAccount(
    new Request(post.url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://board.example.com",
        "Access-Control-Request-Method": post.method,
        "Access-Control-Request-Headers": requestedHeaders.join(", "),
      },
    }),
    {
      env: unexpected,
      fetchImpl: unexpected,
      nowSeconds: unexpected,
      warn: unexpected,
      getUser: unexpected,
      deleteAuthUser: unexpected,
    },
  );

  assertEquals(response.status, 200);
  const allowedHeaders = response.headers.get("Access-Control-Allow-Headers");
  assertExists(allowedHeaders);
  const allowed = allowedHeaders.toLowerCase().split(",").map((name) =>
    name.trim()
  );
  assertEquals(requestedHeaders.filter((name) => !allowed.includes(name)), []);
});

Deno.test("Apple client secret JWT uses ES256 claims Apple requires", async () => {
  const jwt = await mintAppleClientSecret({
    config: {
      teamId: APPLE_TEAM_ID,
      keyId: APPLE_KEY_ID,
      privateKey: TEST_P256_PKCS8,
      clientId: APPLE_CLIENT_ID,
    },
    nowSeconds: NOW_SECONDS,
  });
  const { header, payload } = decodeJwt(jwt);
  assertEquals(header.alg, "ES256");
  assertEquals(header.kid, APPLE_KEY_ID);
  assertEquals(payload.iss, APPLE_TEAM_ID);
  assertEquals(payload.aud, APPLE_AUDIENCE);
  assertEquals(payload.sub, APPLE_CLIENT_ID);
  assertEquals(payload.iat, NOW_SECONDS);
  assertEquals(typeof payload.exp, "number");
  const exp = payload.exp as number;
  assertEquals(exp > NOW_SECONDS, true);
  assertEquals(exp - NOW_SECONDS <= APPLE_CLIENT_SECRET_MAX_TTL_SECONDS, true);
});

Deno.test("Apple users exchange the authorization code then revoke the refresh token", async () => {
  const result = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "auth-code-from-ios" },
  });
  await assertDeleted(result, appleUser.id);
  assertEquals(result.warnings, []);
  assertEquals(result.appleCalls.map((call) => call.url), [
    APPLE_TOKEN_URL,
    APPLE_KEYS_URL,
    APPLE_REVOKE_URL,
  ]);

  const tokenCall = result.appleCalls[0];
  assertEquals(tokenCall.contentType, "application/x-www-form-urlencoded");
  const tokenForm = form(tokenCall.body);
  assertEquals(tokenForm.client_id, APPLE_CLIENT_ID);
  assertEquals(tokenForm.code, "auth-code-from-ios");
  assertEquals(tokenForm.grant_type, "authorization_code");
  assertExists(tokenForm.client_secret);
  const { header, payload } = decodeJwt(tokenForm.client_secret);
  assertEquals(header.alg, "ES256");
  assertEquals(header.kid, APPLE_KEY_ID);
  assertEquals(payload.iss, APPLE_TEAM_ID);
  assertEquals(payload.aud, APPLE_AUDIENCE);
  assertEquals(payload.sub, APPLE_CLIENT_ID);
  assertEquals(payload.iat, NOW_SECONDS);
  const exp = payload.exp as number;
  assertEquals(exp - NOW_SECONDS <= APPLE_CLIENT_SECRET_MAX_TTL_SECONDS, true);

  const revokeCall = result.appleCalls[2];
  assertEquals(revokeCall.contentType, "application/x-www-form-urlencoded");
  const revokeForm = form(revokeCall.body);
  assertEquals(revokeForm.client_id, APPLE_CLIENT_ID);
  assertEquals(revokeForm.token, "refresh-token");
  assertEquals(revokeForm.token_type_hint, "refresh_token");
  assertEquals(revokeForm.client_secret, tokenForm.client_secret);
});

Deno.test("Apple revoke falls back to the access token when no refresh token is returned", async () => {
  const result = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "auth-code-from-ios" },
    token: Response.json({
      access_token: "only-access",
      id_token: validIdToken,
    }),
  });
  await assertDeleted(result, appleUser.id);
  const revokeForm = form(result.appleCalls[2].body);
  assertEquals(revokeForm.token, "only-access");
  assertEquals(revokeForm.token_type_hint, "access_token");
});

for (
  const { name, subjects, expected } of [
    {
      name: "matching first subject",
      subjects: [APPLE_SUBJECT, "second-subject"],
      expected: "manual_required",
    },
    {
      name: "matching last subject",
      subjects: ["second-subject", APPLE_SUBJECT],
      expected: "manual_required",
    },
    {
      name: "duplicate subject",
      subjects: [APPLE_SUBJECT, APPLE_SUBJECT],
      expected: "revoked",
    },
    {
      name: "missing subject alongside a match",
      subjects: [undefined, APPLE_SUBJECT],
      expected: "manual_required",
    },
  ]
) {
  Deno.test(`linked Apple identities with a ${name} revoke the matched token`, async () => {
    const result = await runDelete({
      user: {
        ...appleUser,
        identities: subjects.map((sub) => ({
          provider: "apple",
          identity_data: { sub },
        })),
      },
      body: { appleAuthorizationCode: "code" },
    });
    assertEquals(result.appleCalls.map((call) => call.url), [
      APPLE_TOKEN_URL,
      APPLE_KEYS_URL,
      APPLE_REVOKE_URL,
    ]);
    assertEquals(form(result.appleCalls[2].body).token, "refresh-token");
    assertEquals(await result.response.json(), {
      ok: true,
      appleRevocation: expected,
    });
    assertEquals(result.deletedUserId, appleUser.id);
  });
}

Deno.test("a different Apple subject cannot be revoked for the authenticated account", async () => {
  for (
    const tokens of [
      { refresh_token: "other-refresh", access_token: "other-access" },
      { access_token: "other-access" },
    ]
  ) {
    const result = await runDelete({
      user: {
        ...appleUser,
        identities: [
          { provider: "google", identity_data: { sub: "other-apple-subject" } },
          ...appleUser.identities!,
          { provider: "apple", identity_data: { sub: "second-subject" } },
        ],
      },
      body: {
        appleAuthorizationCode: "other-account-code",
        // Request data must never supply the trusted Apple subject.
        appleSubject: "other-apple-subject",
      },
      token: Response.json({
        ...tokens,
        id_token: await appleIdToken({ sub: "other-apple-subject" }),
      }),
    });
    assertEquals(await result.response.json(), {
      ok: true,
      appleRevocation: "manual_required",
    });
    assertEquals(result.deletedUserId, appleUser.id);
    assertEquals(result.appleCalls.map((call) => call.url), [
      APPLE_TOKEN_URL,
      APPLE_KEYS_URL,
    ]);
    assertEquals(result.warnings, [{
      event: "apple_token_revoke",
      outcome: "skipped",
      reason: "apple_identity_invalid",
      endpoint: "token",
    }]);
  }
});

const invalidIdentityTokens: Record<string, () => Promise<unknown>> = {
  missing: () => Promise.resolve(undefined),
  malformed: () => Promise.resolve("not-a-jwt"),
  "wrong issuer": () => appleIdToken({ iss: "https://other.example" }),
  "wrong audience": () => appleIdToken({ aud: "other-client" }),
  expired: () => appleIdToken({ exp: NOW_SECONDS }),
  "missing expiry": () => appleIdToken({ exp: undefined }),
  "missing subject": () => appleIdToken({ sub: undefined }),
  "wrong subject type": () => appleIdToken({ sub: 123 }),
  "future validity": () => appleIdToken({ nbf: NOW_SECONDS + 600 }),
  "invalid signature": async () => {
    const otherKeys = await generateKeyPair("RS256");
    return new SignJWT(decodeJwt(validIdToken).payload)
      .setProtectedHeader({ alg: "RS256", kid: publicJwk.kid })
      .sign(otherKeys.privateKey);
  },
  "unknown signing key": () =>
    new SignJWT(decodeJwt(validIdToken).payload)
      .setProtectedHeader({ alg: "RS256", kid: "unknown" })
      .sign(signingKeys.privateKey),
  unsigned: () => {
    const payload = validIdToken.split(".")[1];
    return Promise.resolve(`${btoa('{"alg":"none"}')}.${payload}.`);
  },
};

for (const [name, token] of Object.entries(invalidIdentityTokens)) {
  Deno.test(`Apple revocation rejects an identity token with ${name}`, async () => {
    const result = await runDelete({
      user: appleUser,
      body: { appleAuthorizationCode: "code" },
      token: Response.json({
        refresh_token: "refresh-token",
        id_token: await token(),
      }),
    });
    assertEquals(await result.response.json(), {
      ok: true,
      appleRevocation: "manual_required",
    });
    assertEquals(result.deletedUserId, appleUser.id);
    assertEquals(
      result.appleCalls.some((call) => call.url === APPLE_REVOKE_URL),
      false,
    );
    assertEquals(result.warnings[0]?.reason, "apple_identity_invalid");
  });
}

Deno.test("Apple users without a linked subject require manual revocation", async () => {
  for (
    const identities of [
      undefined,
      [{ provider: "apple" }],
      [{ provider: "apple", identity_data: { sub: "" } }],
      [{ provider: "apple", identity_data: { sub: 123 } }],
      [{ provider: "google", identity_data: { sub: APPLE_SUBJECT } }],
    ]
  ) {
    const result = await runDelete({
      user: {
        ...appleUser,
        identities,
        app_metadata: { providers: ["apple"] },
      },
      body: { appleAuthorizationCode: "code" },
    });
    assertEquals(await result.response.json(), {
      ok: true,
      appleRevocation: "manual_required",
    });
    assertEquals(result.deletedUserId, appleUser.id);
    assertEquals(result.appleCalls, []);
    assertEquals(result.warnings[0]?.reason, "apple_identity_missing");
  }
});

Deno.test("Apple signing key outages skip revocation and preserve deletion", async () => {
  const result = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "code" },
    keys: new Response(null, { status: 503 }),
  });
  assertEquals(await result.response.json(), {
    ok: true,
    appleRevocation: "manual_required",
  });
  assertEquals(result.deletedUserId, appleUser.id);
  assertEquals(result.appleCalls.map((call) => call.url), [
    APPLE_TOKEN_URL,
    APPLE_KEYS_URL,
  ]);
});

Deno.test("Apple HTTP 400 still deletes the account", async () => {
  const tokenFailure = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "auth-code-from-ios" },
    token: Response.json({ error: "invalid_grant" }, { status: 400 }),
  });
  await assertDeleted(tokenFailure, appleUser.id);
  assertEquals(tokenFailure.warnings[0], {
    event: "apple_token_revoke",
    outcome: "failed",
    reason: "apple_http_error",
    status: 400,
    endpoint: "token",
    appleError: "invalid_grant",
  });
  assertEquals(tokenFailure.appleCalls.map((call) => call.url), [
    APPLE_TOKEN_URL,
  ]);

  const revokeFailure = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "auth-code-from-ios" },
    revoke: Response.json({ error: "invalid_request" }, { status: 400 }),
  });
  await assertDeleted(revokeFailure, appleUser.id);
  assertEquals(revokeFailure.warnings[0]?.endpoint, "revoke");
  assertEquals(revokeFailure.warnings[0]?.status, 400);
  assertEquals(revokeFailure.warnings[0]?.appleError, "invalid_request");
  assertEquals(revokeFailure.deletedUserId, appleUser.id);
});

for (const endpoint of ["token", "revoke"] as const) {
  Deno.test(`Apple ${endpoint} warnings omit unrecognized upstream errors`, async () => {
    const result = await runDelete({
      user: appleUser,
      body: { appleAuthorizationCode: "auth-code-from-ios" },
      [endpoint]: Response.json({ error: "invalid_grant: diagnostic-marker" }, {
        status: 400,
      }),
    });

    await assertDeleted(result, appleUser.id);
    assertEquals(JSON.parse(JSON.stringify(result.warnings)), [{
      event: "apple_token_revoke",
      outcome: "failed",
      reason: "apple_http_error",
      status: 400,
      endpoint,
    }]);
  });
}

Deno.test("missing Apple secrets still delete the account", async () => {
  const result = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "auth-code-from-ios" },
    env: supabaseEnv(),
  });
  await assertDeleted(result, appleUser.id);
  assertEquals(result.appleCalls, []);
  assertEquals(result.warnings[0], {
    event: "apple_token_revoke",
    outcome: "skipped",
    reason: "missing_secrets",
    missing: [
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
      "APPLE_CLIENT_ID",
    ],
  });
});

Deno.test("non-Apple users skip token revocation", async () => {
  const result = await runDelete({
    user: googleUser,
    body: { appleAuthorizationCode: "should-be-ignored" },
  });
  await assertDeleted(result, googleUser.id);
  assertEquals(result.appleCalls, []);
  assertEquals(result.warnings, []);
});

Deno.test("Apple users without an authorization code skip revocation and still delete", async () => {
  const result = await runDelete({ user: appleUser });
  await assertDeleted(result, appleUser.id);
  assertEquals(result.appleCalls, []);
  assertEquals(result.warnings[0], {
    event: "apple_token_revoke",
    outcome: "skipped",
    reason: "no_authorization_code",
  });
});

Deno.test("transient revocation failures retry the same refresh token without reusing the code", async () => {
  let attempts = 0;
  const result = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "single-use-code" },
    revoke: () =>
      ++attempts < 3 ? new Response(null, { status: 503 }) : new Response(null),
  });
  await assertDeleted(result, appleUser.id);
  assertEquals(result.appleCalls.map((call) => call.url), [
    APPLE_TOKEN_URL,
    APPLE_KEYS_URL,
    APPLE_REVOKE_URL,
    APPLE_REVOKE_URL,
    APPLE_REVOKE_URL,
  ]);
  assertEquals(
    result.appleCalls.slice(2).map((call) => form(call.body).token),
    ["refresh-token", "refresh-token", "refresh-token"],
  );
});

Deno.test("revocation network failure recovers with the exchanged token", async () => {
  let attempts = 0;
  const result = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "code" },
    revoke: () => {
      if (++attempts === 1) throw new Error("network down");
      return new Response(null);
    },
  });
  await assertDeleted(result, appleUser.id);
  assertEquals(attempts, 2);
});

Deno.test("exhausted revocation retries and code exchange outages preserve deletion with manual guidance", async () => {
  for (const throwToken of [false, true]) {
    const result = await runDelete({
      user: appleUser,
      body: { appleAuthorizationCode: "code" },
      throwToken,
      revoke: () => new Response(null, { status: 503 }),
    });
    await assertDeleted(result, appleUser.id);
    assertEquals(result.appleCalls.length, throwToken ? 1 : 5);
    assertEquals(result.warnings.length, 1);
    assertEquals(
      result.warnings[0]?.reason,
      throwToken ? "apple_network_error" : "apple_http_error",
    );
    assertEquals(result.warnings[0]?.endpoint, throwToken ? "token" : "revoke");
    assertEquals(
      JSON.stringify(result.warnings).includes("refresh-token"),
      false,
    );
  }
});

Deno.test("OAuth cleanup failure stops before Apple code exchange or account deletion", async () => {
  for (const reason of ["incomplete", "unreachable"] as const) {
    const result = await runDelete({
      user: appleUser,
      body: { appleAuthorizationCode: "single-use-code" },
      grants: { ok: false, reason },
    });
    assertEquals(result.response.status, 503);
    assertEquals(result.grantCleanupCalls, 1);
    assertEquals(result.appleCalls.map((call) => call.url), []);
    assertEquals(result.deletedTables, []);
    assertEquals(result.deletedUserId, null);
  }
});

Deno.test("account deletion relies on auth cascades when direct row deletion is rate limited", async () => {
  await assertDeleted(await runDelete({ user: googleUser }), googleUser.id);
});

Deno.test("auth deletion failures never report success", async () => {
  const authFailure = await runDelete({
    user: googleUser,
    authError: "failed",
  });
  assertEquals(authFailure.response.status, 500);
  assertEquals(authFailure.deletedTables, []);
  assertEquals(authFailure.deletedUserId, null);
});

Deno.test("rejected auth deletion uses the sanitized 500 response and CORS", async () => {
  const diagnostic = "private diagnostic";
  const logged: unknown[][] = [];
  const originalError = console.error;
  try {
    console.error = (...args: unknown[]) => logged.push(args);
    const result = await runDelete({
      user: googleUser,
      authRejection: Object.assign(new Error(diagnostic), {
        status: 500,
        code: "unexpected_failure",
        details: diagnostic,
      }),
    });
    assertEquals(result.grantCleanupCalls, 1);
    assertEquals(result.deletedUserId, null);
    assertEquals(result.response.status, 500);
    assertEquals(await result.response.text(), "Could not delete account");
    assertEquals(
      result.response.headers.get("Access-Control-Allow-Origin"),
      "*",
    );
    assertEquals(
      result.response.headers.get("Access-Control-Allow-Headers"),
      "authorization, x-client-info, apikey, content-type, x-notepad-client",
    );
    assertEquals(result.warnings, []);
  } finally {
    console.error = originalError;
  }
  assertEquals(logged, [[
    "Could not delete auth user",
    500,
    "unexpected_failure",
  ]]);
});

Deno.test("an unresponsive Apple exchange times out without blocking deletion", async () => {
  const result = await runDelete({
    user: appleUser,
    body: { appleAuthorizationCode: "code" },
    hangToken: true,
  });
  await assertDeleted(result, appleUser.id);
  assertEquals(result.appleCalls.length, 1);
  assertEquals(result.warnings.length, 1);
});

Deno.test("unauthenticated requests cannot revoke Apple credentials or delete data", async () => {
  const result = await runDelete({
    user: null,
    body: { appleAuthorizationCode: "code" },
  });
  assertEquals(result.response.status, 401);
  assertEquals(result.appleCalls, []);
  assertEquals(result.deletedTables, []);
  assertEquals(result.deletedUserId, null);
});

for (
  const { name, authResponse, expectedStatus } of [
    {
      name: "a revoked session",
      authResponse: () =>
        Response.json({ error_code: "session_not_found" }, { status: 403 }),
      expectedStatus: 401,
    },
    {
      name: "an Auth rate limit",
      authResponse: () =>
        Response.json({ error_code: "over_request_rate_limit" }, {
          status: 429,
        }),
      expectedStatus: 503,
    },
    {
      name: "an Auth rate limit with an empty body",
      authResponse: () => new Response(null, { status: 429 }),
      expectedStatus: 503,
    },
    {
      name: "an Auth outage",
      authResponse: () => new Response(null, { status: 503 }),
      expectedStatus: 503,
    },
  ]
) {
  Deno.test(`account deletion returns ${expectedStatus} for ${name} before cleanup`, async () => {
    const { SUPABASE_URL, SUPABASE_ANON_KEY } = supabaseEnv();
    const result = await runDelete({
      user: null,
      body: { appleAuthorizationCode: "code" },
      getUser: (authorization) =>
        getDeleteAccountUser(
          SUPABASE_URL,
          SUPABASE_ANON_KEY,
          authorization,
          (url, init) => {
            assertEquals(String(url), `${SUPABASE_URL}/auth/v1/user`);
            assertEquals(
              new Headers(init?.headers).get("Authorization"),
              "Bearer user-jwt",
            );
            return Promise.resolve(authResponse());
          },
        ),
    });
    assertEquals(result.response.status, expectedStatus);
    assertEquals(result.grantCleanupCalls, 0);
    assertEquals(result.appleCalls, []);
    assertEquals(result.deletedTables, []);
    assertEquals(result.deletedUserId, null);
  });
}

Deno.test("mismatched expected identity stops before any account cleanup", async () => {
  for (const expectedUserId of [googleUser.id, ""]) {
    const result = await runDelete({
      user: appleUser,
      body: { expectedUserId, appleAuthorizationCode: "code" },
    });
    assertEquals(result.response.status, 409);
    assertEquals(
      await result.response.text(),
      "Your signed-in account changed. Please reopen account deletion and try again.",
    );
    assertEquals(result.appleCalls, []);
    assertEquals(result.grantCleanupCalls, 0);
    assertEquals(result.deletedTables, []);
    assertEquals(result.deletedUserId, null);
  }
});

Deno.test("matching expected identity permits account deletion", async () => {
  await assertDeleted(
    await runDelete({
      user: googleUser,
      body: { expectedUserId: googleUser.id },
    }),
    googleUser.id,
  );
});

for (
  const rawBody of [
    '{"expectedUserId":',
    '{"appleAuthorizationCode":"code",',
    "{} trailing",
    " \n\t",
    "null",
    "[]",
    '[{"expectedUserId":"other-user"}]',
    '"text"',
    "42",
    "true",
    '{"expectedUserId":null}',
    '{"expectedUserId":123}',
    '{"expectedUserId":[]}',
    '{"appleAuthorizationCode":null}',
    '{"appleAuthorizationCode":123}',
    '{"appleAuthorizationCode":{}}',
  ]
) {
  Deno.test(`invalid deletion body is rejected: ${JSON.stringify(rawBody)}`, async () => {
    const result = await runDelete({ user: appleUser, rawBody });
    assertEquals(result.response.status, 400);
    assertEquals(
      result.response.headers.get("Access-Control-Allow-Origin"),
      "*",
    );
    assertEquals(result.appleCalls, []);
    assertEquals(result.grantCleanupCalls, 0);
    assertEquals(result.deletedTables, []);
    assertEquals(result.deletedUserId, null);
  });
}

Deno.test("intentionally empty native deletion requests remain supported", async () => {
  for (const rawBody of [undefined, "", "{}"]) {
    const result = await runDelete({ user: googleUser, rawBody });
    await assertDeleted(result, googleUser.id);
    assertEquals(result.grantCleanupCalls, 1);
  }
});

Deno.test("a deletion JSON body exactly at the byte limit still deletes", async () => {
  const padding = "a".repeat(MAX_DELETION_BODY_BYTES - '{"padding":""}'.length);
  const rawBody = JSON.stringify({ padding });
  assertEquals(
    new TextEncoder().encode(rawBody).length,
    MAX_DELETION_BODY_BYTES,
  );
  const result = await runDelete({ user: googleUser, rawBody });
  await assertDeleted(result, googleUser.id);
});

Deno.test("oversized deletion JSON is rejected before grant cleanup", async () => {
  const padding = "a".repeat(MAX_DELETION_BODY_BYTES);
  const result = await runDelete({
    user: googleUser,
    rawBody: JSON.stringify({ padding }),
  });
  assertEquals(result.response.status, 400);
  assertEquals(await result.response.text(), "Invalid deletion request body");
  assertEquals(result.grantCleanupCalls, 0);
  assertEquals(result.deletedUserId, null);
});

Deno.test("web Apple deletion without a code still reports missing configuration safely", async () => {
  const result = await runDelete({ user: appleUser, env: supabaseEnv() });
  await assertDeleted(result, appleUser.id);
  assertEquals(result.appleCalls, []);
  assertEquals(result.warnings, [{
    event: "apple_token_revoke",
    outcome: "skipped",
    reason: "missing_secrets",
    missing: [
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
      "APPLE_CLIENT_ID",
    ],
  }]);
});

for (
  const { name, error, status, reason } of [
    {
      name: "allowlisted SDK code",
      error: Object.assign(new Error("private diagnostic"), {
        status: 500,
        code: "unexpected_failure",
        details: "private diagnostic",
      }),
      status: 500,
      reason: "unexpected_failure",
    },
    {
      name: "unrecognized SDK code",
      error: {
        status: 403,
        code: "private diagnostic",
        message: "private diagnostic",
      },
      status: 403,
      reason: "unknown",
    },
    {
      name: "invalid SDK status and missing code",
      error: { status: "private diagnostic", message: "private diagnostic" },
      status: "unknown",
      reason: "unknown",
    },
  ]
) {
  Deno.test(`Account delete failure logs only status and safe reason: ${name}`, async () => {
    const logged: unknown[][] = [];
    const originalError = console.error;
    try {
      console.error = (...args: unknown[]) => logged.push(args);
      const { response } = await runDelete({
        user: googleUser,
        authError: error,
      });
      assertEquals(response.status, 500);
      assertEquals(await response.text(), "Could not delete account");
    } finally {
      console.error = originalError;
    }
    assertEquals(logged, [["Could not delete auth user", status, reason]]);
  });
}
