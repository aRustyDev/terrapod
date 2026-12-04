import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const [origin, credentialFile, phase, ecosystem, executable] = process.argv.slice(2);
if (!origin || !credentialFile || !["warm", "sealed"].includes(phase) || !["galaxy", "go", "nuget"].includes(ecosystem)) {
  throw new Error("Usage: node scripts/extended-package-smoke.mjs <origin> <credentials> <warm|sealed> <galaxy|go|nuget> [client]");
}
const endpoint = new URL(origin);
assert.equal(endpoint.protocol, "https:");
assert.equal(endpoint.href, endpoint.origin + "/");
const { tokens: { reader: token } } = JSON.parse(await readFile(credentialFile, "utf8"));
assert.ok(typeof token === "string" && token.length > 0);
const root = new URL("/api/v1/package-cache/", endpoint);
const work = await mkdtemp(join(tmpdir(), "terrapod-stock-package-"));
const exec = promisify(execFile);
const credential = Buffer.from(`fixture:${token}`).toString("base64");
const digest = async path => createHash("sha256").update(await readFile(path)).digest("hex");
async function run(command, args, env = {}) {
  try {
    return await exec(command, args, { cwd: work, env: { ...process.env, ...env }, timeout: 90_000 });
  } catch (error) {
    const output = [error.stderr, error.stdout].filter(Boolean).join("\n");
    const redacted = output.replaceAll(token, "[redacted]").replaceAll(encodeURIComponent(token), "[redacted]")
      .replaceAll(credential, "[redacted]").replace(/[?&](?:signature|X-Amz-Signature)=[^&\s"'<>]+/gi, "[redacted]");
    throw new Error(`${command} exited with ${error.code ?? error.signal}: ${redacted.slice(-3500)}`);
  }
}
async function galaxy() {
  const config = join(work, "ansible.cfg");
  await writeFile(config, `[galaxy]\nserver_list = fixture\n[galaxy_server.fixture]\nurl = ${new URL("galaxy/", root)}\ntoken = ${token}\n`, { mode: 0o600 });
  const coordinate = "ansible.posix:2.1.0";
  await run(executable ?? "ansible-galaxy", ["collection", "download", coordinate, "--no-deps", "--download-path", work], {
    ANSIBLE_CONFIG: config, ANSIBLE_LOCAL_TEMP: join(work, "local"), ANSIBLE_HOME: join(work, "ansible"), ANSIBLE_NOCOLOR: "1",
  });
  const archive = join(work, "ansible-posix-2.1.0.tar.gz");
  const { stdout } = await run("tar", ["-xOf", archive, "MANIFEST.json"]);
  assert.equal(JSON.parse(stdout).collection_info.version, "2.1.0");
  return { coordinate, sha256: await digest(archive), missing: "galaxy/v3/collections/ansible/posix/versions/9999.0.0/" };
}
async function go() {
  const proxy = new URL("go", root);
  proxy.username = "fixture";
  proxy.password = token;
  const coordinate = "rsc.io/quote@v1.5.2";
  const { stdout } = await run(executable ?? "go", ["mod", "download", "-json", coordinate], {
    GOENV: "off", GOPROXY: proxy.href, GOSUMDB: "sum.golang.org", GONOSUMDB: "", GONOPROXY: "", GOPRIVATE: "",
    GOWORK: "off", GOTOOLCHAIN: "local", GOFLAGS: "-modcacherw", GOMODCACHE: join(work, "modules"), GOPATH: join(work, "gopath"),
    GOCACHE: join(work, "build"), GOTELEMETRYDIR: join(work, "telemetry"), GOTELEMETRY: "off",
  });
  const result = JSON.parse(stdout);
  assert.match(result.Sum, /^h1:/);
  assert.match(result.GoModSum, /^h1:/);
  return { coordinate, sha256: await digest(result.Zip), sum: result.Sum, goModSum: result.GoModSum,
    missing: "go/rsc.io/quote/@v/v9999.0.0.zip" };
}
async function nuget() {
  const env = { DOTNET_CLI_HOME: join(work, "dotnet"), DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1",
    NUGET_PACKAGES: join(work, "packages"), NUGET_HTTP_CACHE_PATH: join(work, "http-cache"), NUGET_PLUGINS_CACHE_PATH: join(work, "plugins") };
  const esc = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  await writeFile(join(work, "NuGet.Config"), `<configuration>
  <packageSources><clear /><add key="fixture" value="${esc(new URL("nuget/index.json", root).href)}" /></packageSources>
  <packageSourceCredentials><fixture><add key="Username" value="fixture" /><add key="ClearTextPassword" value="${esc(token)}" /><add key="ValidAuthenticationTypes" value="basic" /></fixture></packageSourceCredentials>
</configuration>\n`, { mode: 0o600 });
  await writeFile(join(work, "fixture.csproj"), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><NuGetAudit>false</NuGetAudit></PropertyGroup>
  <ItemGroup><PackageReference Include="Newtonsoft.Json" Version="[13.0.3]" /></ItemGroup>
</Project>\n`);
  await run(executable ?? "dotnet", ["restore", "fixture.csproj", "--configfile", "NuGet.Config", "--no-http-cache"], env);
  const archive = join(env.NUGET_PACKAGES, "newtonsoft.json", "13.0.3", "newtonsoft.json.13.0.3.nupkg");
  return { coordinate: "Newtonsoft.Json@13.0.3", sha256: await digest(archive),
    missing: "nuget/flat/newtonsoft.json/9999.0.0/newtonsoft.json.9999.0.0.nupkg" };
}
try {
  const { missing, ...result } = await ({ galaxy, go, nuget })[ecosystem]();
  if (phase === "sealed") {
    const miss = await fetch(new URL(missing, root), { headers: { authorization: `Basic ${credential}` }, redirect: "manual" });
    assert.equal(miss.status, 404);
    await miss.body?.cancel();
  }
  console.log(JSON.stringify({ phase, ecosystem, ...result }));
} finally {
  await rm(work, { recursive: true, force: true });
}
