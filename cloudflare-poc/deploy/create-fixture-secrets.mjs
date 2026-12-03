import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [directory] = process.argv.slice(2);
if (!directory || process.argv.length !== 3) throw new Error("Pass a new private secrets directory outside the repository");
await mkdir(directory, { mode: 0o700 });
const secret = () => randomBytes(32).toString("hex");
const control = {
  ADMIN_TOKEN: secret(), TRANSFER_TOKEN: secret(), RUNNER_TOKEN: secret(),
  GRANT_SIGNING_KEY: secret(), VCS_FIXTURE_KEY: secret(),
};
const roles = {
  control, broker: { ENCRYPTION_ROOT: secret() },
  compute: { TRANSFER_TOKEN: control.TRANSFER_TOKEN, RUNNER_TOKEN: control.RUNNER_TOKEN },
  fixture: { VCS_FIXTURE_KEY: control.VCS_FIXTURE_KEY },
};
for (const [role, values] of Object.entries(roles)) {
  await writeFile(join(directory, role + ".json"), JSON.stringify(values) + "\n", { mode: 0o600, flag: "wx" });
}
