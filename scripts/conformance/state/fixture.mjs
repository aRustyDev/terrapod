import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir, mkdtemp, rm, cp, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

async function reservePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export async function startTarget({candidateDir, signal}) {
  const admin = randomBytes(24).toString("hex");
  const gatewayToken = randomBytes(24).toString("hex");
  const runnerToken = randomBytes(24).toString("hex");
  const grantKey = randomBytes(32).toString("hex");

  if (process.env.TERRAPOD_STATE_GATEWAY !== "1") throw new Error("Set TERRAPOD_STATE_GATEWAY=1 to opt in");
  if (!candidateDir) throw new Error("candidateDir is required");
  const source = pathToFileURL(candidateDir.replace(/\/$/, "") + "/");
  const require = createRequire(new URL("package.json", source));
  const {build} = require("esbuild");
  const {convertV4MiniflareOptions, Miniflare} = require("miniflare");
  let pool, control, transfer, gatewayProcess, db, proxy;
  const sandbox = await mkdtemp(join(tmpdir(), "terrapod-state-"));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      if (gatewayProcess?.exitCode === null && gatewayProcess?.signalCode === null) {
        const exited = once(gatewayProcess, "exit").catch(() => {});
        gatewayProcess.kill();
        await Promise.race([exited, delay(3000, undefined, { ref: false })]);
        if (gatewayProcess.exitCode === null && gatewayProcess.signalCode === null) {
          gatewayProcess.kill("SIGKILL");
          await exited;
        }
      }
    } finally {
      try { if (proxy?.listening) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); } }
      finally { try { await pool?.dispose(); } finally { await rm(sandbox, {recursive:true, force:true}); } }
    }
  };
  try {
    const snapshot = join(sandbox, "candidate");
    await mkdir(join(snapshot, "test"), {recursive:true});
    for(const name of ["src","migrations","transfer","broker"]) await cp(new URL(name,source),join(snapshot,name),{recursive:true,filter: path=>!path.split("/").includes("node_modules")});
    for(const name of ["package.json","package-lock.json"]) await cp(new URL(name,source),join(snapshot,name));
    await cp(new URL("test/configuration-gateway-worker.ts",source),join(snapshot,"test/configuration-gateway-worker.ts"));
    const repo = pathToFileURL(snapshot + "/");
    const hash=createHash("sha256");
    async function walk(path, relative = "") {
      for (const entry of (await readdir(path, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
        const name = join(relative, entry.name);
        const absolute = join(path, entry.name);
        if (entry.isDirectory()) await walk(absolute, name);
        else if (entry.isFile()) {
          hash.update(name + "\0");
          hash.update(await readFile(absolute));
          hash.update("\0");
        } else throw new Error("Unsupported candidate source entry");
      }
    }
    await walk(snapshot);
    signal?.throwIfAborted();
    const sourceFingerprint="sha256:"+hash.digest("hex");
    async function bundle(entry) {
      const result = await build({entryPoints:[new URL(entry,repo).pathname], bundle:true, format:"esm", target:"es2024", platform:"node", write:false, external:["cloudflare:workers"], nodePaths:[new URL("node_modules",source).pathname]});
      return result.outputFiles[0].text;
    }
    const gatewayPath = join(sandbox, "transfer");
    await run("go", ["build", "-o", gatewayPath, "."], {
      cwd: new URL("transfer", repo),
      signal, timeout: 180000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GOCACHE: join(sandbox, "go-cache"),
        GOENV: "off", GOTOOLCHAIN: "local", GOFLAGS: "-mod=readonly", GOPROXY: "off", GOSUMDB: "off" },
    });
    const [port, proxyPort, internalPort, controlScript, brokerScript] = await Promise.all([
      reservePort(), reservePort(), reservePort(), bundle("test/configuration-gateway-worker.ts"), bundle("src/broker.ts"),
    ]);
    transfer = "http://127.0.0.1:" + port;
    const proxyOrigin = "http://127.0.0.1:" + proxyPort;
    pool = new Miniflare(convertV4MiniflareOptions({
      host: "127.0.0.1",
      workers: [{
        name: "control",
        modules: [{ type: "ESModule", path: "control.mjs", contents: controlScript }],
        compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
        bindings: {
          ADMIN_TOKEN: admin, TRANSFER_TOKEN: gatewayToken, RUNNER_TOKEN: runnerToken,
          GRANT_SIGNING_KEY: grantKey,
          TRANSFER_URL: transfer, PUBLIC_URL: proxyOrigin, LOCAL_STAGING: "true", OPERATOR_STATE_GATEWAY_ENABLED: "true",
        },
        d1Databases: { DB: "control-db" },
        r2Buckets: { STATE: "state", STAGING: "staging", ARTIFACTS: "artifacts", SECRET_DOCS: "secret-docs" },
        serviceBindings: { BROKER: "broker", OPERATOR_GATEWAY: request => fetch("http://127.0.0.1:" + internalPort + new URL(request.url).pathname, { method: request.method, headers: Object.fromEntries(request.headers), redirect: "manual", signal: AbortSignal.timeout(15000) }) },
        durableObjects: {
          STATE_EVENTS: { className: "StateEvents", useSQLite: true },
          WORKSPACE_LISTS: { className: "WorkspaceLists", useSQLite: true },
        },
        queueProducers: { OUTBOX: "state-outbox" },
        queueConsumers: { "state-outbox": { maxBatchTimeout: 0 } },
      }, {
        name: "broker",
        modules: [{ type: "ESModule", path: "broker.mjs", contents: brokerScript }],
        compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
        bindings: { ENCRYPTION_ROOT: randomBytes(32).toString("hex") },
      }],
    }));
    control = (await pool.ready).origin;
    signal?.throwIfAborted();
    db = await pool.getD1Database("DB");
    for (const file of (await readdir(join(snapshot,"migrations"))).filter(n=>/^\d{4}_.+\.sql$/.test(n)).sort()) {
      signal?.throwIfAborted();
      const schema = await readFile(new URL("migrations/" + file, repo), "utf8");
      for (const statement of schema.trim().split(/\n(?=CREATE|ALTER|DROP)/)) {
        await db.prepare(statement.trim()).run();
      }
    }
    proxy = createServer(async (req, res) => {
      try {
        const upstream = await fetch(control + req.url, {
          method: req.method, headers: {
            ...Object.fromEntries(Object.entries(req.headers).filter(([key]) => key !== "host")),
            "accept-encoding": "identity",
          },
          ...(["GET", "HEAD"].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: "half" }),
          redirect: "manual", signal: AbortSignal.timeout(15000),
        });
        res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
        if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
        else res.end();
      } catch (error) {
        console.error("loopback relay:", error.message, error.cause?.code);
        res.writeHead(502).end();
      }
    });
    proxy.listen(proxyPort, "127.0.0.1");
    await once(proxy, "listening");
    gatewayProcess = spawn(gatewayPath, [], {
      env: { TP_CONTROL_URL: proxyOrigin, TP_TRANSFER_TOKEN: gatewayToken,
        TP_LISTEN: "127.0.0.1:" + port, TP_INTERNAL_LISTEN: "127.0.0.1:" + internalPort, TP_ALLOW_LOCAL_HTTP: "true", TP_OPERATOR_STATE_ENABLED: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    gatewayProcess.stderr.pipe(process.stderr);
    for (let i = 0; i < 80; i++) {
      signal?.throwIfAborted();
      if ((await fetch(transfer + "/healthz", {redirect:"manual", signal:AbortSignal.timeout(2000)}).catch(() => null))?.status === 204) break;
      await delay(50, undefined, { signal });
    }
    if ((await fetch(transfer + "/healthz", {redirect:"manual", signal:AbortSignal.timeout(2000)}).catch(() => null))?.status !== 204) throw new Error("Transfer gateway did not start");
    return {origin: proxyOrigin, adminToken: admin, transferOrigin: transfer, fingerprint: sourceFingerprint, capabilities: {transfer:true}, close};
  } catch (error) { await close(); throw error; }
}
