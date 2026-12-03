import { open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const sha256 = /^[a-f0-9]{64}$/;
const fields = [
  "side", "outcome", "operationId", "sequence", "committedAt", "acknowledgedAt", "observedAt", "digest",
];

function validate(receipt) {
  if (!["source", "target"].includes(receipt.side) ||
      !["acknowledged", "reconciled"].includes(receipt.outcome) ||
      typeof receipt.operationId !== "string" || !receipt.operationId ||
      !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1 ||
      !Number.isSafeInteger(receipt.committedAt) ||
      !Number.isSafeInteger(receipt.observedAt) || receipt.observedAt < receipt.committedAt ||
      !Number.isSafeInteger(receipt.acknowledgedAt) || receipt.acknowledgedAt < receipt.committedAt ||
      !sha256.test(receipt.digest) || Object.keys(receipt).some(key => !fields.includes(key))) {
    throw new Error("Invalid observed write receipt");
  }
}

// Keep this journal on the observer's filesystem, outside both fixtures.
export async function appendReceipt(path, receipt) {
  validate(receipt);
  const file = await open(path, "a", 0o600);
  try {
    if (((await file.stat()).mode & 0o077) !== 0) throw new Error("Receipt file must be private");
    const line = Buffer.from(JSON.stringify(receipt) + "\n");
    if ((await file.write(line)).bytesWritten !== line.length) throw new Error("Incomplete receipt write");
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function readReceipts(path) {
  const text = await readFile(path, "utf8");
  if (text && !text.endsWith("\n")) throw new Error("Truncated receipt journal");
  return text.split("\n").filter(Boolean).map(line => {
    const receipt = JSON.parse(line);
    validate(receipt);
    return receipt;
  });
}

export function measureRecovery({ faultAt, recoverableAtFault, receipts }) {
  if (!Number.isSafeInteger(faultAt) ||
      !Number.isSafeInteger(recoverableAtFault) || recoverableAtFault < 0) {
    throw new Error("Invalid fault boundary");
  }
  const acknowledged = new Map();
  for (const receipt of receipts) {
    validate(receipt);
    const key = receipt.side + "/" + receipt.operationId;
    const previous = acknowledged.get(key);
    if (previous && fields.some(field => previous[field] !== receipt[field])) throw new Error("Conflicting write receipts");
    acknowledged.set(key, receipt);
  }
  const source = [...acknowledged.values()].filter(row => row.side === "source" && row.committedAt <= faultAt);
  const recovered = source.filter(row => row.sequence <= recoverableAtFault);
  const unrecovered = source.filter(row => row.sequence > recoverableAtFault);
  const lastAcknowledged = recovered.filter(row => row.outcome === "acknowledged" && row.acknowledgedAt <= faultAt)
    .reduce((latest, row) => Math.max(latest, row.acknowledgedAt), -Infinity);
  const firstVerified = [...acknowledged.values()]
    .filter(row => row.side === "target" && row.outcome === "acknowledged" && row.committedAt >= faultAt)
    .reduce((earliest, row) => Math.min(earliest, Math.max(row.acknowledgedAt, row.observedAt)), Infinity);
  const missingAcknowledged = unrecovered
    .filter(row => row.outcome === "acknowledged" && row.acknowledgedAt <= faultAt).map(row => row.operationId);
  const missingReconciled = unrecovered
    .filter(row => row.outcome === "reconciled" || row.acknowledgedAt > faultAt).map(row => row.operationId);
  const rpoMs = Number.isFinite(lastAcknowledged) ? faultAt - lastAcknowledged : null;
  const rtoMs = Number.isFinite(firstVerified) ? firstVerified - faultAt : null;
  return {
    rpoMs, rtoMs, missingAcknowledged, missingReconciled,
    rpoStatus: rpoMs === null ? "blocked" : rpoMs <= 15 * 60_000 ? "pass" : "fail",
    rtoStatus: rtoMs === null ? "blocked" : rtoMs <= 60 * 60_000 ? "pass" : "fail",
  };
}

export function digestBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
