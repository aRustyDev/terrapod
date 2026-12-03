import assert from "node:assert/strict";
import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { AwsClient } from "aws4fetch";

// Used only for disposable qualification. Neither keys nor plaintext are saved.
export async function verifyStagedState({ account, bucket, workspace, version, upload, wrapped, root, accessKeyId, secretAccessKey, sessionToken, expectedSize, expectedSHA256, fetcher }) {
  assert.match(account, /^[a-f0-9]{32}$/);
  assert.match(bucket, /^terrapod-qual-[a-f0-9]{8,20}-state-staging$/);
  assert.match(workspace, /^ws-[a-f0-9-]{36}$/);
  assert.match(version, /^sv-[a-f0-9-]{36}$/);
  assert.match(upload, /^upl-[a-f0-9-]{36}$/);
  if (!/^[a-f0-9]{64}$/.test(root ?? "") || !/^v1\.[A-Za-z0-9_-]{80}$/.test(wrapped ?? "")) {
    throw new Error("Invalid disposable encryption material");
  }
  assert.match(expectedSHA256, /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(expectedSize) && expectedSize > 0);
  const master = Buffer.from(hkdfSync("sha256", Buffer.from(root, "hex"), "", "terrapod/v1/state-key-wrap", 32));
  const keyBytes = Buffer.from(wrapped.slice(3), "base64url");
  const unwrap = createDecipheriv("aes-256-gcm", master, keyBytes.subarray(0, 12));
  unwrap.setAAD(Buffer.from(upload)); unwrap.setAuthTag(keyBytes.subarray(44));
  const key = Buffer.concat([unwrap.update(keyBytes.subarray(12, 44)), unwrap.final()]);
  const client = new AwsClient({ accessKeyId, secretAccessKey, sessionToken, service: "s3", region: "auto" });
  const url = `https://${account}.r2.cloudflarestorage.com/${bucket}/${workspace}/${version}/${upload}.tps`;
  const signed = await client.sign(url, { redirect: "manual", signal: AbortSignal.timeout(480000) });
  const response = await (fetcher ?? fetch)(signed);
  assert.equal(response.status, 200, "Staged object is not readable");
  const expectedCipherSize = 16 + expectedSize + (Math.ceil(expectedSize / 65536) + 1) * 20;
  assert.equal(Number(response.headers.get("content-length")), expectedCipherSize, "Staged ciphertext size mismatch");
  assert.ok(response.body);
  const reader = response.body.getReader();
  let pending = Buffer.alloc(0), consumed = 0;
  async function read(size) {
    while (pending.length < size) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Truncated staged ciphertext");
      pending = Buffer.concat([pending, Buffer.from(value)]);
    }
    const out = pending.subarray(0, size); pending = pending.subarray(size); consumed += size; return out;
  }
  try {
    const header = await read(16);
    assert.equal(header.subarray(0, 8).toString(), "TPSTATE1", "Staging object lacks the encrypted envelope");
    const digest = createHash("sha256");
    let size = 0, frame = 0;
    for (;;) {
      const lengthBytes = await read(4), length = lengthBytes.readUInt32BE();
      assert.equal(length, Math.min(65536, expectedSize - size), "Invalid staged frame size");
      const encrypted = await read(length + 16);
      const counter = Buffer.alloc(4); counter.writeUInt32BE(frame++);
      const nonce = Buffer.concat([header.subarray(8), counter]);
      const cipher = createDecipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.concat([header, counter, lengthBytes]));
      cipher.setAuthTag(encrypted.subarray(length));
      const clear = Buffer.concat([cipher.update(encrypted.subarray(0, length)), cipher.final()]);
      if (length === 0) break;
      digest.update(clear); size += clear.length;
    }
    assert.equal(consumed, expectedCipherSize);
    assert.equal(pending.length, 0);
    assert.equal((await reader.read()).done, true, "Extra staged ciphertext");
    assert.equal(size, expectedSize);
    assert.equal(digest.digest("hex"), expectedSHA256, "Staged plaintext digest mismatch");
    return { ciphertextSize: consumed, authenticatedFrames: frame, plaintextSize: size, sha256: expectedSHA256 };
  } finally { key.fill(0); master.fill(0); await reader.cancel().catch(() => {}); }
}
