// Explicit per-attempt names prevent reusing an earlier qualification database.
export function qualification(mode: string | undefined): { prefix: string; hostname: string } | undefined {
  if (mode !== "poc-isolated-qual" && mode !== "poc-isolated-qual-sso") return undefined;
  const prefix = process.env.TP_QUAL_PREFIX ?? "";
  if (!/^terrapod-qual-[a-f0-9]{8,20}$/.test(prefix)) {
    throw new Error("TP_QUAL_PREFIX must be terrapod-qual- followed by 8–20 lowercase hexadecimal characters");
  }
  return { prefix, hostname: prefix + ".example.test" };
}

// The same-host proxy is restricted to dedicated disposable profiles.
export function qualificationControlProxy(mode: string | undefined): boolean {
  return Boolean(qualification(mode));
}

export function qualificationListenerTTL(mode: string | undefined): string {
  return qualification(mode) && process.env.TP_QUAL_SHORT_LISTENER_TTL === "true" ? "120" : "3600";
}

// The only permitted primary override is a fresh, explicitly named cutover
// database. Maintenance must remain bound to the original until it is fenced.
export function primaryDatabase(mode: string | undefined): string | undefined {
  if (mode !== "poc-spectrum") return undefined;
  const database = process.env.TP_PRIMARY_DATABASE;
  if (database === undefined) return undefined;
  if (!/^terrapod-poc-control-cutover-[a-f0-9]{8,20}$/.test(database)) {
    throw new Error("TP_PRIMARY_DATABASE must name an isolated primary cutover database");
  }
  if (process.env.TP_PRIMARY_MAINTENANCE === "true") {
    throw new Error("Primary maintenance must remain bound to the source database");
  }
  return database;
}
