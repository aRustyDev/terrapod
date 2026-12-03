export function fixtureStack(mode: string | undefined) {
  const browser = mode === "ui-fixture";
  if (mode !== "fixture" && !browser) throw new Error("Use --mode fixture or ui-fixture with a dedicated stack prefix");
  const prefix = process.env.TP_FIXTURE_PREFIX ?? "";
  const subdomain = process.env.TP_WORKERS_SUBDOMAIN ?? "";
  const prefixPattern = browser ? /^terrapod-ui-[a-f0-9]{8,12}$/ : /^terrapod-vcs-[a-f0-9]{8,12}$/;
  if (!prefixPattern.test(prefix)) throw new Error("Invalid TP_FIXTURE_PREFIX");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) throw new Error("Invalid TP_WORKERS_SUBDOMAIN");
  const origin = `https://${prefix}-control.${subdomain}.workers.dev`;
  const publicOrigin = browser ? `https://${prefix}-web.${subdomain}.workers.dev` : origin;
  return { prefix, origin, publicOrigin, browser };
}
