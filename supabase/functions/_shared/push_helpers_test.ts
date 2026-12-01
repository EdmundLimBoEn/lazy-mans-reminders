import {
  assertEquals,
  assertFalse,
  assertMatch,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  APNS_EXPIRATION_TTL_SECONDS,
  APNS_TOKEN_PATTERN,
  apnsCollapseId,
  apnsExpirationUnix,
  apnsHostForEnvironment,
  base64url,
  buildApnsHeaders,
  buildApnsPayload,
  classifyApnsResponse,
  classifyWebhookPayload,
  delayMsForAttempt,
  deliverWithRetries,
  parseApnsReason,
  UUID_PATTERN,
  webhookStatusForResults,
} from "./push_helpers.ts";

Deno.test("an expired provider JWT is replaced on the actual retry request", async () => {
  const seen: string[] = [];
  let invalidations = 0;
  const result = await deliverWithRetries({
    headers: { authorization: "bearer expired", "apns-topic": "board" },
    send: (headers) => {
      seen.push(headers.authorization);
      assertEquals(headers["apns-topic"], "board");
      return Promise.resolve(classifyApnsResponse(
        headers.authorization === "bearer fresh" ? 200 : 403,
        '{"reason":"ExpiredProviderToken"}',
      ));
    },
    nextJwt: () => Promise.resolve("fresh"),
    onExpiredJwt: () => {
      invalidations++;
    },
    onPrune: () => {
      throw new Error("Must not prune a valid destination");
    },
    sleep: () => Promise.resolve(),
  });
  assertEquals(result, "sent");
  assertEquals(seen, ["bearer expired", "bearer fresh"]);
  assertEquals(invalidations, 1);
});

Deno.test("invalid activity destinations remain distinguishable from configuration failures", async () => {
  for (const status of [410, 400]) {
    let pruned = 0;
    const result = await deliverWithRetries({
      headers: {},
      send: () =>
        Promise.resolve(classifyApnsResponse(
          status,
          status === 410
            ? '{"reason":"Unregistered"}'
            : '{"reason":"BadTopic"}',
        )),
      nextJwt: () => {
        throw new Error("Must not refresh JWT");
      },
      onExpiredJwt: () => {},
      onPrune: () => {
        pruned++;
        return Promise.resolve();
      },
      sleep: () => {
        throw new Error("Must not retry permanent responses");
      },
    });
    assertEquals(result, status === 410 ? "invalid" : "failed");
    assertEquals(pruned, status === 410 ? 1 : 0);
  }
});

