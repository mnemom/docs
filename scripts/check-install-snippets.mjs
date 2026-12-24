#!/usr/bin/env node
/**
 * check-install-snippets.mjs: one source for "how do I install Mnemom".
 *
 * The install commands live in snippets/install-*.mdx (one plain fenced block per
 * file). Docs pages include a snippet instead of typing the command, and the
 * website reads the same files at build (mnemom-website: scripts/sync-install-snippets.mjs).
 *
 * Offline (default, CI-safe):
 *   1. Every snippet is exactly one fenced code block and nothing else (the website
 *      renders it with its own copy button; Mintlify-only parts would not render there).
 *   2. A snippet command typed by hand in a page is a RATCHET violation unless the page
 *      is in scripts/install-snippets-allowlist.json with at least that many copies.
 *      The allowlist can only shrink: add no new typed copies, include the snippet.
 * Online (--online): every npm / PyPI package named by a snippet exists on its registry
 * (a wrong name like `npm install agent-alignment-protocol` is a 404 on npm).
 *
 * --write-allowlist rewrites the allowlist from the current tree (use when REMOVING copies).
 * Node built-ins only.
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", ".github", "node_modules", "scripts", "snippets", "specs", "app_docs", "images", "logo", "fonts"]);
const ALLOWLIST_PATH = join(ROOT, "scripts", "install-snippets-allowlist.json");

/** The one fenced block in a snippet file, or throws if it is anything else. */
export function parseSnippet(text, name = "snippet") {
  const m = text.match(/^```([a-z]*)\n([\s\S]*?)\n```\n?$/);
  if (!m) throw new Error(`${name}: must be exactly one fenced code block and nothing else`);
  const command = m[2].trim();
  if (!command || command.includes("\n")) throw new Error(`${name}: must hold exactly one command line`);
  return { lang: m[1] || "bash", command };
}

export function loadSnippets(root = ROOT) {
  const dir = join(root, "snippets");
  const out = {};
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).sort()) {
    const m = f.match(/^install-(.+)\.mdx$/);
    if (m) out[m[1]] = parseSnippet(readFileSync(join(dir, f), "utf8"), `snippets/${f}`);
  }
  return out;
}

function* pages(dir, root) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) || dir !== root) yield* pages(join(dir, e.name), root);
      continue;
    }
    if (/\.(mdx|md)$/.test(e.name) && !(dir === root && /^(AGENTS|SECURITY|README)/.test(e.name)))
      yield join(dir, e.name);
  }
}

/** How many times each page types a snippet command by hand (a whole line, or inline in `code`). */
export function countTyped(snippets, root = ROOT) {
  const counts = {};
  const cmds = Object.values(snippets).map((s) => s.command);
  for (const file of pages(root, root)) {
    const rel = relative(root, file);
    if (rel.split("/").some((p, i) => i === 0 && SKIP_DIRS.has(p))) continue;
    let n = 0;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const t = line.trim();
      for (const c of cmds) if (t === c || t.includes("`" + c + "`")) n++;
    }
    if (n) counts[rel] = n;
  }
  return counts;
}

export function ratchet(counts, allow) {
  const problems = [];
  for (const [file, n] of Object.entries(counts)) {
    const ok = allow[file] ?? 0;
    if (n > ok)
      problems.push(`${file}: ${n} hand-typed install command(s), ${ok} allowed. Include the snippet from /snippets/install-*.mdx instead of typing the command.`);
  }
  return problems;
}

export function packagesOf(snippets) {
  const pk = [];
  for (const [id, { command }] of Object.entries(snippets)) {
    const npm = command.match(/^npm (?:install|i)\s+(?:-\S+\s+)*(\S+)$/);
    const pip = command.match(/^pip install\s+(\S+)$/);
    if (npm) pk.push({ id, registry: "npm", name: npm[1].replace(/@[\d.]+$|@latest$/, "") });
    else if (pip) pk.push({ id, registry: "pypi", name: pip[1] });
  }
  return pk;
}

export function registryUrl(p) {
  return p.registry === "npm"
    ? `https://registry.npmjs.org/${p.name.replaceAll("/", "%2F")}`
    : `https://pypi.org/pypi/${p.name}/json`;
}

async function online(snippets) {
  const bad = [];
  for (const p of packagesOf(snippets)) {
    const url = registryUrl(p);
    const r = await fetch(url).catch(() => null);
    if (!r) bad.push(`${p.id}: could not reach ${p.registry} for ${p.name}`);
    else if (r.status !== 200) bad.push(`${p.id}: ${p.name} is not on ${p.registry} (HTTP ${r.status})`);
    else console.log(`ok  ${p.registry.padEnd(4)} ${p.name}`);
  }
  return bad;
}

async function main() {
  const args = process.argv.slice(2);
  const snippets = loadSnippets();
  if (!Object.keys(snippets).length) { console.error("no snippets/install-*.mdx found"); process.exit(1); }
  const counts = countTyped(snippets);
  if (args.includes("--write-allowlist")) {
    writeFileSync(ALLOWLIST_PATH, JSON.stringify({ _note: "Hand-typed copies of snippet commands that still exist. This can only shrink: replace a copy with the snippet, then re-run with --write-allowlist.", pages: counts }, null, 2) + "\n");
    console.log(`wrote ${relative(ROOT, ALLOWLIST_PATH)} (${Object.keys(counts).length} pages)`);
    return;
  }
  const allow = existsSync(ALLOWLIST_PATH) ? JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8")).pages : {};
  const problems = ratchet(counts, allow);
  if (args.includes("--online")) problems.push(...(await online(snippets)));
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
  console.log(`install snippets ok: ${Object.keys(snippets).length} snippets, ${Object.values(counts).reduce((a, b) => a + b, 0)} allowed typed copies`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
