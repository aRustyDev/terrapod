import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {validateDefaultKubeEnvironment, validateFixtureKubeContext} from "./fixture-kube-context.mjs";

test("context must match the saved CA, loopback endpoint and node", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fixture-ca-test-"));
  try {
    for (const name of ["one","two"]) execFileSync("openssl", ["req","-x509","-newkey","rsa:2048","-nodes",
      "-keyout",join(dir,name+".key"),"-out",join(dir,name+".crt"),"-subj","/CN="+name,"-days","1"], {stdio:"ignore"});
    const first = (await readFile(join(dir,"one.crt"))).toString("base64");
    const second = (await readFile(join(dir,"two.crt"))).toString("base64");
    const context = "kind-terrapod-phase1";
    const config = {"current-context":context,clusters:[{cluster:{server:"https://127.0.0.1:1234","certificate-authority-data":first}}]};
    const saved = "clusters:\n- cluster:\n    certificate-authority-data: " + first + "\n";
    const nodes = [{metadata:{name:"terrapod-phase1-control-plane"}}];
    validateDefaultKubeEnvironment({});
    assert.throws(() => validateDefaultKubeEnvironment({KUBECONFIG:"other"}), /retargeting/);
    validateFixtureKubeContext({context,config,saved,nodes});
    assert.throws(() => validateFixtureKubeContext({context:"other",config,saved,nodes}), /default Kubernetes context/);
    const wrongCA = structuredClone(config); wrongCA.clusters[0].cluster["certificate-authority-data"] = second;
    assert.throws(() => validateFixtureKubeContext({context,config:wrongCA,saved,nodes}), /CA differs/);
    const remote = structuredClone(config); remote.clusters[0].cluster.server = "https://example.org";
    assert.throws(() => validateFixtureKubeContext({context,config:remote,saved,nodes}), /loopback/);
    assert.throws(() => validateFixtureKubeContext({context,config,saved,nodes:[{metadata:{name:"other"}}]}), /Wrong isolated/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
