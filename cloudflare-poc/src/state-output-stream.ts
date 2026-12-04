import { HttpError } from "./http";

declare global {
  interface JSON {
    rawJSON(text: string): object;
    isRawJSON(value: unknown): boolean;
    parse(text: string, reviver: (key: string, value: any, context?: { source?: string }) => any): any;
  }
}

// The transfer service validates the document before commit. Extract its root
// outputs member while consuming all frames so every authentication tag is checked.
export async function rootOutputs(stream: ReadableStream<Uint8Array>, limit = 16 * 1024 * 1024): Promise<unknown> {
  const reader = stream.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let state = "root", key = "", quote = false, escape = false, depth = 0, started = false, stringValue = false;
  let capture = false, chunks: string[] = [], size = 0, result: unknown;
  const append = (part: string) => { size += part.length; if (size > limit) throw new HttpError(413, "State outputs are too large"); chunks.push(part); };
  const finish = () => {
    if (capture) {
      result = JSON.parse(chunks.join(""), (_key, value, context) =>
        typeof value === "number" && context?.source ? JSON.rawJSON(context.source) : value);
      chunks = []; size = 0;
    }
    capture = false; started = false; stringValue = false; state = "after";
  };
  const scan = (text: string) => {
    let segment = capture ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (state === "root") { if (/\s/.test(c)) continue; if (c !== "{") throw Error(); state = "key"; continue; }
      if (state === "key") {
        if (!quote) { if (/\s/.test(c)) continue; if (c === "}") { state = "done"; continue; } if (c !== '"') throw Error(); quote = true; key = '"'; continue; }
        key += c; if (key.length > 65536) throw Error();
        if (escape) escape = false; else if (c === "\\") escape = true; else if (c === '"') { quote = false; key = JSON.parse(key); state = "colon"; }
        continue;
      }
      if (state === "colon") { if (/\s/.test(c)) continue; if (c !== ":") throw Error(); state = "value"; continue; }
      if (state === "after") { if (/\s/.test(c)) continue; if (c === ",") { state = "key"; continue; } if (c === "}") { state = "done"; continue; } throw Error(); }
      if (state === "done") { if (!/\s/.test(c)) throw Error(); continue; }
      if (!started) {
        if (/\s/.test(c)) continue;
        started = true; capture = key === "outputs"; if (capture) segment = i;
        if (c === '"') { quote = true; stringValue = true; continue; }
        if (c === "{" || c === "[") { depth = 1; continue; }
      }
      if (quote) {
        if (escape) escape = false; else if (c === "\\") escape = true; else if (c === '"') {
          quote = false;
          if (stringValue && depth === 0) { if (capture) { append(text.slice(segment, i + 1)); segment = -1; } finish(); }
        }
      } else if (c === '"') quote = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        if (depth > 0) { if (--depth === 0) { if (capture) { append(text.slice(segment, i + 1)); segment = -1; } finish(); } }
        else { if (capture) { append(text.slice(segment, i)); segment = -1; } finish(); i--; }
      } else if (depth === 0 && (c === "," || /\s/.test(c))) { if (capture) { append(text.slice(segment, i)); segment = -1; } finish(); i--; }
    }
    if (capture && segment >= 0) append(text.slice(segment));
  };
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break; scan(decoder.decode(value, { stream: true })); }
    scan(decoder.decode()); if (state !== "done") throw Error(); return result;
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "State content is invalid");
  }
}
