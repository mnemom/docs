import test from "node:test";
import assert from "node:assert/strict";
import { scanText } from "./check-retired-mcp.mjs";

test("flags the retired endpoint as a server to add", () => {
  const r = scanText("claude mcp add --transport http mnemom https://api.mnemom.ai/mcp");
  assert.equal(r[0].rule, "retired-endpoint");
});
test("allows a line that says the endpoint is retired", () => {
  assert.deepEqual(scanText("`api.mnemom.ai/mcp` is retired and answers a notice."), []);
});
test("flags a hard-coded tool count, not the word three", () => {
  assert.equal(scanText("75 tools mirroring the CLI")[0].rule, "tool-count");
  assert.deepEqual(scanText("Three tools, read-only."), []);
});
test("flags retired tool names", () => {
  assert.equal(scanText("call `seal_contracts`")[0].rule, "retired-tool");
});
test("the docs MCP stays allowed", () => {
  assert.deepEqual(scanText("claude mcp add --transport http mnemom-docs https://docs.mnemom.ai/mcp"), []);
});
