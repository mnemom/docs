#!/usr/bin/env node
/**
 * check-retired-mcp.mjs — the control-plane MCP (api.mnemom.ai/mcp) is retired.
 *
 * Only the docs MCP (https://docs.mnemom.ai/mcp) is a server to add. This gate
 * fails when a page (any locale):
 *   - names api.mnemom.ai/mcp without saying it is retired on the same line,
 *   - hard-codes a tool count of two or more digits ("75 tools"),
 *   - names a retired control-plane tool (claim_agent, seal_contracts, ...),
 *   - tells the reader to install the retired Claude-customizing plugin.
 * changelog.mdx is history and is skipped. Exit 0 clean, 1 on findings.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([".git", "node_modules", "scripts", ".mnemom", ".github", "api-reference"]);
const SKIP_FILES = new Set(["changelog.mdx"]);
const TOOLS = [
  "claim_agent", "get_agent", "list_agents", "query_traces", "get_mu_balance",
  "seal_contracts", "get_jobs", "stop_job", "update_contract", "get_agent_session",
  "get_agent_costs", "get_billing_mu_ledger", "get_alignment_by_agent",
  "put_alignment_by_agent", "get_protection_by_agent", "put_protection_by_agent",
];
const RULES = [
  { id: "retired-endpoint", re: /api\.mnemom\.ai\/mcp/i, unless: /retir|moving|moviendo|déménagement/i,
    msg: "api.mnemom.ai/mcp is retired; do not present it as a server to add" },
  { id: "live-state-claim", re: /answers only a notice|now answers a notice|exposes no tools|no longer serves tools|ya no (?:sirve|expone)|ne répond plus qu/i,
    msg: "claims the live state of api.mnemom.ai/mcp; say it is moving, not that it already stopped" },
  { id: "tool-count", re: /\b\d{2,}\s+(?:read-only\s+)?tools\b/i,
    msg: "hard-coded tool count" },
  { id: "retired-tool", re: new RegExp("`(?:" + TOOLS.join("|") + ")`"),
    msg: "names a retired control-plane MCP tool" },
  { id: "skills-repo-link", re: /github\.com\/mnemom\/skills/i,
    msg: "mnemom/skills is not public yet; do not link it until it exists" },
  { id: "plugin", re: /\bMnemom plugin\b|\/plugin (?:install|marketplace)/i,
    msg: "refers to the removed Claude plugin" },
];

export function scanText(text, file = "<text>") {
  const out = [];
  text.split("\n").forEach((line, i) => {
    for (const r of RULES) {
      if (r.re.test(line) && !(r.unless && r.unless.test(line))) {
        out.push({ file, line: i + 1, rule: r.id, msg: r.msg });
      }
    }
  });
  return out;
}

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walk(p, acc); }
    else if (/\.(mdx?|txt)$/.test(name) && !SKIP_FILES.has(name)) acc.push(p);
  }
  return acc;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const findings = walk(root).flatMap((f) => scanText(readFileSync(f, "utf8"), relative(root, f)));
  for (const f of findings) console.error(`${f.file}:${f.line} [${f.rule}] ${f.msg}`);
  if (findings.length) { console.error(`check-retired-mcp: ${findings.length} finding(s)`); process.exit(1); }
  console.log("check-retired-mcp: clean");
}
