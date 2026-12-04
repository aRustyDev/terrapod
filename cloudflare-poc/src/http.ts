import { createHash, timingSafeEqual } from "node:crypto";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "content-type": "application/vnd.api+json", "cache-control": "no-store" },
  });
}

export function requireBearer(request: Request, expected: string | undefined): void {
  if (!expected || !equalSecret(request.headers.get("authorization") ?? "", "Bearer " + expected)) {
    throw new HttpError(401, "Authentication required");
  }
}

export function equalSecret(left: string, right: string): boolean {
  return timingSafeEqual(hash(left), hash(right));
}

export function hash(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export async function body(request: Request, maxBytes = 64 * 1024, { allowEmpty = false } = {}): Promise<Record<string, unknown>> {
  const declaredSize = Number(request.headers.get("content-length"));
  if (!request.body && allowEmpty && declaredSize <= maxBytes) return {};
  if (!request.body || declaredSize > maxBytes) {
    throw new HttpError(request.body ? 413 : 400, "Invalid JSON body");
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let content = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new HttpError(413, "JSON body exceeds the limit");
      content += decoder.decode(value, { stream: true });
    }
    if (allowEmpty && bytes === 0) return {};
    return record(JSON.parse(content + decoder.decode()));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid JSON body");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, pattern: RegExp, field: string): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new HttpError(422, "Invalid " + field);
  }
  return value;
}

export function integer(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(422, "Invalid " + field);
  }
  return value;
}

export function now(): number {
  return Math.floor(Date.now() / 1000);
}
