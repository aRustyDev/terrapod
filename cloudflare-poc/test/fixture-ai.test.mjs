import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
const built = await build({
  entryPoints: ["src/fixture-ai.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { fixturePlanShape, fixturePlanSummary } = await import(
  "data:text/javascript;base64," +
    Buffer.from(built.outputFiles[0].text).toString("base64")
);
const input = {
  enabled: true,
  mode: "ready",
  runId: "run-12345678-1234-1234-1234-123456789abc",
  timestamp: "2026-12-03T00:00:00Z",
  plan: {
    resource_changes: [
      {
        address: "secret-address",
        change: {
          actions: ["create", "delete"],
          before: { password: "very-secret" },
          after: { token: "private-token" },
        },
      },
    ],
    context: "freeform-sensitive",
  },
};
test("fixture accepts only enumerated action counts and emits pinned response", async () => {
  assert.deepEqual(fixturePlanShape(input.plan), {
    actions: { create: 1, update: 0, delete: 1, read: 0, "no-op": 0 },
  });
  const result = await fixturePlanSummary(input).json();
  assert.equal(result.data.type, "plan-summaries");
  assert.equal(result.data.attributes.status, "ready");
  assert.equal(result.data.attributes["risk-level"], "medium");
  assert.equal(result.data.relationships.run.data.id, input.runId);
  const text = JSON.stringify(result);
  for (const value of [
    "secret-address",
    "very-secret",
    "private-token",
    "freeform-sensitive",
  ])
    assert(!text.includes(value));
});
test("fixture opt-in, unavailable and failure modes are explicit", async () => {
  assert.equal(fixturePlanSummary({ ...input, enabled: false }).status, 404);
  assert.equal(
    fixturePlanSummary({ ...input, mode: "unavailable" }).status,
    404,
  );
  const failure = await fixturePlanSummary({
    ...input,
    mode: "failure",
  }).json();
  assert.equal(failure.data.attributes.status, "errored");
  assert.equal(
    failure.data.attributes["error-message"],
    "Fixture summary unavailable",
  );
  assert.equal(fixturePlanSummary({ ...input, runId: "bad" }).status, 422);
});
