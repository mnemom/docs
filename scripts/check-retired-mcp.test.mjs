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
test("flags a claim about the live state of the control-plane MCP", () => {
  assert.equal(scanText("It now answers only a notice and exposes no tools.")[0].rule, "live-state-claim");
});
test("allows the endpoint named with 'is moving'", () => {
  assert.deepEqual(scanText("The control-plane MCP at `api.mnemom.ai/mcp` is moving; use the CLI."), []);
});
test("flags a link to the not-yet-public skills repo", () => {
  assert.equal(scanText("[skill](https://github.com/mnemom/skills)")[0].rule, "skills-repo-link");
});
