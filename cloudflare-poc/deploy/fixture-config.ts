export function fixtureStack(mode: string | undefined) {
  if (mode === "client-compat") {
    const prefix = process.env.TP_FIXTURE_PREFIX ?? "";
    if (!/^terrapod-client-[a-f0-9]{8,12}$/.test(prefix)) throw new Error("Invalid client compatibility fixture prefix");
    const domain = process.env.TP_FIXTURE_DOMAIN ?? "";
    const suffix = domain.slice(prefix.length + 1);
    if (!domain.startsWith(`${prefix}.`) || domain.length > 253 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(suffix)) {
      throw new Error("Invalid client compatibility fixture hostname");
    }
    return { prefix, origin: `https://${domain}`, domain };
  }
  if (mode !== "fixture") throw new Error("Use --mode fixture with a dedicated stack prefix");
  const prefix = process.env.TP_FIXTURE_PREFIX ?? "";
  const subdomain = process.env.TP_WORKERS_SUBDOMAIN ?? "";
  if (!/^terrapod-vcs-[a-f0-9]{8,12}$/.test(prefix)) throw new Error("Invalid TP_FIXTURE_PREFIX");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) throw new Error("Invalid TP_WORKERS_SUBDOMAIN");
  return { prefix, origin: `https://${prefix}-control.${subdomain}.workers.dev` };
}
