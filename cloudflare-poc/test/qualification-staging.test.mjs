import assert from "node:assert/strict";
import { createCipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import { verifyStagedState } from "./qualification-staging.mjs";

function fixture() {
  const root = randomBytes(32).toString("hex"), key = randomBytes(32), upload = "upl-01234567-89ab-cdef-0123-456789abcdef";
  const master = Buffer.from(hkdfSync("sha256", Buffer.from(root, "hex"), "", "terrapod/v1/state-key-wrap", 32));
  const iv = randomBytes(12), wrapping = createCipheriv("aes-256-gcm", master, iv);
  wrapping.setAAD(Buffer.from(upload));
  const wrapped = "v1." + Buffer.concat([iv, wrapping.update(key), wrapping.final(), wrapping.getAuthTag()]).toString("base64url");
  const plain = Buffer.concat([Buffer.alloc(65536, 0x61), Buffer.from("different last frame")]);
  const header = Buffer.concat([Buffer.from("TPSTATE1"), randomBytes(8)]), chunks = [header];
  let frame = 0;
  for (const part of [plain.subarray(0, 65536), plain.subarray(65536), Buffer.alloc(0)]) {
    const counter = Buffer.alloc(4), length = Buffer.alloc(4);
    counter.writeUInt32BE(frame++); length.writeUInt32BE(part.length);
    const cipher = createCipheriv("aes-256-gcm", key, Buffer.concat([header.subarray(8), counter]));
    cipher.setAAD(Buffer.concat([header, counter, length]));
    chunks.push(length, cipher.update(part), cipher.final(), cipher.getAuthTag());
  }
  const data = Buffer.concat(chunks);
  const input = { account: "a".repeat(32), bucket: "terrapod-qual-12345678-state-staging",
    workspace: "ws-01234567-89ab-cdef-0123-456789abcdef", version: "sv-01234567-89ab-cdef-0123-456789abcdef",
    upload, wrapped, root, accessKeyId: "fixture", secretAccessKey: "fixture-secret", expectedSize: plain.length,
    expectedSHA256: createHash("sha256").update(plain).digest("hex") };
  return { input, data, plain };
}
function response(bytes) {
  const stream = new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 997) controller.enqueue(bytes.subarray(i, i + 997));
    controller.close();
  } });
  return new Response(stream, { headers: { "content-length": String(bytes.length) } });
}
test("staged verification authenticates every frame and matches the committed plaintext digest", async () => {
  const { input, data } = fixture();
  const result = await verifyStagedState({ ...input, fetcher: async request => {
    assert.equal(new URL(request.url).host, `${input.account}.r2.cloudflarestorage.com`);
    assert.ok(request.headers.has("authorization")); return response(data);
  } });
  assert.equal(result.plaintextSize, input.expectedSize);
  assert.equal(result.authenticatedFrames, 3);
  assert.equal(result.ciphertextSize, data.length);
});
test("staged verification rejects a damaged frame, wrong digest, wrong bucket, or missing bytes", async () => {
  const { input, data } = fixture();
  const damaged = Buffer.from(data); damaged[25] ^= 1;
  await assert.rejects(verifyStagedState({ ...input, fetcher: async () => response(damaged) }));
  await assert.rejects(verifyStagedState({ ...input, expectedSHA256: "0".repeat(64), fetcher: async () => response(data) }));
  await assert.rejects(verifyStagedState({ ...input, bucket: "primary-state", fetcher: async () => response(data) }));
  await assert.rejects(verifyStagedState({ ...input, fetcher: async () => response(data.subarray(0, -1)) }));
});
