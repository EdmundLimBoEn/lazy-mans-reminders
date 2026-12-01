import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { postAppleForm } from "./apple_token_revoke.ts";

Deno.test("form posts reject redirects and accept direct success", async () => {
  const requests: string[] = [];
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, async (request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path === "/redirect") {
      return new Response(null, {
        status: 303,
        headers: { Location: "/other" },
      });
    }
    if (path === "/success") {
      assertEquals(request.method, "POST");
      assertEquals(await request.text(), "example=value");
      return new Response("accepted");
    }
    return new Response(null, { status: 404 });
  });
  try {
    const origin = `http://127.0.0.1:${server.addr.port}`;
    const post = (path: string) =>
      postAppleForm({
        url: origin + path,
        fields: { example: "value" },
        fetchImpl: fetch,
      });

    await assertRejects(() => post("/redirect"), TypeError);
    assertEquals(requests, ["/redirect"]);

    const response = await post("/success");
    assertEquals(response.ok, true);
    assertEquals(await response.text(), "accepted");
    assertEquals(requests, ["/redirect", "/success"]);
  } finally {
    await server.shutdown();
  }
});
