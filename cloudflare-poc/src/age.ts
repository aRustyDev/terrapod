import { createPrivateKey, createPublicKey, hkdfSync } from "node:crypto";

const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32(prefix: string, raw: Uint8Array): string {
  const values: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const byte of raw) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      values.push((buffer >>> bits) & 31);
    }
  }
  if (bits) values.push((buffer << (5 - bits)) & 31);
  const codes = [...prefix].map(char => char.charCodeAt(0));
  const input = [...codes.map(code => code >>> 5), 0, ...codes.map(code => code & 31), ...values, 0, 0, 0, 0, 0, 0];
  let checksum = 1;
  for (const value of input) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < generators.length; i++) {
      if ((top >>> i) & 1) checksum ^= generators[i];
    }
  }
  checksum ^= 1;
  for (let shift = 25; shift >= 0; shift -= 5) values.push((checksum >>> shift) & 31);
  return prefix + "1" + values.map(value => alphabet[value]).join("");
}

export function ageIdentity(root: string): { identity: string; recipient: string } {
  const secret = Buffer.from(hkdfSync("sha256", Buffer.from(root, "hex"), "", "terrapod/v1/sops-age", 32));
  // RFC 8410 PKCS#8 encoding for a raw X25519 private scalar.
  const encoded = Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), secret]);
  const privateKey = createPrivateKey({ key: encoded, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { identity: bech32("age-secret-key-", secret).toUpperCase(), recipient: bech32("age", publicKey) };
}
