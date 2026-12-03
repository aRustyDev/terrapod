export function sopsFixture(mode: string | undefined): { prefix: string; origin: string } | undefined {
  if (mode !== "poc-sops-fixture" && mode !== "poc-ansible-fixture") return undefined;
  const prefix = process.env.TP_SOPS_FIXTURE_PREFIX ?? "";
  if (!/^terrapod-sops-[a-f0-9]{8,20}$/.test(prefix)) {
    throw new Error("TP_SOPS_FIXTURE_PREFIX must be terrapod-sops- followed by 8–20 lowercase hexadecimal characters");
  }
  const subdomain = process.env.TP_SOPS_FIXTURE_SUBDOMAIN ?? "";
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
    throw new Error("TP_SOPS_FIXTURE_SUBDOMAIN must be the existing workers.dev account label");
  }
  return { prefix, origin: `https://${prefix}-control.${subdomain}.workers.dev` };
}
