#!/usr/bin/env node
/**
 * test-any-harness-snippets.mjs: runs every snippet in scripts/any-harness-snippets/ offline against
 * a local stub gateway and checks (1) the snippet sent the documented harness headers the page
 * promises, with the right values, and (2) the page gateway/any-harness.mdx carries each snippet
 * byte-for-byte (no drift). No network, no provider key, no paid model call.
 *
 * Needs the SDKs and clients on the machine; point at them with
 *   HARNESS_SDK_TS_DIR   a dir whose node_modules hold @mnemom/harness, openai, @google/genai
 *   HARNESS_SDK_PY_SRC   the harness-sdk-py `src` dir
 *   HARNESS_PY           a python with openai, litellm, claude-agent-sdk
 * A snippet whose runtime is missing is reported SKIPPED and fails the run unless --allow-skip.
 *
 * Usage: node scripts/test-any-harness-snippets.mjs [--allow-skip] [--only name]
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "any-harness-snippets");
const page = readFileSync(join(here, "..", "gateway", "any-harness.mdx"), "utf8");
const args = process.argv.slice(2);
const allowSkip = args.includes("--allow-skip");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;

const tsDir = process.env.HARNESS_SDK_TS_DIR;
const pySrc = process.env.HARNESS_SDK_PY_SRC;
const py = process.env.HARNESS_PY ?? "python3";

const MNEMOM_KEY = "mnm_stub_not_real";
/** Headers every snippet must send, besides the harness name. Tool map only where it is declared. */
const SNIPPETS = {
  "openai_chat.py": { path: /\/openai\/v1\/chat\/completions$/, harness: "my-loop", workdir: true },
  "openai_responses.mjs": { path: /\/openai\/v1\/responses$/, harness: "my-loop", workdir: true },
  "gemini.mjs": { path: /\/gemini\/v1(?:beta)?\/models\/.*:generateContent$/, harness: "my-loop", workdir: true },
  "litellm_example.py": { path: /\/openai\/v1\/chat\/completions$/, harness: "my-loop", workdir: true },
  "agent_sdk.py": { path: /\/anthropic\/v1\/messages/, harness: "my-agent", workdir: true, lenient: true },
  "custom_loop.mjs": {
    path: /\/openai\/v1\/chat\/completions$/,
    harness: "my-loop",
    workdir: true,
    custom: (reqs) => {
      const classes = reqs.map((r) => r.headers["x-mnemom-request-class"] ?? "(none)");
      const threads = reqs.map((r) => r.headers["x-mnemom-thread-id"]);
      const fails = [];
      if (reqs.length !== 3) fails.push(`expected 3 requests, saw ${reqs.length}`);
      if (classes.join() !== "(none),subagent,side_query") fails.push(`classes ${classes.join()}`);
      if (threads.join() !== "main-1,sub-1,main-1") fails.push(`threads ${threads.join()}`);
      if (reqs[1]?.headers["x-mnemom-parent-thread-id"] !== "main-1") fails.push("no parent thread");
      if (!reqs[0]?.headers["x-mnemom-tool-map"]) fails.push("no tool map");
      return fails;
    },
  },
};

const CHAT = { id: "c1", object: "chat.completion", created: 1, model: "stub", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hello" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
const RESPONSES = { id: "r1", object: "response", created_at: 1, status: "completed", model: "stub", output: [{ type: "message", id: "m1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "hello", annotations: [] }] }], parallel_tool_calls: true, tool_choice: "auto", tools: [] };
const GEMINI = { candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP", index: 0 }] };

function startStub() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      const send = (o) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(o)); };
      if (/\/chat\/completions$/.test(req.url)) return send(CHAT);
      if (/\/responses$/.test(req.url)) return send(RESPONSES);
      if (/:generateContent/.test(req.url)) return send(GEMINI);
      res.statusCode = 500;
      send({ error: "stub: not served" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })));
}

function run(cmd, argv, cwd, env) {
  return new Promise((resolve) => {
    const p = spawn(cmd, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    const t = setTimeout(() => p.kill("SIGKILL"), 90_000);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
    p.on("error", (e) => { clearTimeout(t); resolve({ code: 127, out: String(e) }); });
  });
}

function pageHasSnippet(name) {
  const src = readFileSync(join(dir, name), "utf8").trimEnd();
  return page.includes("```" + (name.endsWith(".py") ? "python" : "javascript") + " " + `title="${name}"` + "\n" + src + "\n```");
}

let failed = 0;
for (const [name, want] of Object.entries(SNIPPETS)) {
  if (only && only !== name) continue;
  const isPy = name.endsWith(".py");
  const runtimeOk = isPy ? Boolean(pySrc) : Boolean(tsDir);
  if (!runtimeOk) {
    console.log(`SKIPPED ${name}: ${isPy ? "HARNESS_SDK_PY_SRC" : "HARNESS_SDK_TS_DIR"} not set`);
    if (!allowSkip) failed++;
    continue;
  }
  const problems = [];
  if (!pageHasSnippet(name)) problems.push("gateway/any-harness.mdx does not carry this snippet verbatim");
  const { server, seen, port } = await startStub();
  const work = mkdtempSync(join(tmpdir(), "any-harness-"));
  const home = mkdtempSync(join(tmpdir(), "any-harness-home-"));
  const env = {
    PATH: process.env.PATH, HOME: home,
    MNEMOM_GATEWAY: `http://127.0.0.1:${port}`,
    MNEMOM_API_KEY: MNEMOM_KEY, OPENAI_API_KEY: "sk-stub-not-real",
    GEMINI_API_KEY: "stub-not-real", ANTHROPIC_API_KEY: "sk-ant-stub-not-real",
    PYTHONPATH: pySrc ?? "", NODE_PATH: tsDir ? join(tsDir, "node_modules") : "",
  };
  const file = join(dir, name);
  // ESM snippets resolve packages from the snippet's folder: run a copy beside the clients.
  let r;
  if (isPy) r = await run(py, ["-I", "-c", `import sys,runpy; sys.path.insert(0, ${JSON.stringify(pySrc)}); runpy.run_path(${JSON.stringify(file)}, run_name="__main__")`], work, env);
  else {
    const copy = join(tsDir, `.snippet-${process.pid}-${name}`);
    writeFileSync(copy, readFileSync(file));
    r = await run(process.execPath, [copy], tsDir, env);
    rmSync(copy, { force: true });
  }
  await new Promise((r2) => server.close(r2));
  rmSync(work, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  const reqs = seen.filter((s) => want.path.test(s.url));
  if (!want.lenient && r.code !== 0) problems.push(`exit ${r.code}: ${r.out.slice(-400)}`);
  if (reqs.length === 0) problems.push(`stub never saw a request matching ${want.path} (saw: ${seen.map((s) => s.url).join(", ") || "none"})`);
  for (const q of reqs) {
    const h = q.headers;
    if (h["x-mnemom-harness"] !== want.harness) problems.push(`x-mnemom-harness=${h["x-mnemom-harness"]}`);
    if (want.workdir && !String(h["x-mnemom-workdir"] ?? "").startsWith("/")) problems.push("x-mnemom-workdir missing or not absolute");
    if (h["x-mnemom-api-key"] !== MNEMOM_KEY) problems.push("x-mnemom-api-key not sent");
  }
  if (want.custom) problems.push(...want.custom(reqs));
  console.log(`${problems.length ? "FAIL" : "PASS"} ${name} (${reqs.length} request${reqs.length === 1 ? "" : "s"} seen)`);
  for (const p of problems) console.log(`  - ${p}`);
  if (problems.length) failed++;
}
process.exit(failed ? 1 : 0);