Deno.test("transient push failures exhaust the bounded retry budget", async () => {
  const waits: number[] = [];
  let attempts = 0;
  const result = await deliverWithRetries({
    headers: {},
    send: () => {
      attempts++;
      return Promise.resolve(classifyApnsResponse(503, ""));
    },
    nextJwt: () => {
      throw new Error("Must not refresh JWT");
    },
    onExpiredJwt: () => {},
    onPrune: () => {
      throw new Error("Must not prune on an outage");
    },
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  assertEquals(result, "retryable");
  assertEquals(attempts, 3);
  assertEquals(waits, [200, 400]);
});

Deno.test("retryable APNs statuses never prune on conflicting body reasons", async () => {
  const cases = [
    { status: 429, reason: "BadDeviceToken" },
    { status: 503, reason: "BadDeviceToken" },
    { status: 500, reason: "Unregistered" },
    { status: 599, reason: "DeviceTokenNotForTopic" },
  ];

  for (const { status, reason } of cases) {
    let attempts = 0;
    let pruned = 0;
    const result = await deliverWithRetries({
      headers: {},
      send: () => {
        attempts++;
        return Promise.resolve(classifyApnsResponse(
          status,
          JSON.stringify({ reason }),
        ));
      },
      nextJwt: () => {
        throw new Error("Must not refresh JWT");
      },
      onExpiredJwt: () => {},
      onPrune: () => {
        pruned++;
        return Promise.resolve("pruned");
      },
      sleep: () => Promise.resolve(),
    });
    const label = `${status} ${reason}`;
    assertEquals(pruned, 0, label);
    assertEquals(result, "retryable", label);
    assertEquals(attempts, 3, label);
  }
});

Deno.test("base64url encodes without padding and uses URL-safe alphabet", () => {
  // "??>" base64 is "Pz4=" — should strip padding and keep URL-safe chars.
  assertEquals(base64url("?>"), "Pz4");
  assertEquals(base64url(new Uint8Array([0xff, 0xef])), "_-8");
});

Deno.test("UUID_PATTERN accepts common UUID versions used by Postgres", () => {
  assertMatch("11111111-1111-4111-8111-111111111111", UUID_PATTERN);
  assertFalse(UUID_PATTERN.test("not-a-uuid"));
  assertFalse(UUID_PATTERN.test("11111111-1111-9111-8111-111111111111")); // version nibble
});

Deno.test("APNS_TOKEN_PATTERN requires 64 hex chars", () => {
  const token = "a".repeat(64);
  assertMatch(token, APNS_TOKEN_PATTERN);
  assertFalse(APNS_TOKEN_PATTERN.test("a".repeat(63)));
  assertFalse(APNS_TOKEN_PATTERN.test("g".repeat(64)));
});

Deno.test("classifyWebhookPayload ignores events that are not reminder board changes", () => {
  assertEquals(
    classifyWebhookPayload({
      type: "INSERT",
      table: "lock_screen_prefs",
      schema: "public",
      record: { user_id: "22222222-2222-4222-8222-222222222222" },
    }),
    { ok: true, kind: "ignore" },
  );
});

Deno.test("classifyWebhookPayload accepts a valid INSERT", () => {
  assertEquals(
    classifyWebhookPayload({
      type: "INSERT",
      table: "reminders",
      schema: "public",
      record: {
        id: "11111111-1111-4111-8111-111111111111",
        user_id: "22222222-2222-4222-8222-222222222222",
        text: "Book dentist",
      },
    }),
    {
      ok: true,
      kind: "process",
      sendsAlert: true,
      userId: "22222222-2222-4222-8222-222222222222",
    },
  );
});

for (const field of ["id", "user_id"]) {
  for (const [label, value] of [
    ["object with null toString", { toString: null }],
    ["UUID array", ["11111111-1111-4111-8111-111111111111"]],
    ["null", null],
    ["number", 123],
    ["boolean", true],
    ["missing", undefined],
    ["invalid UUID string", "not-a-uuid"],
  ] as const) {
    Deno.test(`classifyWebhookPayload rejects INSERT ${field}: ${label}`, () => {
      const payload = JSON.parse(JSON.stringify({
        type: "INSERT",
        table: "reminders",
        schema: "public",
        record: {
          id: "11111111-1111-4111-8111-111111111111",
          user_id: "22222222-2222-4222-8222-222222222222",
          text: "Book dentist",
          [field]: value,
        },
      }));
      assertEquals(classifyWebhookPayload(payload), {
        ok: false,
        status: 400,
        message: "Invalid webhook payload",
      });
    });
  }
}

Deno.test("classifyWebhookPayload processes reminder UPDATE/DELETE without an alert", () => {
  const record = {
    id: "11111111-1111-4111-8111-111111111111",
    user_id: "22222222-2222-4222-8222-222222222222",
    text: "Book dentist",
  };
  assertEquals(
    classifyWebhookPayload({
      type: "UPDATE",
      table: "reminders",
      schema: "public",
      record,
    }),
    {
      ok: true,
      kind: "process",
      sendsAlert: false,
      userId: "22222222-2222-4222-8222-222222222222",
    },
  );
  assertEquals(
    classifyWebhookPayload({
      type: "DELETE",
      table: "reminders",
      schema: "public",
      record,
    }),
    {
      ok: true,
      kind: "process",
      sendsAlert: false,
      userId: "22222222-2222-4222-8222-222222222222",
    },
  );
});

Deno.test("classifyWebhookPayload treats live_activity_refresh as a recycle pass", () => {
  assertEquals(classifyWebhookPayload({ type: "live_activity_refresh" }), {
    ok: true,
    kind: "refresh",
  });
});

Deno.test("classifyWebhookPayload rejects empty or oversized text", () => {
  const base = {
    type: "INSERT" as const,
    table: "reminders",
    schema: "public",
    record: {
      id: "11111111-1111-4111-8111-111111111111",
      user_id: "22222222-2222-4222-8222-222222222222",
      text: "",
    },
  };
  assertEquals(classifyWebhookPayload(base), {
    ok: false,
    status: 400,
    message: "Invalid webhook payload",
  });
  assertEquals(
    classifyWebhookPayload({
      ...base,
      record: { ...base.record, text: "x".repeat(501) },
    }),
    { ok: false, status: 400, message: "Invalid webhook payload" },
  );
});

Deno.test("apnsHostForEnvironment picks sandbox vs production", () => {
  assertEquals(
    apnsHostForEnvironment("development"),
    "https://api.sandbox.push.apple.com",
  );
  assertEquals(
    apnsHostForEnvironment("production"),
    "https://api.push.apple.com",
  );
  assertEquals(
    apnsHostForEnvironment("unexpected"),
    "https://api.push.apple.com",
  );
});

Deno.test("apnsExpirationUnix is a future UNIX timestamp 24h out", () => {
  const now = Date.parse("2026-08-27T01:00:00Z");
  assertEquals(
    apnsExpirationUnix(now),
    now / 1000 + APNS_EXPIRATION_TTL_SECONDS,
  );
});

Deno.test("apnsCollapseId is the reminder id (fits APNs 64-byte limit)", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assertEquals(apnsCollapseId(id), id);
  assertEquals(apnsCollapseId(id).length <= 64, true);
});

Deno.test("delayMsForAttempt backs off then clamps", () => {
  assertEquals(delayMsForAttempt(0), 200);
  assertEquals(delayMsForAttempt(1), 400);
  assertEquals(delayMsForAttempt(2), 400);
});

Deno.test("parseApnsReason reads JSON reason and ignores junk", () => {
  assertEquals(
    parseApnsReason('{"reason":"BadDeviceToken"}'),
    "BadDeviceToken",
  );
  assertEquals(parseApnsReason("not-json"), "");
  assertEquals(parseApnsReason("{}"), "");
});

Deno.test("classifyApnsResponse sent / prune / retry / jwt / permanent", () => {
  assertEquals(classifyApnsResponse(200, ""), { kind: "sent" });
  assertEquals(classifyApnsResponse(410, '{"reason":"Unregistered"}'), {
    kind: "prune",
    status: 410,
    reason: "Unregistered",
  });
  assertEquals(classifyApnsResponse(400, '{"reason":"BadDeviceToken"}'), {
    kind: "prune",
    status: 400,
    reason: "BadDeviceToken",
  });
  assertEquals(
    classifyApnsResponse(400, '{"reason":"DeviceTokenNotForTopic"}'),
    {
      kind: "prune",
      status: 400,
      reason: "DeviceTokenNotForTopic",
    },
  );
  assertEquals(classifyApnsResponse(403, '{"reason":"ExpiredProviderToken"}'), {
    kind: "expired_jwt",
    status: 403,
    reason: "ExpiredProviderToken",
  });
  assertEquals(classifyApnsResponse(429, '{"reason":"TooManyRequests"}'), {
    kind: "retryable",
    status: 429,
    reason: "TooManyRequests",
  });
  assertEquals(classifyApnsResponse(503, '{"reason":"Shutdown"}'), {
    kind: "retryable",
    status: 503,
    reason: "Shutdown",
  });
  assertEquals(classifyApnsResponse(400, '{"reason":"BadCollapseId"}'), {
    kind: "permanent",
    status: 400,
    reason: "BadCollapseId",
  });
});

Deno.test("buildApnsHeaders sets expiration, collapse id, and alert type", () => {
  const headers = buildApnsHeaders({
    jwt: "token",
    topic: "systems.edmundlim.LazyMansReminders",
    collapseId: "11111111-1111-4111-8111-111111111111",
    expirationUnix: 1_775_000_000,
  });
  assertEquals(headers.authorization, "bearer token");
  assertEquals(headers["apns-topic"], "systems.edmundlim.LazyMansReminders");
  assertEquals(headers["apns-push-type"], "alert");
  assertEquals(headers["apns-priority"], "10");
  assertEquals(headers["apns-expiration"], "1775000000");
  assertEquals(
    headers["apns-collapse-id"],
    "11111111-1111-4111-8111-111111111111",
  );
});

Deno.test("buildApnsPayload is body-only with reminder_id for the client", () => {
  const body = JSON.parse(buildApnsPayload({
    id: "11111111-1111-4111-8111-111111111111",
    user_id: "22222222-2222-4222-8222-222222222222",
    text: "Book dentist",
  }));
  assertEquals(body.aps.alert, { body: "Book dentist" });
  assertEquals(body.aps.sound, "default");
  assertEquals(body.aps["content-available"], 1);
  assertEquals(body.aps.category, "reminder");
  assertEquals(body.reminder_id, "11111111-1111-4111-8111-111111111111");
  assertEquals(body.aps.alert.title, undefined);
});

Deno.test("webhookStatusForResults is 503 only while APNs might still succeed", () => {
  assertEquals(webhookStatusForResults(0), 200);
  assertEquals(webhookStatusForResults(1), 503);
});

Deno.test("routine reactivation alerts once but completion and edits remain silent", () => {
  const record = {
    id: "11111111-1111-4111-8111-111111111111",
    user_id: "22222222-2222-4222-8222-222222222222",
    text: "Prepare uniform",
    routine_id: "33333333-3333-4333-8333-333333333333",
    routine_fired_at: "2026-10-12T11:00:00Z",
  };
  const event = { type: "UPDATE", schema: "public", table: "reminders" };
  const payload = {
    ...event,
    record,
    old_record: { routine_fired_at: "2026-10-05T11:00:00Z" },
  };
  const refresh = {
    ok: true,
    kind: "process",
    sendsAlert: false,
    userId: record.user_id,
  } as const;
  assertEquals(classifyWebhookPayload(payload), {
    ...refresh,
    sendsAlert: true,
  });
  assertEquals(
    classifyWebhookPayload({ ...event, record: { user_id: record.user_id } }),
    refresh,
  );
  assertEquals(
    classifyWebhookPayload({ ...payload, old_record: record }),
    refresh,
  );
  assertEquals(
    classifyWebhookPayload({ ...payload, record: { ...record, text: "" } }),
    refresh,
  );
});

for (const type of ["INSERT", "UPDATE"]) {
  Deno.test(`${type} text validation matches Postgres code points and space trimming`, () => {
    for (const [text, valid] of [
      ["😀".repeat(251), true],
      ["😀".repeat(500), true],
      ["😀".repeat(501), false],
      [" ".repeat(250) + "😀".repeat(500) + " ".repeat(250), true],
      [" ".repeat(501) + "😀".repeat(500), false],
      ["   ", false],
      ["\t\n\u00a0", true], // SQL trim removes ASCII spaces only.
    ] as const) {
      const record = {
        id: "11111111-1111-4111-8111-111111111111",
        user_id: "22222222-2222-4222-8222-222222222222",
        routine_id: "33333333-3333-4333-8333-333333333333",
        routine_fired_at: "2026-10-12T11:00:00Z",
        text,
      };
      assertEquals(classifyWebhookPayload({
        type, schema: "public", table: "reminders", record,
        old_record: { routine_fired_at: null },
      }), type === "INSERT" && !valid
        ? { ok: false, status: 400, message: "Invalid webhook payload" }
        : { ok: true, kind: "process", sendsAlert: valid, userId: record.user_id });
    }
  });
}

Deno.test("alert payload truncates by serialized UTF-8 bytes without splitting code points", () => {
  const encoder = new TextEncoder();
  for (const text of ["😀".repeat(251), "😀".repeat(2000), '\u0001"\\😀'.repeat(1000)]) {
    const payload = buildApnsPayload({
      id: "11111111-1111-4111-8111-111111111111",
      user_id: "22222222-2222-4222-8222-222222222222",
      text,
    });
    const parsed = JSON.parse(payload);
    const body = parsed.aps.alert.body;
    assertEquals(encoder.encode(payload).length <= 4096, true);
    assertEquals(body, [...text].slice(0, [...body].length).join(""));
    if (text.length === 502) assertEquals(body, text);
    else {
      assertEquals(body.length < text.length, true);
      parsed.aps.alert.body += [...text][[...body].length];
      assertEquals(encoder.encode(JSON.stringify(parsed)).length > 4096, true);
    }
  }
});

Deno.test("explicit retryable rejections still allow start retries", async () => {
  for (const status of [429, 503, 403]) {
    let attempts = 0;
    const result = await deliverWithRetries({
      headers: {},
      stopOnUncertainDelivery: true,
      send: () =>
        Promise.resolve(classifyApnsResponse(
          ++attempts === 1 ? status : 200,
          '{"reason":"ExpiredProviderToken"}',
        )),
      nextJwt: () => Promise.resolve("fresh"),
      onExpiredJwt: () => {},
      onPrune: () => Promise.resolve(),
      sleep: () => Promise.resolve(),
    });
    assertEquals(result, "sent");
    assertEquals(attempts, 2);
  }
});

Deno.test("ordinary pushes retain retries after network uncertainty", async () => {
  let attempts = 0;
  const result = await deliverWithRetries({
    headers: {},
    send: () =>
      Promise.resolve(
        ++attempts === 1
          ? { kind: "uncertain" as const, status: 0, reason: "network" }
          : { kind: "sent" as const },
      ),
    nextJwt: () => Promise.resolve("jwt"),
    onExpiredJwt: () => {},
    onPrune: () => Promise.resolve(),
    sleep: () => Promise.resolve(),
  });
  assertEquals(result, "sent");
  assertEquals(attempts, 2);
});
