import { isDeepStrictEqual } from "node:util";

export interface InventorySnapshot {
  configDigest: string;
  groupsDigest: string;
  hosts: Record<string, string>;
}

const sha256 = /^[a-f0-9]{64}$/;
const hostName = /^[A-Za-z0-9_.-]{1,255}$/;
const maxSnapshotHosts = 8192;
const executionFields = ["playbook", "configDirectory", "imageDigest", "inventoryPaths",
  "credentialVersions", "limit", "hardLimit"];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && sha256.test(value);
}

export function validInventorySnapshot(value: unknown): value is InventorySnapshot {
  if (!object(value) || Object.keys(value).length !== 3 || !digest(value.configDigest) ||
      !digest(value.groupsDigest) || !object(value.hosts)) return false;
  const hosts = Object.entries(value.hosts);
  return hosts.length <= maxSnapshotHosts && hosts.every(([name, hash]) => hostName.test(name) && digest(hash));
}

export function staticConfigureSpec(spec: Record<string, unknown>): boolean {
  return spec.dynamicInventory === false && spec.inventoryScripts === false && spec.retryTargets === undefined &&
    !spec.partialInventory && !spec.inventoryPartial;
}

/** Operator input cannot supply execution metadata created by the controller. */
export function configureOperatorSpec(input: Record<string, unknown>): Record<string, unknown> {
  const spec = { ...input };
  delete spec.derivedBaseline;
  delete spec.retryTargets;
  return spec;
}

export async function latestInventoryBaseline(db: D1Database, workspaceID: string,
  spec: Record<string, unknown>): Promise<InventorySnapshot | undefined> {
  // Workspace configure work is serialized by its fence. Row IDs break ties
  // between successive runs created in the same second.
  const prior = await db.prepare(
    "SELECT r.status,r.spec,a.result FROM configure_runs r LEFT JOIN configure_attempts a ON a.run_id=r.id AND a.status='completed'" +
    " WHERE r.workspace_id=? AND r.status IN ('succeeded','failed','cancelled')" +
    " ORDER BY r.created_at DESC,r.rowid DESC,a.rowid DESC LIMIT 1",
  ).bind(workspaceID).first<{ status: string; spec: string; result: string | null }>();
  if (prior?.status !== "succeeded" || !prior.result) return undefined;
  try {
    const previous = JSON.parse(prior.spec);
    if (!staticConfigureSpec(previous) || !executionFields.every(field => isDeepStrictEqual(previous[field], spec[field]))) {
      return undefined;
    }
    const snapshot: unknown = JSON.parse(prior.result).inventorySnapshot;
    return validInventorySnapshot(snapshot) ? snapshot : undefined;
  } catch { return undefined; }
}
