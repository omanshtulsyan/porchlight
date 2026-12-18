import { PROTOCOL_VERSION } from "./constants";
import type { Env } from "./hub";
import { json, MAX_BODY_BYTES } from "./util";

export { Hub } from "./hub";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/v1/health") {
      return json({ ok: true, protocol: PROTOCOL_VERSION });
    }
    if (pathname.startsWith("/v1/") || pathname === "/ws") {
      // Refuse a huge body here, before it is streamed to the one Hub every user shares.
      const declared = Number(request.headers.get("content-length"));
      if (pathname.startsWith("/v1/") && Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        return json({ error: { code: "payload_too_large", message: "body too large" } }, 413);
      }
      return env.HUB.get(env.HUB.idFromName("hub")).fetch(request);
    }
    return json({ error: { code: "not_found", message: "no such route" } }, 404);
  },
} satisfies ExportedHandler<Env>;
