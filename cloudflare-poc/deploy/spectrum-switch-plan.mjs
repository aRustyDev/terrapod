// Produce a reviewable PUT pair offline. This file never calls Cloudflare.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const mutable = new Set(["protocol", "dns", "traffic_type", "origin_worker_id", "tls", "edge_ips",
  "ip_firewall", "edge_alpn_protocols", "virtual_network_id", "proxy_protocol", "argo_smart_routing"]);
const metadata = new Set(["id", "created_on", "modified_on", "origin_worker_name", "origin_worker_status"]);
const hexID = /^[a-f0-9]{32}$/;

export function snapshotPayload(snapshot) {
  assert.ok(snapshot && typeof snapshot === "object" && !Array.isArray(snapshot));
  assert.match(snapshot.id ?? "", hexID, "Snapshot must identify one Spectrum application");
  assert.equal(snapshot.traffic_type, "worker");
  assert.equal(snapshot.protocol, "tcp/443");
  assert.equal(snapshot.dns?.type, "CNAME");
  if (snapshot.tls !== undefined) assert.ok(["off", "flexible"].includes(snapshot.tls));
  assert.match(snapshot.origin_worker_id ?? "", hexID);
  for (const key of Object.keys(snapshot)) assert.ok(mutable.has(key) || metadata.has(key), "Unsupported Spectrum field: " + key);
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => mutable.has(key)));
}

export function planSwitch(snapshot, worker) {
  assert.match(worker, hexID, "Scale origin must be the immutable 32-hex Worker tag");
  const original = snapshotPayload(snapshot);
  assert.notEqual(original.origin_worker_id, worker, "Scale origin already active");
  return { app: snapshot.id, original, switched: { ...original, origin_worker_id: worker } };
}

async function main() {
  const [input, worker, output] = process.argv.slice(2);
  assert.ok(input && worker && output, "Usage: node deploy/spectrum-switch-plan.mjs snapshot.json SCALE_WORKER_TAG output.json");
  const snapshot = JSON.parse(await readFile(input, "utf8"));
  const plan = planSwitch(snapshot.result ?? snapshot, worker);
  const body = JSON.stringify(plan, null, 2) + "\n";
  await writeFile(output, body, { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ app: plan.app, sha256: createHash("sha256").update(body).digest("hex"), file: resolve(output) }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error("Offline Spectrum plan failed:", error.message); process.exitCode = 1; });
}
