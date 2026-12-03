import assert from "node:assert/strict";
import {createHash, X509Certificate} from "node:crypto";

export function validateDefaultKubeEnvironment(env) {
  assert.ok(!env.KUBECONFIG, "Use kubectl's default configuration without KUBECONFIG retargeting");
}

export function validateFixtureKubeContext({context, config, saved, nodes}) {
  assert.equal(context, "kind-terrapod-phase1", "The default Kubernetes context is not the isolated fixture");
  assert.equal(config["current-context"], context);
  const cluster = config.clusters?.[0]?.cluster;
  const server = new URL(cluster?.server);
  assert.equal(server.protocol, "https:");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(server.hostname), "Fixture Kubernetes API must be loopback-only");
  const certificates = [...saved.matchAll(/^\s*certificate-authority-data:\s*["']?([A-Za-z0-9+/=]+)["']?\s*$/gm)];
  assert.equal(certificates.length, 1, "Saved disposable kubeconfig must contain exactly one CA");
  const savedCA = new X509Certificate(Buffer.from(certificates[0][1], "base64"));
  const currentCA = new X509Certificate(Buffer.from(cluster["certificate-authority-data"] ?? "", "base64"));
  assert.equal(createHash("sha256").update(currentCA.raw).digest("hex"),
    createHash("sha256").update(savedCA.raw).digest("hex"), "Default context CA differs from the saved disposable cluster");
  if (nodes) assert.deepEqual(nodes.map(node => node.metadata.name), ["terrapod-phase1-control-plane"], "Wrong isolated kind cluster");
}
