import { PROTOCOL_VERSION } from "./constants";
import type { Env } from "./hub";
import { json } from "./util";

export { Hub } from "./hub";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/v1/health") {
      return json({ ok: true, protocol: PROTOCOL_VERSION });
    }
    if (pathname.startsWith("/v1/") || pathname === "/ws") {
      return env.HUB.get(env.HUB.idFromName("hub")).fetch(request);
    }
    return json({ error: { code: "not_found", message: "no such route" } }, 404);
  },
} satisfies ExportedHandler<Env>;
