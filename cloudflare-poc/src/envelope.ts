import { createDecipheriv } from "node:crypto";

const magic = "TPSTATE1";
const frameSize = 64 * 1024;
const tagSize = 16;

export function encryptedSize(size: number): number {
  return 16 + size + (Math.ceil(size / frameSize) + 1) * (4 + tagSize);
}

export function plaintext(body: ReadableStream<Uint8Array>, key: string, size: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let remaining: Uint8Array = new Uint8Array();
  let header: Buffer | undefined;
  let frame = 0;
  let offset = 0;

  async function read(length: number, atEnd = false): Promise<Buffer> {
    const buffer = Buffer.alloc(length);
    let position = 0;
    while (position < length) {
      if (remaining.byteLength === 0) {
        const { done, value } = await reader.read();
        if (done && atEnd && position === 0) return Buffer.alloc(0);
        if (done) throw new Error("Truncated state envelope");
        remaining = value;
      }
      const consumed = Math.min(remaining.byteLength, length - position);
      buffer.set(remaining.subarray(0, consumed), position);
      position += consumed;
      remaining = remaining.subarray(consumed);
    }
    return buffer;
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!header) {
          header = await read(16);
          if (header.subarray(0, 8).toString() !== magic) throw new Error("Unknown state envelope");
        }
        const length = (await read(4)).readUInt32BE();
        if (length !== Math.min(frameSize, size - offset)) throw new Error("Invalid state frame length");
        const ciphertext = await read(length + tagSize);
        const nonce = Buffer.alloc(12);
        header.copy(nonce, 0, 8);
        nonce.writeUInt32BE(frame, 8);
        const associated = Buffer.concat([header, nonce.subarray(8), Buffer.alloc(4)]);
        associated.writeUInt32BE(length, 20);
        const cipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64url"), nonce);
        cipher.setAAD(associated);
        cipher.setAuthTag(ciphertext.subarray(length));
        const decrypted = Buffer.concat([cipher.update(ciphertext.subarray(0, length)), cipher.final()]);
        frame += 1;
        offset += length;
        if (length === 0) {
          if ((await read(1, true)).length > 0) throw new Error("Extra state envelope data");
          controller.close();
        } else {
          controller.enqueue(decrypted);
        }
      } catch (error) {
        await reader.cancel(error).catch(() => undefined);
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
