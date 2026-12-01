import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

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
