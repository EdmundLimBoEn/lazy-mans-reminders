/// <reference lib="dom" />
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { DeviceRow } from "./device_delivery.ts";

Deno.test("legacy refresh pages through capped device registrations", async (t) => {
  const originalGet = Deno.env.get;
  const originalServe = Deno.serve;
  const originalFetch = globalThis.fetch;
  let handler!: (request: Request) => Promise<Response>;
  const key = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const der = await crypto.subtle.exportKey("pkcs8", key.privateKey);
  const env: Record<string, string> = {
    WEBHOOK_SECRET: "test-secret",
    SUPABASE_URL: "https://test.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-key",
    APNS_KEY_ID: "test-id",
    APNS_TEAM_ID: "test-team",
    APNS_TOPIC: "test.topic",
    APNS_PRIVATE_KEY: btoa(String.fromCharCode(...new Uint8Array(der))),
  };
  const devices: DeviceRow[] = Array.from({ length: 5 }, (_, i) => ({
    token: String(i + 1).repeat(64),
    user_id: `22222222-2222-4222-8222-22222222222${i % 2}`,
    environment: "development",
    updated_at: new Date().toISOString(),
    push_to_start_token: null,
    activity_push_token: String(i + 1).repeat(64),
    activity_started_at: new Date().toISOString(),
    retiring_activity_push_token: null,
  }));
  const visited: string[] = [];
  const sent: string[] = [];
  const cursors: (string | null)[] = [];
  const orders: (string | null)[] = [];
  let failSecondPage = false;
  Deno.env.get = (name) => env[name];
  Deno.serve = ((callback: typeof handler) => {
    handler = callback;
    return {};
  }) as typeof Deno.serve;
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input));
    const respond = (body: unknown, status = 200) =>
      Promise.resolve(Response.json(body, { status }));
    if (url.hostname === "api.sandbox.push.apple.com") {
      sent.push(url.pathname.split("/").at(-1)!);
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    assertEquals(url.hostname, "test.invalid");
    switch (url.pathname) {
      case "/rest/v1/device_tokens": {
        const token = url.searchParams.get("token");
        if (token?.startsWith("eq.")) {
          return respond(
            devices.filter((device) => device.token === token.slice(3)),
          );
        }
        assertEquals(
          url.searchParams.get("or"),
          "(push_to_start_token.not.is.null,activity_push_token.not.is.null,retiring_activity_push_token.not.is.null)",
        );
        cursors.push(token);
        orders.push(url.searchParams.get("order"));
        if (failSecondPage && cursors.length === 2) {
          return respond({ code: "42501", message: "test page failure" }, 403);
        }
        return respond(
          devices.filter((device) => !token || device.token > token.slice(3))
            .slice(0, 2),
        );
      }
      case "/rest/v1/rpc/claim_device_delivery":
        visited.push(JSON.parse(String(init?.body)).p_device_token);
        return respond(true);
      case "/rest/v1/rpc/release_device_delivery":
        return respond(null);
      case "/rest/v1/reminders":
        return respond([{ text: "Milk" }]);
      case "/rest/v1/lock_screen_prefs":
        return respond([{ max_lines: 5 }]);
      default:
        throw new Error(`Unexpected test request: ${url.pathname}`);
    }
  };

  const invoke = () =>
    handler(
      new Request("https://function.invalid", {
        method: "POST",
        headers: { "x-webhook-secret": "test-secret" },
        body: JSON.stringify({ type: "live_activity_refresh" }),
      }),
    );

  try {
    await import("../send-reminder-push/index.ts");
    await t.step("refresh visits all five devices exactly once", async () => {
      const response = await invoke();
      assertEquals(response.status, 200);
      assertEquals(visited.sort(), devices.map((device) => device.token));
      assertEquals(sent.sort(), devices.map((device) => device.token));
      assertEquals(await response.json(), { sent: 5, failed: 0, retryable: 0 });
      assertEquals(cursors, [
        null,
        `gt.${devices[1].token}`,
        `gt.${devices[3].token}`,
        `gt.${devices[4].token}`,
      ]);
      assertEquals(orders, Array(4).fill("token.asc"));
    });
    await t.step(
      "second page failure reports retryable HTTP failure",
      async () => {
        cursors.length =
          orders.length =
          visited.length =
          sent.length =
            0;
        failSecondPage = true;
        const response = await invoke();
        assertEquals(response.status, 500);
        assertEquals(await response.text(), "Could not load device tokens");
        assertEquals(cursors.length, 2);
        assertEquals(visited, []);
        assertEquals(sent, []);
      },
    );
  } finally {
    Deno.env.get = originalGet;
    Deno.serve = originalServe;
    globalThis.fetch = originalFetch;
  }
});
