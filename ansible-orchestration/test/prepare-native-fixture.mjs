import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { fixtureCredentials } from "./smoke.mjs";

const directory = fileURLToPath(new URL("./native-fixture/", import.meta.url));
const archive = execFileSync("tar", ["-czf", "-", "-C", directory, "inventory.yml", "site.yml"]);
const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const inputs = {
  archive: archive.toString("base64"),
  source: digest(archive),
  inventoryDigest: digest(await readFile(new URL("./native-fixture/inventory.yml", import.meta.url))),
};
await writeFile(process.argv[2], JSON.stringify({
  FIXTURE_CREDENTIALS: JSON.stringify(fixtureCredentials()), NATIVE_INPUTS: JSON.stringify(inputs),
}), { mode: 0o600, flag: "wx" });
