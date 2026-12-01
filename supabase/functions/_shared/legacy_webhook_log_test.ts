import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

let handler!: (request: Request) => Response | Promise<Response>;
const originalServe = Deno.serve;
try {
  Deno.serve = ((callback: typeof handler) => {
    handler = callback;
    return {};
  }) as unknown as typeof Deno.serve;
  await import("../send-reminder-push/index.ts");
} finally {
  Deno.serve = originalServe;
}

const userId = "22222222-2222-4222-8222-222222222222";
for (const path of ["refresh", "user"] as const) {
  for (const code of ["42501", "dummy-postgrest-sentinel"]) {
    Deno.test(`legacy ${path} webhook redacts device lookup diagnostics (${code === "42501" ? "known" : "unknown"} code)`, async () => {
      const key = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      const der = await crypto.subtle.exportKey("pkcs8", key.privateKey);
      const env: Record<string, string> = {
        WEBHOOK_SECRET: "test-webhook",
        SUPABASE_URL: "https://database.invalid",
        SUPABASE_SERVICE_ROLE_KEY: "test-key",
        APNS_KEY_ID: "test-id",
        APNS_TEAM_ID: "test-team",
        APNS_PRIVATE_KEY: btoa(String.fromCharCode(...new Uint8Array(der))),
        APNS_TOPIC: "test.topic",
      };
      const sentinel = "dummy-postgrest-sentinel";
      const logged: unknown[][] = [];
      const requests: URL[] = [];
      const originalGet = Deno.env.get;
      const originalFetch = globalThis.fetch;
      const originalError = console.error;
      try {
        Deno.env.get = (name) => env[name];
        globalThis.fetch = (input) => {
          requests.push(new URL(String(input)));
          return Promise.resolve(Response.json({
            code,
            message: sentinel,
            details: sentinel,
            hint: sentinel,
          }, { status: 403 }));
        };
        console.error = (...args: unknown[]) => logged.push(args);
        const response = await handler(
          new Request("https://webhook.invalid", {
            method: "POST",
            headers: { "x-webhook-secret": "test-webhook" },
            body: JSON.stringify(
              path === "refresh" ? { type: "live_activity_refresh" } : {
                type: "INSERT",
                table: "reminders",
                schema: "public",
                record: {
                  id: "11111111-1111-4111-8111-111111111111",
                  user_id: userId,
                  text: "Test",
                },
              },
            ),
          }),
        );
        assertEquals(response.status, 500);
        assertEquals(await response.text(), "Could not load device tokens");
      } finally {
        Deno.env.get = originalGet;
        globalThis.fetch = originalFetch;
        console.error = originalError;
      }
      assertEquals(requests.length, 1);
      assertEquals(requests[0].pathname, "/rest/v1/device_tokens");
      assertEquals(
        path === "refresh"
          ? requests[0].searchParams.has("or")
          : requests[0].searchParams.get("user_id") === `eq.${userId}`,
        true,
      );
      assertEquals(Deno.inspect(logged).includes(sentinel), false);
      assertEquals(logged, [[
        "Could not load device tokens",
        code === "42501" ? code : "unknown",
      ]]);
    });
  }
}
