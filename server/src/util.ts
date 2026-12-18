export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string = code,
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) {
    return json({ error: { code: e.code, message: e.message } }, e.status);
  }
  console.error("internal error", e);
  return json({ error: { code: "internal", message: "internal error" } }, 500);
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastTime = -1;
let lastRand: number[] = [];

/** 26-char ULID. Monotonic within the same millisecond. */
export function newId(): string {
  let t = Date.now();
  if (t === lastTime) {
    // increment the previous random part so ids sort in creation order
    for (let i = 15; i >= 0; i--) {
      if (lastRand[i] < 31) {
        lastRand[i]++;
        break;
      }
      lastRand[i] = 0;
    }
  } else {
    lastTime = t;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    lastRand = Array.from(bytes, (b) => b & 31);
  }
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time + lastRand.map((n) => CROCKFORD[n]).join("");
}

export const MAX_BODY_BYTES = 8192;

/** Reads at most maxBytes of the body, counting as it goes, so a huge or chunked body is never buffered whole. */
async function readBounded(req: Request, maxBytes: number): Promise<string> {
  const tooLarge = () => new HttpError(413, "payload_too_large", "body too large");
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function readJson<T>(req: Request, maxBytes = MAX_BODY_BYTES): Promise<T> {
  const text = await readBounded(req, maxBytes);
  try {
    const v = JSON.parse(text);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as T;
  } catch {
    throw new HttpError(400, "invalid_input", "body must be a JSON object");
  }
}
