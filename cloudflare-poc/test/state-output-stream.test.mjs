import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const script = await build({ entryPoints: [new URL("../src/state-output-stream.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "node", write: false });
const { rootOutputs } = await import("data:text/javascript;base64," + Buffer.from(script.outputFiles[0].text).toString("base64"));
function stream(text, chunk = 1) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += chunk) controller.enqueue(bytes.slice(i, i + chunk)); controller.close(); } });
}
test("streaming root extraction handles byte boundaries and exact nested numbers", async () => {
  const input = '{"other":{"outputs":"wrong","escaped":"\\\"}"},"outputs":{"é":{"value":[9007199254740993,-1.234e+56] }},"tail":[1,2]}';
  for (const chunk of [1, 2, 7, 64, 65536]) {
    const result = await rootOutputs(stream(input, chunk));
    assert.equal(JSON.stringify(result), '{"é":{"value":[9007199254740993,-1.234e+56]}}');
  }
});
test("streaming extraction rejects truncation and limits output size", async () => {
  await assert.rejects(rootOutputs(stream('{"outputs":{"x":1}')), { status: 503 });
  await assert.rejects(rootOutputs(stream('{"outputs":{"x":"12345"}}'), 4), { status: 413 });
  assert.equal(await rootOutputs(stream('{"resources":[1,2]}')), undefined);
});

test("long unrelated root keys do not prevent output extraction", async () => {
  const document = JSON.stringify({ ["x".repeat(100000)]: 1, outputs: { answer: { value: 42 } } });
  assert.equal(JSON.stringify(await rootOutputs(stream(document, 4096))), '{"answer":{"value":42}}');
});
