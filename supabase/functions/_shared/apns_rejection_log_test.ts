import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { deliverWithRetries } from "./push_helpers.ts";

const originalServe = Deno.serve;
const { sendOnce } = await (async () => {
  try {
    Deno.serve = (() => ({})) as unknown as typeof Deno.serve;
    return await import("../send-reminder-push/index.ts");
  } finally {
    Deno.serve = originalServe;
  }
})();

for (
  const { name, body, reason, expected } of [
    {
      name: "allowlisted reason",
      body:
        '{"reason":"Unregistered","timestamp":123,"detail":"private diagnostic"}',
      reason: "Unregistered",
      expected: "Unregistered",
    },
    {
      name: "unrecognized reason",
      body: '{"reason":"private diagnostic"}',
      reason: "private diagnostic",
      expected: "unknown",
    },
    {
      name: "malformed body",
      body: "private diagnostic",
      reason: "",
      expected: "unknown",
    },
  ]
) {
  Deno.test(`APNs rejection logs only status and safe reason: ${name}`, async () => {
    const logged: unknown[][] = [];
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    try {
      globalThis.fetch = () =>
        Promise.resolve(new Response(body, { status: 410 }));
      console.error = (...args: unknown[]) => logged.push(args);
      const result = await sendOnce({
        assertCurrent: () => {},
        host: "https://apns.invalid",
        token: "test-token",
        headers: {},
        body: "{}",
      });
      assertEquals(result, {
        kind: "prune",
        status: 410,
        reason,
        ...(expected === "Unregistered" ? { invalidatedAtMs: 123 } : {}),
      });
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
    }
    assertEquals(logged, [["APNs rejected push", 410, expected]]);
  });
}

Deno.test("APNs transport rejects redirects and preserves uncertain delivery", async () => {
  const originalFetch = globalThis.fetch;
  const requests: (RequestInit | undefined)[] = [];
  let prunes = 0;
  try {
    globalThis.fetch = (_url, init) => {
      requests.push(init);
      return Promise.reject(new TypeError("Redirect disallowed"));
    };
    const result = await deliverWithRetries({
      headers: {},
      stopOnUncertainDelivery: true,
      send: (headers) =>
        sendOnce({
          assertCurrent: () => {},
          host: "https://apns.invalid",
          token: "test-token",
          headers,
          body: "{}",
        }),
      nextJwt: () => Promise.reject(new Error("Unexpected JWT refresh")),
      onExpiredJwt: () => {},
      onPrune: () => {
        prunes++;
        return Promise.resolve("pruned");
      },
      sleep: () => Promise.reject(new Error("Unexpected retry")),
    });
    assertEquals(requests.length, 1);
    assertEquals(requests[0]?.redirect, "error");
    assertEquals(result, "retryable");
    assertEquals(prunes, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("APNs direct 200 remains sent", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = () =>
      Promise.resolve(new Response(null, { status: 200 }));
    assertEquals(
      await sendOnce({
        assertCurrent: () => {},
        host: "https://apns.invalid",
        token: "test-token",
        headers: {},
        body: "{}",
      }),
      { kind: "sent" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
