import { HttpError } from "./http";

declare global {
  interface JSON {
    rawJSON(text: string): object;
    isRawJSON(value: unknown): boolean;
    parse(text: string, reviver: (key: string, value: any, context?: { source?: string }) => any): any;
  }
}

// The transfer service validates the document before commit. Consume every
// frame so extraction checks every authentication tag.
export async function rootOutputs(stream: ReadableStream<Uint8Array>, limit = 16 * 1024 * 1024): Promise<unknown> {
  type Phase = "root" | "key" | "colon" | "value" | "after" | "done";
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let phase: Phase = "root";
  let key = "";
  let inString = false;
  let escaped = false;
  let depth = 0;
  let valueStarted = false;
  let stringValue = false;
  let capturing = false;
  let chunks: string[] = [];
  let size = 0;
  let result: unknown;

  function append(part: string) {
    size += part.length;
    if (size > limit) throw new HttpError(413, "State outputs are too large");
    chunks.push(part);
  }

  function finishValue() {
    if (capturing) {
      result = JSON.parse(chunks.join(""), (_key, value, context) =>
        typeof value === "number" && context?.source ? JSON.rawJSON(context.source) : value);
      chunks = [];
      size = 0;
    }
    capturing = false;
    valueStarted = false;
    stringValue = false;
    phase = "after";
  }

  function scan(text: string) {
    let segment = capturing ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (phase === "root") {
        if (/\s/.test(char)) continue;
        if (char !== "{") throw Error();
        phase = "key";
        continue;
      }
      if (phase === "key") {
        if (!inString) {
          if (/\s/.test(char)) continue;
          if (char === "}") {
            phase = "done";
            continue;
          }
          if (char !== '"') throw Error();
          inString = true;
          key = '"';
          continue;
        }
        // Even fully escaped "outputs" fits in 64 characters. Longer root
        // keys cannot match and need not be retained.
        if (key.length <= 64) key += char;
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') {
          inString = false;
          key = key.length <= 64 ? JSON.parse(key) : "";
          phase = "colon";
        }
        continue;
      }
      if (phase === "colon") {
        if (/\s/.test(char)) continue;
        if (char !== ":") throw Error();
        phase = "value";
        continue;
      }
      if (phase === "after") {
        if (/\s/.test(char)) continue;
        if (char === ",") {
          phase = "key";
          continue;
        }
        if (char === "}") {
          phase = "done";
          continue;
        }
        throw Error();
      }
      if (phase === "done") {
        if (!/\s/.test(char)) throw Error();
        continue;
      }
      if (!valueStarted) {
        if (/\s/.test(char)) continue;
        valueStarted = true;
        capturing = key === "outputs";
        if (capturing) segment = i;
        if (char === '"') {
          inString = true;
          stringValue = true;
          continue;
        }
        if (char === "{" || char === "[") {
          depth = 1;
          continue;
        }
      }
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') {
          inString = false;
          if (stringValue && depth === 0) {
            if (capturing) {
              append(text.slice(segment, i + 1));
              segment = -1;
            }
            finishValue();
          }
        }
      } else if (char === '"') {
        inString = true;
      } else if (char === "{" || char === "[") {
        depth++;
      } else if (char === "}" || char === "]") {
        if (depth > 0) {
          depth--;
          if (depth === 0) {
            if (capturing) {
              append(text.slice(segment, i + 1));
              segment = -1;
            }
            finishValue();
          }
        } else {
          if (capturing) {
            append(text.slice(segment, i));
            segment = -1;
          }
          finishValue();
          i--;
        }
      } else if (depth === 0 && (char === "," || /\s/.test(char))) {
        if (capturing) {
          append(text.slice(segment, i));
          segment = -1;
        }
        finishValue();
        i--;
      }
    }
    if (capturing && segment >= 0) append(text.slice(segment));
  }

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      scan(decoder.decode(value, { stream: true }));
    }
    scan(decoder.decode());
    if ((phase as Phase) !== "done") throw Error();
    return result;
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "State content is invalid");
  }
}
