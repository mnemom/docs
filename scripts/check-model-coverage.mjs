#!/usr/bin/env node
/**
 * check-model-coverage.mjs — supported-model reconciliation gate.
 *
 * Two canonical surfaces name the models the v1 promise applies to:
 *   · quickstart/gateway.mdx        (Supported providers table)
 *   · concepts/provider-support.mdx (Supported-models cards + `supported_models:` YAML)
 *
 * They drifted apart (gateway listed GPT-5.2 / Gemini 3 Pro and omitted Opus 4.8
 * / GPT-5 Codex / o3), and nothing reconciled either page against the gateway's
 * `/models.json` registry it self-declares as the source of truth. `mint
 * broken-links` cannot catch this — it validates in-content LINKS, never the
 * MODEL NAMES asserted in prose/tables. This script closes that gap.
 *
 * It:
 *   1. Loads the model registry (see loadRegistry precedence below) and builds a
 *      supported-model index (ids + normalized marketing names).
 *   2. Extracts each page's ASSERTED-SUPPORTED model set from a deterministically
 *      delimited region bounded by HTML-comment sentinels:
 *        <!-- model-coverage:supported:start -->
 *        …authoritative supported-model list…
 *        <!-- model-coverage:supported:end -->
 *      Only text inside the sentinels is parsed; deprecation/passthrough tables,
 *      AIP footnotes, cost prose and curl examples elsewhere are ignored, so a
 *      passthrough `gemini-3-pro`/`gpt-4o` mention never gets mis-flagged.
 *   3. FAILS when either page (a) claims a model absent from the registry's
 *      SUPPORTED set (an "unknown claim"), (b) is missing its sentinel region
 *      (fail-closed — a dropped delimiter must not pass vacuously), or (c)
 *      disagrees with the other page (symmetric difference of claimed ids).
 *   4. Lifecycle rows (MNE-8796). The gateway marks a deprecated or retired
 *      model with a `lifecycle` entry ({ deprecated_on, retired_on, successor })
 *      and never removes its row. For every registry row with a lifecycle,
 *      concepts/provider-support.mdx must carry a table row whose first cell is
 *      the id, with a status cell reading "Retired <retired_on>" (and naming the
 *      successor) once retired_on is on or before today (UTC), or, before that
 *      day, a row naming the retired_on date and "Deprecated <deprecated_on>"
 *      when set. A retired id claimed inside a supported region also FAILS:
 *      it is still listed, but as retired, not as a current choice. The
 *      registry renders a retired row `supported: false`. The rule fires on
 *      that row and on a row that still says `supported: true` (a body built
 *      before the retire day, or a stale snapshot). Before its retired_on day
 *      the id may still be claimed, the provider still serves it.
 *   5. Translations. Where `fr/` or `es/` holds a translation of either page,
 *      its sentinel region gets rules (a) and (b) and the retired-claim rule,
 *      but not (c): a translation may lag its English source, and
 *      check-i18n-lag.mjs tracks that. A retired model must still leave every
 *      translated list.
 *   5b. Route lists. gateway/router-cross-dialect.mdx (SUBSET_PAGE_FILES) lists
 *      the models one route accepts. It gets the same rules as a translation.
 *   6. Snapshot drift. When the live registry loads, the committed snapshot is
 *      compared with it (ids, row order, name, provider, supported, lifecycle).
 *      Drift FAILS, except on a pull request (GITHUB_EVENT_NAME=pull_request),
 *      where it is a warning: the gateway change ships before the docs change.
 *      On a pull request, drift still FAILS when a page claims an id the
 *      snapshot does not list as supported (follow-up to docs#824): the
 *      offline fallback would reject that claim, and the push run on main
 *      would go red once it merged.
 *      `--write-snapshot` regenerates the snapshot from the live registry.
 *
 * Sibling to check-path-references.mjs / check-redirects.mjs; same contract:
 *   Exits 0 clean. Exits 1 on any failure (unknown claim, disagreement, snapshot drift, missing
 *   sentinel region, registry hard-failure, or a failed self-test). Exits 2 on
 *   bad CLI usage.
 *
 * No new dependency: Node ≥22 (per `engines`) ships global `fetch`; everything
 * else is `node:*`.
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { argv, env, exit } from "node:process";

// ── Configuration ────────────────────────────────────────────────────────────
const DEFAULT_REGISTRY_URL = "https://gateway.mnemom.ai/models.json";
const SENTINEL_START = "<!-- model-coverage:supported:start -->";
const SENTINEL_END = "<!-- model-coverage:supported:end -->";

// The two canonical pages whose supported-model regions must reconcile.
const PAGE_FILES = ["quickstart/gateway.mdx", "concepts/provider-support.mdx"];

// Locale trees whose translation of a PAGE_FILES page, where one exists at
// `<locale>/<page>`, is checked for retired and unknown claims (the same
// locales check-i18n-lag.mjs tracks).
const LOCALES = ["fr", "es"];

// Pages that list a SUBSET of the supported models (one route's allowlist, not
// the whole promise). Their sentinel region gets the sentinel, unknown-claim and
// retired-claim rules but stays out of the cross-page agreement, the same
// treatment as a translation. Follow-up to docs#794: the /router OpenAI list
// kept gpt-5 and o3 after both retired, and no check read it.
const SUBSET_PAGE_FILES = ["gateway/router-cross-dialect.mdx"];

const scriptDir = () => dirname(fileURLToPath(import.meta.url));
const DEFAULT_SNAPSHOT = () => join(scriptDir(), "model-registry-snapshot.json");

// ── Registry loading ─────────────────────────────────────────────────────────
// Resolves the registry in precedence order:
//   1. MODEL_REGISTRY_PATH env  → a local file (source: "local").
//   2. fetch(MODEL_REGISTRY_URL || default) → the live registry (source: "live").
//   3. the committed snapshot   → offline fallback (source: "snapshot").
//
// NOTE: this extends the `_load-spec.mjs` idiom (env-path override → live fetch)
// with a THIRD tier — the committed snapshot — because the registry gate must
// never fail in offline CI. `_load-spec.mjs` deliberately has only two tiers and
// throws on a network error, since the OpenAPI spec loader assumes network
// access; the registry loader here fails closed to a committed file instead.
// The live-fetch error is swallowed on purpose; only a missing/unparseable
// snapshot is a hard failure.
export async function loadRegistry({ env: e = env, fetchImpl = fetch, snapshotPath = DEFAULT_SNAPSHOT() } = {}) {
  // Tier 1 — explicit local file.
  if (e.MODEL_REGISTRY_PATH) {
    const p = resolve(e.MODEL_REGISTRY_PATH);
    if (!existsSync(p)) {
      throw new Error(`MODEL_REGISTRY_PATH=${p} was set but the file does not exist.`);
    }
    return { models: parseModels(readFileSync(p, "utf8"), p), source: "local" };
  }

  // Tier 2 — live registry (best-effort; a network error falls through).
  const url = e.MODEL_REGISTRY_URL || DEFAULT_REGISTRY_URL;
  try {
    const res = await fetchImpl(url);
    if (res && res.ok) {
      const text = await res.text();
      return { models: parseModels(text, url), source: "live" };
    }
  } catch {
    // Swallow: offline/flaky registry must never fail the gate; fall back.
  }

  // Tier 3 — committed snapshot (deterministic backstop).
  if (!existsSync(snapshotPath)) {
    throw new Error(
      `Registry unavailable: live fetch failed and no committed snapshot at ${snapshotPath}.`,
    );
  }
  return { models: parseModels(readFileSync(snapshotPath, "utf8"), snapshotPath), source: "snapshot" };
}

// The gateway serves /models.json keyed by provider ({ anthropic: [...],
// openai: [...], gemini: [...] }, rows without a `provider` field). The committed
// snapshot uses the flat { models: [{ ..., provider }] } shape. Both are accepted
// and normalized to the flat list. Before MNE-8796 only the flat shape parsed,
// so the live tier always threw, was swallowed above, and every run silently
// read the snapshot. Every top-level array is a provider list, so a provider the
// gateway adds later is read rather than dropped.
function parseModels(text, whence) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(`Registry at ${whence} is not valid JSON: ${err.message}`);
  }
  if (doc && Array.isArray(doc.models)) return doc.models;
  const providers = doc && typeof doc === "object" ? Object.keys(doc).filter((p) => Array.isArray(doc[p])) : [];
  if (providers.length > 0) {
    return providers.flatMap((p) =>
      doc[p].filter((m) => m && typeof m === "object").map((m) => ({ ...m, provider: p })),
    );
  }
  throw new Error(`Registry at ${whence} has no "models" array and no provider-keyed lists.`);
}

// ── Registry index ───────────────────────────────────────────────────────────
// Normalize a marketing name for case/whitespace-insensitive matching.
export const normalizeName = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();

// Builds resolution vocabularies from the registry's SUPPORTED entries, plus
// every row retired as of `now`. The registry renders a retired row
// supported:false, and indexing it anyway lets a claim on it resolve to its id
// (so "GPT-5 Codex" is not read as "GPT-5" plus residue) and fail as a retired
// claim in checkModelCoverage.
//   supportedIds:   Set<string> of canonical ids (compared verbatim)
//   supportedNames: Set<string> of normalized marketing names
//   nameToId:       Map<normalizedName, id>
//   allKnown:       Set<string> of every id (supported + passthrough) for logging
export function buildRegistryIndex(models, now = new Date()) {
  const supportedIds = new Set();
  const supportedNames = new Set();
  const nameToId = new Map();
  const allKnown = new Set();
  for (const m of models) {
    if (!m || typeof m.id !== "string") continue;
    allKnown.add(m.id);
    if (m.supported !== true && !isRetired(m, now)) continue;
    supportedIds.add(m.id);
    if (typeof m.name === "string" && m.name.trim()) {
      const norm = normalizeName(m.name);
      supportedNames.add(norm);
      nameToId.set(norm, m.id);
    }
    // The id itself is also a resolvable name (covers pages that use the id as
    // its own display text, e.g. "o3").
    nameToId.set(normalizeName(m.id), m.id);
    supportedNames.add(normalizeName(m.id));
  }
  return { supportedIds, supportedNames, nameToId, allKnown };
}

// Resolve a single token (an id or marketing name) to a supported id, or null.
function resolveToken(token, index) {
  const t = String(token).trim();
  if (!t) return null;
  if (index.supportedIds.has(t)) return t;
  const norm = normalizeName(t);
  if (index.nameToId.has(norm)) return index.nameToId.get(norm);
  return null;
}

// ── Sentinel region extraction ───────────────────────────────────────────────
// Returns the text between the first start/end sentinels, or null when the
// region is absent/unterminated (which the caller treats as a fail-closed error).
export function extractSentinelRegion(text) {
  const start = text.indexOf(SENTINEL_START);
  if (start === -1) return null;
  const end = text.indexOf(SENTINEL_END, start + SENTINEL_START.length);
  if (end === -1) return null;
  return text.slice(start + SENTINEL_START.length, end);
}

// A residual token looks like a model claim: starts with a letter and contains a
// digit, built only from model-name characters (letters/digits/space/.-/). This
// deliberately excludes prose (parentheses, colons, slashes-with-words) so AIP
// or auth-header cells inside a wrapped table are never mis-flagged.
const MODEL_SHAPE = /^[A-Za-z][A-Za-z0-9][A-Za-z0-9.\-/ ]*\d[A-Za-z0-9.\-/ ]*$/;

// Build a boundary-aware, whitespace-tolerant matcher for a known marketing name
// so "GPT-5" matches "GPT-5," but NOT the longer unknown token "GPT-5.2".
function nameMatcher(name) {
  const escaped = name
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(`(?<![\\w.\\-/])${escaped}(?![\\w.\\-/])`, "gi");
}

// extractSupportedClaims(regionText, index) → { claimedIds:Set, unknownClaims:Set }
//
// Tokenization contract (deterministic; handles the mixed JSX + YAML region):
//   · YAML list items — lines matching /^\s*-\s+(candidate)/ — are one candidate
//     each (typically a canonical id). Resolve → claimed id, else → unknown claim.
//   · Marketing names — for every OTHER line, JSX attributes (key="value",
//     key={expr}) are stripped first so attribute values like title="Anthropic"
//     never register; then known supported names are consumed longest-first with
//     word boundaries. Any residual model-SHAPED fragment (on a line that carried
//     at least one known name) is an unknown claim, catching a stray "GPT-5.2".
export function extractSupportedClaims(regionText, index) {
  const claimedIds = new Set();
  const unknownClaims = new Set();

  // Longest-first so "GPT-5 Codex" is consumed before "GPT-5", "o3-mini" before "o3".
  const names = [...index.supportedNames]
    .map((norm) => ({ norm, id: index.nameToId.get(norm) }))
    .sort((a, b) => b.norm.length - a.norm.length);

  for (const rawLine of regionText.split(/\r?\n/)) {
    // YAML list item → a single candidate token.
    const li = rawLine.match(/^\s*-\s+(\S.*?)\s*$/);
    if (li) {
      // A Markdown list writes the id as inline code (`gpt-5.6-sol`).
      const candidate = li[1].trim().replace(/^`([^`]+)`$/, "$1");
      const id = resolveToken(candidate, index);
      if (id) claimedIds.add(id);
      else unknownClaims.add(candidate);
      continue;
    }

    // Strip JSX attributes so their values can't be read as model tokens.
    let residual = rawLine
      .replace(/[\w-]+\s*=\s*"[^"]*"/g, " ")
      .replace(/[\w-]+\s*=\s*'[^']*'/g, " ")
      .replace(/[\w-]+\s*=\s*\{[^}]*\}/g, " ");

    // Consume known supported names (boundary-aware), collecting their ids.
    let foundKnown = false;
    for (const { norm, id } of names) {
      const re = nameMatcher(norm);
      if (re.test(residual)) {
        foundKnown = true;
        claimedIds.add(id);
        residual = residual.replace(nameMatcher(norm), " ");
      }
    }

    // Only hunt for unknown model-shaped tokens on lines that ARE a model list
    // (carried at least one known name) — prose lines are left alone.
    if (!foundKnown) continue;
    for (const cell of residual.split(/[|,]/)) {
      const frag = cell.trim();
      if (frag && MODEL_SHAPE.test(frag)) unknownClaims.add(frag);
    }
  }

  return { claimedIds, unknownClaims };
}

// ── Lifecycle rows ───────────────────────────────────────────────────────────
// The page whose tables must carry a row for every registry row with a lifecycle.
const LIFECYCLE_PAGE = "concepts/provider-support.mdx";

// Retired once `now` reaches 00:00 UTC on retired_on, the same rule as the
// gateway's isRetired. A marker landed ahead of the provider date changes
// nothing until then: the id may still be listed as supported.
const isRetired = (m, now = new Date()) => {
  const day = m && m.lifecycle && m.lifecycle.retired_on;
  return Boolean(day) && now.getTime() >= Date.parse(`${day}T00:00:00Z`);
};

// Splits a markdown table line into trimmed cells ("| a | b |" → ["a", "b"]).
function tableCells(line) {
  const t = line.trim();
  if (!t.startsWith("|")) return null;
  return t.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

// checkLifecycleRows(text, models) → [{ id, problem }]
//
// For each registry row with a lifecycle, finds the table row whose FIRST cell
// is `` `id` `` (alone or in a comma-separated list of backticked ids) and
// checks its status cell (the second cell):
//   · retired (retired_on on or before now) → contains "Retired <retired_on>",
//     and the row names `` `successor` `` when the registry gives one.
//   · retired_on still ahead → the row names the retired_on date (the shutdown
//     column), and the status reads "Deprecated <deprecated_on>" when set.
//   · deprecated_on only → contains "Deprecated <deprecated_on>".
export function checkLifecycleRows(text, models, now = new Date()) {
  const rows = new Map();
  for (const line of text.split(/\r?\n/)) {
    const cells = tableCells(line);
    if (!cells || cells.length < 2) continue;
    // A first cell may list several ids ("`gemini-3-pro`, `gemini-3-flash`");
    // the row then carries the lifecycle of each.
    if (!/^`[^`]+`(?:\s*,\s*`[^`]+`)*$/.test(cells[0])) continue;
    for (const [, id] of cells[0].matchAll(/`([^`]+)`/g)) {
      if (!rows.has(id)) rows.set(id, { cells, line });
    }
  }
  const problems = [];
  for (const model of models) {
    const lc = model && model.lifecycle;
    if (!lc || typeof model.id !== "string") continue;
    if (!lc.retired_on && !lc.deprecated_on) continue;
    const row = rows.get(model.id);
    if (!row) {
      problems.push({ id: model.id, problem: "no table row (the row is marked, never removed)" });
      continue;
    }
    const status = row.cells[1];
    if (isRetired(model, now)) {
      if (!status.includes(`Retired ${lc.retired_on}`)) {
        problems.push({ id: model.id, problem: `status cell must read "Retired ${lc.retired_on}", found "${status}"` });
      }
      if (lc.successor && !row.line.includes(`\`${lc.successor}\``)) {
        problems.push({ id: model.id, problem: `row must name the successor \`${lc.successor}\`` });
      }
    } else {
      if (lc.retired_on && !row.cells.slice(2).some((c) => c.includes(lc.retired_on))) {
        problems.push({ id: model.id, problem: `row must name the shutdown date ${lc.retired_on}` });
      }
      if (lc.deprecated_on && !status.includes(`Deprecated ${lc.deprecated_on}`)) {
        problems.push({ id: model.id, problem: `status cell must read "Deprecated ${lc.deprecated_on}", found "${status}"` });
      }
    }
  }
  return problems;
}

// ── Core check (exported for --self-test) ────────────────────────────────────
// Pure of process.exit / console so it can be exercised against throwaway
// fixtures. `pages` is [{ file, text }]; `registry` is { models, source }.
// `localizedPages` are the translated counterparts of `pages` (same shape): their
// regions get the sentinel, unknown-claim and retired-claim rules but are left
// out of the cross-page agreement, since a translation may lag its English
// source (check-i18n-lag.mjs tracks that). `subsetPages` (SUBSET_PAGE_FILES) get
// the same rules for the same reason: they list part of the supported set.
export function checkModelCoverage({ pages, localizedPages = [], subsetPages = [], registry, now = new Date() }) {
  const index = buildRegistryIndex(registry.models, now);

  const perPage = [
    ...pages.map((p) => ({ ...p, localized: false, subset: false })),
    ...localizedPages.map((p) => ({ ...p, localized: true, subset: false })),
    ...subsetPages.map((p) => ({ ...p, localized: false, subset: true })),
  ].map(({ file, text, localized, subset }) => {
    const region = extractSentinelRegion(text);
    if (region === null) {
      return { file, localized, subset, sentinelMissing: true, claimedIds: new Set(), unknownClaims: new Set() };
    }
    const { claimedIds, unknownClaims } = extractSupportedClaims(region, index);
    return { file, localized, subset, sentinelMissing: false, claimedIds, unknownClaims };
  });

  // Cross-page disagreement = symmetric difference of claimed ids, computed only
  // across English pages that actually have a region (a missing region is its
  // own error).
  const present = perPage.filter((p) => !p.sentinelMissing);
  const agreeing = present.filter((p) => !p.localized && !p.subset);
  const disagreements = [];
  if (agreeing.length >= 2) {
    const union = new Set();
    for (const p of agreeing) for (const id of p.claimedIds) union.add(id);
    for (const id of [...union].sort()) {
      const onlyIn = agreeing.filter((p) => !p.claimedIds.has(id)).map((p) => p.file);
      if (onlyIn.length > 0) {
        const claimedBy = agreeing.filter((p) => p.claimedIds.has(id)).map((p) => p.file);
        disagreements.push({ id, claimedBy, missingFrom: onlyIn });
      }
    }
  }

  // A supported region must not present a retired id as a current choice,
  // whether the registry row reads supported:false (a retired row, resolvable
  // through buildRegistryIndex) or still supported:true (a body built before
  // the retire day, or a stale snapshot).
  const retiredIds = new Set(registry.models.filter((m) => isRetired(m, now)).map((m) => m.id));
  const retiredClaims = [];
  for (const p of present) {
    for (const id of p.claimedIds) if (retiredIds.has(id)) retiredClaims.push({ id, file: p.file });
  }

  const lifecyclePage = pages.find((p) => p.file === LIFECYCLE_PAGE);
  const lifecycleProblems = lifecyclePage ? checkLifecycleRows(lifecyclePage.text, registry.models, now) : [];

  const ok =
    perPage.every((p) => !p.sentinelMissing && p.unknownClaims.size === 0) &&
    disagreements.length === 0 &&
    retiredClaims.length === 0 &&
    lifecycleProblems.length === 0;

  return { source: registry.source, pages: perPage, disagreements, retiredClaims, lifecycleProblems, ok };
}

// ── Snapshot drift (follow-up to docs#702) ──────────────────────────────────
// The committed snapshot is read only when the live fetch fails, so a wrong
// snapshot never showed up in a run. docs#702 hand-edited it and it ended up
// with different ids, row order and `supported` values from the live registry.
// When the live registry loads, the CLI now compares the snapshot with it,
// and `--write-snapshot` regenerates the snapshot from the live registry.
// The snapshot keeps the columns the gate reads and drops the rest (`thinking`,
// `tier`).
const SNAPSHOT_FIELDS = ["id", "name", "provider", "supported", "lifecycle"];
const SNAPSHOT_NOTE =
  "Committed fallback snapshot of the gateway /models.json registry, in a flat shape " +
  "({ models: [{ id, name, provider, supported, lifecycle? }] }), rows in registry order. " +
  "A row with a `lifecycle` entry is a deprecated or retired model the gateway keeps listed " +
  "(MNE-8796: mark, never remove). loadRegistry() in check-model-coverage.mjs uses this ONLY " +
  "when the live registry (MODEL_REGISTRY_URL, default https://gateway.mnemom.ai/models.json) " +
  "is unreachable, so offline runs stay deterministic. Do not edit by hand: regenerate it with " +
  "`node scripts/check-model-coverage.mjs --write-snapshot` after the gateway serves the change. " +
  "Each run that reads the live registry fails on drift from it (a warning on pull requests).";

// Reduces registry rows to the committed snapshot's columns, in row order.
export function snapshotRows(models) {
  return models.map((m) => {
    const row = {};
    for (const k of SNAPSHOT_FIELDS) if (m[k] !== undefined) row[k] = m[k];
    return row;
  });
}

export const serializeSnapshot = (models) =>
  JSON.stringify({ _note: SNAPSHOT_NOTE, models: snapshotRows(models) }, null, 2) + "\n";

// Key-order-insensitive value comparison for one snapshot column.
const canonical = (v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
    : JSON.stringify(v);

// Lists every way the snapshot's rows differ from the live registry's rows:
// a row only one side has, a column with a different value, and row order.
export function diffSnapshot(snapshotModels, liveModels) {
  const snap = snapshotRows(snapshotModels);
  const live = snapshotRows(liveModels);
  const snapById = new Map(snap.map((m) => [m.id, m]));
  const liveById = new Map(live.map((m) => [m.id, m]));
  const problems = [];
  for (const m of live) if (!snapById.has(m.id)) problems.push(`${m.id}: in the live registry, missing from the snapshot`);
  for (const m of snap) if (!liveById.has(m.id)) problems.push(`${m.id}: in the snapshot, not in the live registry`);
  for (const m of snap) {
    const l = liveById.get(m.id);
    if (!l) continue;
    for (const k of SNAPSHOT_FIELDS) {
      if (canonical(m[k]) !== canonical(l[k])) {
        problems.push(`${m.id}: ${k} is ${canonical(m[k])} in the snapshot, ${canonical(l[k])} in the live registry`);
      }
    }
  }
  const order = (rows, other) => rows.filter((m) => other.has(m.id)).map((m) => m.id).join(",");
  if (order(snap, liveById) !== order(live, snapById)) problems.push("row order differs from the live registry");
  return { ok: problems.length === 0, problems };
}

// Page claims the snapshot cannot back (follow-up to docs#824). Drift alone is a
// warning on a pull request because the gateway ships first, but a claim on an id
// the snapshot does not list as supported is one the offline fallback rejects as
// unknown. docs#823 added such claims on a PR, merged on the warning, and turned
// the push run on main red. `pages` is checkModelCoverage's `pages`.
// Returns [{ id, files }], sorted by id.
export function claimsMissingFromSnapshot(pages, snapshotModels, now = new Date()) {
  const { supportedIds } = buildRegistryIndex(snapshotModels, now);
  const byId = new Map();
  for (const p of pages) {
    for (const id of p.claimedIds) {
      if (supportedIds.has(id)) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(p.file);
    }
  }
  return [...byId.keys()].sort().map((id) => ({ id, files: byId.get(id) }));
}

// ── Self-test ────────────────────────────────────────────────────────────────
async function selfTest() {
  let pass = 0;
  let fail = 0;
  const assert = (name, cond) => {
    if (cond) {
      pass++;
      console.log(`  ✓ ${name}`);
    } else {
      fail++;
      console.error(`  ✗ ${name}`);
    }
  };

  const registry = {
    source: "fixture",
    models: [
      { id: "claude-opus-4-8", name: "Claude Opus 4.8", provider: "anthropic", supported: true },
      { id: "gpt-5", name: "GPT-5", provider: "openai", supported: true },
      { id: "gpt-5-codex", name: "GPT-5 Codex", provider: "openai", supported: true },
      { id: "o3", name: "o3", provider: "openai", supported: true },
      { id: "o3-mini", name: "o3-mini", provider: "openai", supported: true },
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "gemini", supported: true },
      // Passthrough (supported:false) — must never resolve as a supported claim.
      { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "gemini", supported: false },
    ],
  };

  const wrap = (body) => `${SENTINEL_START}\n${body}\n${SENTINEL_END}`;

  // A page that uses JSX cards + marketing names, incl. a JSX attribute whose
  // value must NOT be read as a model (the advisory false-positive scenario).
  const jsxPage = wrap(
    [
      '<CardGroup cols={3}>',
      '  <Card title="Anthropic" icon="brain">',
      '    Claude Opus 4.8',
      '  </Card>',
      '  <Card title="OpenAI" icon="microchip">',
      '    GPT-5',
      '    GPT-5 Codex',
      '  </Card>',
      '</CardGroup>',
    ].join("\n"),
  );
  // A second page expressing the SAME set via canonical ids in YAML.
  const yamlPage = wrap(
    ["```yaml", "supported_models:", "  - claude-opus-4-8", "  - gpt-5", "  - gpt-5-codex", "```"].join("\n"),
  );

  // 1) Happy path — two matching pages, 0 unknown, 0 disagreements.
  const clean = checkModelCoverage({ pages: [{ file: "jsx.mdx", text: jsxPage }, { file: "yaml.mdx", text: yamlPage }], registry });
  assert("clean pages → ok", clean.ok);
  assert("clean pages → 0 unknown claims", clean.pages.every((p) => p.unknownClaims.size === 0));
  assert("clean pages → 0 disagreements", clean.disagreements.length === 0);

  // 2) Marketing-name ↔ id equivalence: "Claude Opus 4.8" and `claude-opus-4-8`
  //    resolve to the same id, so the two pages agree.
  const jsxClaims = clean.pages.find((p) => p.file === "jsx.mdx").claimedIds;
  const yamlClaims = clean.pages.find((p) => p.file === "yaml.mdx").claimedIds;
  assert("marketing name resolves to canonical id", jsxClaims.has("claude-opus-4-8"));
  assert("id and name pages produce equal claim sets", [...jsxClaims].sort().join() === [...yamlClaims].sort().join());

  // 3) JSX-attribute false positive: title="Anthropic"/icon="brain" and cols={3}
  //    must produce ZERO unknown claims.
  const jsxOnly = checkModelCoverage({ pages: [{ file: "jsx.mdx", text: jsxPage }], registry });
  assert("JSX attributes yield 0 unknown claims", jsxOnly.pages[0].unknownClaims.size === 0);

  // 4) Case/whitespace-insensitive name match.
  const sloppy = checkModelCoverage({
    pages: [{ file: "sloppy.mdx", text: wrap("    claude  opus 4.8") }],
    registry,
  });
  assert("case/space-insensitive name match", sloppy.pages[0].claimedIds.has("claude-opus-4-8"));

  // 5) Unknown claim — a supported region asserting a registry-absent model.
  const unknownYaml = wrap(["```yaml", "supported_models:", "  - gpt-5", "  - gpt-5.2", "```"].join("\n"));
  const unknownTbl = wrap("| OpenAI | GPT-5, GPT-5.2 | Full | x-api-key |");
  const u1 = checkModelCoverage({ pages: [{ file: "u.mdx", text: unknownYaml }], registry });
  const u2 = checkModelCoverage({ pages: [{ file: "u2.mdx", text: unknownTbl }], registry });
  assert("unknown claim (YAML) → flagged", u1.pages[0].unknownClaims.has("gpt-5.2") && !u1.ok);
  assert("unknown claim (table) → flagged", u2.pages[0].unknownClaims.has("GPT-5.2") && !u2.ok);

  // 6) Passthrough not mis-flagged: a supported:false model named OUTSIDE the
  //    sentinel region is ignored entirely.
  const passthrough =
    wrap("    Claude Opus 4.8") + "\n\nElsewhere: gemini-3-pro is passthrough (Gemini 3 Pro).";
  const pt = checkModelCoverage({ pages: [{ file: "pt.mdx", text: passthrough }], registry });
  assert("passthrough mention outside region ignored", pt.pages[0].unknownClaims.size === 0 && pt.ok);
  assert("passthrough Gemini 3 Pro not claimed as supported", !pt.pages[0].claimedIds.has("gemini-3-pro"));

  // 7) Cross-page disagreement — same known-model set differs by one id.
  const pageA = wrap(["```yaml", "  - claude-opus-4-8", "  - gpt-5", "```"].join("\n"));
  const pageB = wrap(["```yaml", "  - claude-opus-4-8", "```"].join("\n"));
  const disagree = checkModelCoverage({ pages: [{ file: "a.mdx", text: pageA }, { file: "b.mdx", text: pageB }], registry });
  assert("differing pages → disagreement flagged", disagree.disagreements.some((d) => d.id === "gpt-5") && !disagree.ok);

  // 8) Missing sentinel region → hard FAIL (fail-closed).
  const noSentinel = checkModelCoverage({ pages: [{ file: "bare.mdx", text: "Just prose, no sentinels." }], registry });
  assert("missing sentinel region → hard fail", noSentinel.pages[0].sentinelMissing && !noSentinel.ok);

  // 9) Registry source fallback — an unreachable live URL falls back to the
  //    committed snapshot; source is reported; the run still completes.
  const root = mkdtempSync(join(tmpdir(), "model-cov-selftest-"));
  const snapshotPath = join(root, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify({ models: registry.models }));
  const failingFetch = async () => {
    throw new Error("network down");
  };
  const fell = await loadRegistry({
    env: { MODEL_REGISTRY_URL: "https://invalid.invalid/models.json" },
    fetchImpl: failingFetch,
    snapshotPath,
  });
  assert("unreachable live URL falls back to snapshot", fell.source === "snapshot" && fell.models.length === registry.models.length);

  // 10) Local path override wins (source: local).
  const local = await loadRegistry({ env: { MODEL_REGISTRY_PATH: snapshotPath }, snapshotPath: DEFAULT_SNAPSHOT() });
  assert("MODEL_REGISTRY_PATH override → source local", local.source === "local");

  // 11) Live provider-keyed shape parses (MNE-8796): the live tier used to throw
  //     on it and silently fall back to the snapshot.
  const keyed = await loadRegistry({
    env: { MODEL_REGISTRY_URL: "https://registry.test/models.json" },
    fetchImpl: async () => new Response(JSON.stringify({ openai: [{ id: "gpt-5", name: "GPT-5", supported: true }] })),
    snapshotPath,
  });
  assert(
    "live provider-keyed registry → source live, provider filled in",
    keyed.source === "live" && keyed.models.length === 1 && keyed.models[0].provider === "openai",
  );

  // 12) Lifecycle rows. A retired registry row must keep a table row with a
  //     "Retired <date>" status naming the successor, and must not be claimed
  //     as supported. The registry renders a retired row supported:false.
  const lcRegistry = {
    source: "fixture",
    models: [
      ...registry.models.filter((m) => m.id !== "gpt-5-codex"),
      {
        id: "gpt-5-codex", name: "GPT-5 Codex", provider: "openai", supported: false,
        lifecycle: { deprecated_on: "2026-04-22", retired_on: "2026-07-23", successor: "gpt-5.6-sol" },
      },
      { id: "gpt-4o", name: "GPT-4o", provider: "openai", supported: false, lifecycle: { deprecated_on: "2026-10-14" } },
    ],
  };
  const table = (codexRow, gpt4oRow) =>
    ["| Model | Status | Sunset date | Migration target |", "|---|---|---|---|", codexRow, gpt4oRow].join("\n");
  const goodTable = table(
    "| `gpt-5-codex` | Retired 2026-07-23, use `gpt-5.6-sol` | 2026-07-23 | `gpt-5.6-sol` |",
    "| `gpt-4o` | Deprecated 2026-10-14 | 2027-01-14 | `gpt-6-luna` |",
  );
  const lcPage = (body) => [{ file: "concepts/provider-support.mdx", text: wrap("    Claude Opus 4.8") + "\n\n" + body }];
  const lcOk = checkModelCoverage({ pages: lcPage(goodTable), registry: lcRegistry });
  assert("retired + deprecated rows with matching status → ok", lcOk.ok && lcOk.lifecycleProblems.length === 0);
  const lcMissing = checkModelCoverage({ pages: lcPage(table("", "| `gpt-4o` | Deprecated 2026-10-14 | x | y |")), registry: lcRegistry });
  assert("retired row absent → flagged", !lcMissing.ok && lcMissing.lifecycleProblems.some((p) => p.id === "gpt-5-codex"));
  const lcWrongStatus = checkModelCoverage({
    pages: lcPage(table("| `gpt-5-codex` | Supported | n/a | `gpt-5.6-sol` |", "| `gpt-4o` | Deprecated 2026-10-14 | x | y |")),
    registry: lcRegistry,
  });
  assert("retired row without Retired status → flagged", !lcWrongStatus.ok && lcWrongStatus.lifecycleProblems.length === 1);
  const lcNoSuccessor = checkModelCoverage({
    pages: lcPage(table("| `gpt-5-codex` | Retired 2026-07-23 | 2026-07-23 | none |", "| `gpt-4o` | Deprecated 2026-10-14 | x | y |")),
    registry: lcRegistry,
  });
  assert("retired row without its successor → flagged", !lcNoSuccessor.ok && lcNoSuccessor.lifecycleProblems.length === 1);
  const lcClaimed = checkModelCoverage({
    pages: [{ file: "concepts/provider-support.mdx", text: wrap("    GPT-5 Codex") + "\n\n" + goodTable }],
    registry: lcRegistry,
  });
  assert(
    "retired id (supported:false) claimed by name → flagged as a retired claim, not read as GPT-5",
    !lcClaimed.ok &&
      lcClaimed.retiredClaims.some((c) => c.id === "gpt-5-codex") &&
      !lcClaimed.pages[0].claimedIds.has("gpt-5"),
  );
  // The same claim against a registry that still says supported:true (a body
  // built before the retire day, or a stale snapshot) → the retired-claim rule.
  const staleRegistry = {
    source: "fixture",
    models: lcRegistry.models.map((m) => (m.id === "gpt-5-codex" ? { ...m, supported: true } : m)),
  };
  const lcStale = checkModelCoverage({
    pages: [{ file: "concepts/provider-support.mdx", text: wrap("    GPT-5 Codex") + "\n\n" + goodTable }],
    registry: staleRegistry,
  });
  assert("retired id claimed against a stale supported:true row → flagged", !lcStale.ok && lcStale.retiredClaims.some((c) => c.id === "gpt-5-codex"));

  // 13) A marker landed ahead of retired_on changes nothing until that day
  //     (00:00 UTC), the same rule as the gateway's isRetired.
  const futRegistry = {
    source: "fixture",
    models: [
      ...registry.models.filter((m) => m.id !== "gpt-5"),
      {
        id: "gpt-5", name: "GPT-5", provider: "openai", supported: true,
        lifecycle: { deprecated_on: "2026-10-14", retired_on: "2026-12-11", successor: "gpt-5.6-sol" },
      },
    ],
  };
  const futTable = (row) => ["| Model | Status | Sunset date | Migration target |", "|---|---|---|---|", row].join("\n");
  const futPage = (row) => [{ file: "concepts/provider-support.mdx", text: wrap("    GPT-5") + "\n\n" + futTable(row) }];
  const futRow = "| `gpt-5` | Deprecated 2026-10-14 | 2026-12-11 | `gpt-5.6-sol` |";
  const dayBefore = new Date("2026-12-10T23:59:59.999Z");
  const boundary = new Date("2026-12-11T00:00:00Z");
  const futOk = checkModelCoverage({ pages: futPage(futRow), registry: futRegistry, now: dayBefore });
  assert("future retired_on: still claimable, Deprecated row with the date → ok", futOk.ok);
  const futNoDate = checkModelCoverage({
    pages: futPage("| `gpt-5` | Deprecated 2026-10-14 | TBD | `gpt-5.6-sol` |"), registry: futRegistry, now: dayBefore,
  });
  assert("future retired_on: row without the shutdown date → flagged", !futNoDate.ok && futNoDate.lifecycleProblems.length === 1);
  const futNoDateNoStatus = checkModelCoverage({
    pages: futPage("| `gpt-5` | Supported | TBD | `gpt-5.6-sol` |"), registry: futRegistry, now: dayBefore,
  });
  assert(
    "future retired_on: row missing both the date and the Deprecated status → both flagged",
    !futNoDateNoStatus.ok && futNoDateNoStatus.lifecycleProblems.length === 2,
  );
  const futDue = checkModelCoverage({ pages: futPage(futRow), registry: futRegistry, now: boundary });
  assert(
    "00:00 UTC on retired_on: claim and Deprecated status both → flagged",
    !futDue.ok && futDue.retiredClaims.some((c) => c.id === "gpt-5") && futDue.lifecycleProblems.length === 1,
  );

  // 14) A provider key the script has not seen before is read, not dropped.
  const newKey = await loadRegistry({
    env: { MODEL_REGISTRY_URL: "https://registry.test/models.json" },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          openai: [{ id: "gpt-5", name: "GPT-5", supported: true }],
          mistral: [{ id: "mistral-large-3", name: "Mistral Large 3", supported: true }],
        }),
      ),
    snapshotPath,
  });
  assert(
    "live registry with a new provider key → its rows read, provider filled in",
    newKey.source === "live" && newKey.models.some((m) => m.id === "mistral-large-3" && m.provider === "mistral"),
  );

  // 15) A table row whose first cell lists several ids (`a`, `b`) carries the
  //     lifecycle row for each of them.
  const multiRegistry = {
    source: "fixture",
    models: [
      ...registry.models.filter((m) => m.id !== "gemini-3-pro"),
      { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "gemini", supported: false, lifecycle: { deprecated_on: "2026-10-14" } },
    ],
  };
  const multiRow = "| `gemini-3-pro`, `gemini-3-flash` | Deprecated 2026-10-14 | 2027-01-14 | `gemini-3.8-flash` |";
  const multi = checkModelCoverage({
    pages: [{ file: "concepts/provider-support.mdx", text: wrap("    Claude Opus 4.8") + "\n\n" + futTable(multiRow) }],
    registry: multiRegistry,
  });
  assert("lifecycle row in a multi-id first cell → matched", multi.ok && multi.lifecycleProblems.length === 0);

  // 16) A translated page's supported region is checked for retired and unknown
  //     claims and its sentinels, but not for agreement: translations lag.
  const enPage = { file: "concepts/provider-support.mdx", text: wrap("    Claude Opus 4.8, GPT-5") + "\n\n" + goodTable };
  const loc = (body) => [{ file: "es/quickstart/gateway.mdx", text: wrap(body) }];
  const locLag = checkModelCoverage({ pages: [enPage], localizedPages: loc("| OpenAI | GPT-5 |"), registry: lcRegistry });
  assert("translated region claiming a subset → ok, no disagreement", locLag.ok && locLag.disagreements.length === 0);
  const locRetired = checkModelCoverage({ pages: [enPage], localizedPages: loc("| OpenAI | GPT-5, GPT-5 Codex |"), registry: lcRegistry });
  assert(
    "translated region claiming a retired id → flagged",
    !locRetired.ok && locRetired.retiredClaims.some((c) => c.id === "gpt-5-codex" && c.file === "es/quickstart/gateway.mdx"),
  );
  const locUnknown = checkModelCoverage({ pages: [enPage], localizedPages: loc("| OpenAI | GPT-5, GPT-5.2 |"), registry: lcRegistry });
  assert("translated region claiming an unknown id → flagged", !locUnknown.ok);
  const locBare = checkModelCoverage({
    pages: [enPage],
    localizedPages: [{ file: "fr/quickstart/gateway.mdx", text: "| OpenAI | GPT-5 |" }],
    registry: lcRegistry,
  });
  assert("translated page without sentinels → hard fail", !locBare.ok);

  // 16b) A route list (SUBSET_PAGE_FILES, follow-up to docs#794) is a Markdown
  //      list of inline-code ids. It may name a subset without a disagreement,
  //      but a retired, unknown or unbounded list fails.
  const route = (body) => [{ file: "gateway/router-cross-dialect.mdx", text: wrap(body) }];
  const subOk = checkModelCoverage({ pages: [enPage], subsetPages: route("- `gpt-5`"), registry: lcRegistry });
  assert(
    "route list: inline-code id resolves, subset raises no disagreement → ok",
    subOk.ok && subOk.disagreements.length === 0 && subOk.pages.some((p) => p.subset && p.claimedIds.has("gpt-5")),
  );
  const subRetired = checkModelCoverage({ pages: [enPage], subsetPages: route("- `gpt-5`\n- `gpt-5-codex`"), registry: lcRegistry });
  assert(
    "route list claiming a retired id → flagged",
    !subRetired.ok && subRetired.retiredClaims.some((c) => c.id === "gpt-5-codex" && c.file === "gateway/router-cross-dialect.mdx"),
  );
  const subUnknown = checkModelCoverage({ pages: [enPage], subsetPages: route("- `gpt-5`\n- `gpt-5.2`"), registry: lcRegistry });
  assert("route list claiming an unknown id → flagged", !subUnknown.ok && subUnknown.pages.some((p) => p.unknownClaims.has("gpt-5.2")));
  const subBare = checkModelCoverage({
    pages: [enPage],
    subsetPages: [{ file: "gateway/router-cross-dialect.mdx", text: "- `gpt-5`" }],
    registry: lcRegistry,
  });
  assert("route list without sentinels → hard fail", !subBare.ok);

  // 17) Snapshot drift (follow-up to docs#702): the snapshot must hold the live
  //     registry's rows, in its order, with its id, name, provider, supported
  //     and lifecycle values. Columns the snapshot does not keep are ignored.
  const liveRows = [
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", supported: true, thinking: true, tier: "flagship", provider: "openai" },
    { id: "gpt-6-astra", name: "GPT-6 Astra", supported: true, thinking: true, provider: "openai" },
    {
      id: "o3-mini", name: "o3 Mini", supported: false, provider: "openai",
      lifecycle: { deprecated_on: "2026-04-22", retired_on: "2026-10-23", successor: "gpt-5.6-sol" },
    },
  ];
  const snapRows = snapshotRows(liveRows);
  assert("snapshotRows keeps only the snapshot columns", snapRows.every((r) => !("thinking" in r) && !("tier" in r)));
  assert("snapshot equal to the live rows → no drift", diffSnapshot(snapRows, liveRows).ok);
  const reKeyed = snapRows.map((r) => (r.lifecycle ? { ...r, lifecycle: { successor: "gpt-5.6-sol", retired_on: "2026-10-23", deprecated_on: "2026-04-22" } } : r));
  assert("lifecycle key order alone → no drift", diffSnapshot(reKeyed, liveRows).ok);
  const has = (d, s) => !d.ok && d.problems.some((p) => p.includes(s));
  assert("row missing from the snapshot → drift", has(diffSnapshot(snapRows.slice(1), liveRows), "gpt-6.2-astra: in the live registry"));
  assert(
    "row only in the snapshot → drift",
    has(diffSnapshot([...snapRows, { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "gemini", supported: false }], liveRows), "gemini-3-pro: in the snapshot"),
  );
  assert(
    "stale supported value → drift",
    has(diffSnapshot(snapRows.map((r) => (r.id === "o3-mini" ? { ...r, supported: true } : r)), liveRows), "o3-mini: supported"),
  );
  assert(
    "different name → drift",
    has(diffSnapshot(snapRows.map((r) => (r.id === "gpt-6-astra" ? { ...r, name: "GPT 6 Astra" } : r)), liveRows), "gpt-6-astra: name"),
  );
  assert("rows out of registry order → drift", has(diffSnapshot([snapRows[1], snapRows[0], snapRows[2]], liveRows), "row order"));
  const written = JSON.parse(serializeSnapshot(liveRows));
  assert("serializeSnapshot output parses back with no drift", diffSnapshot(written.models, liveRows).ok && typeof written._note === "string");

  // 18) Claims the snapshot cannot back (follow-up to docs#824). A claim on an
  //     id the snapshot lacks, or lists as unsupported, is reported per id with
  //     every page that claims it; a claim the snapshot backs is not.
  const claimPages = [
    { file: "a.mdx", claimedIds: new Set(["gpt-6-astra", "gpt-6.2-astra"]) },
    { file: "b.mdx", claimedIds: new Set(["gpt-6.2-astra", "gemini-3-pro"]) },
  ];
  const unsupportedRow = { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "gemini", supported: false };
  const unbacked = claimsMissingFromSnapshot(claimPages, [...snapRows.slice(1), unsupportedRow]);
  assert(
    "claim on an id missing from the snapshot → reported with every claiming page",
    unbacked.some((c) => c.id === "gpt-6.2-astra" && c.files.join(",") === "a.mdx,b.mdx"),
  );
  assert("claim on an id the snapshot lists as unsupported → reported", unbacked.some((c) => c.id === "gemini-3-pro"));
  assert("claim the snapshot backs → not reported", !unbacked.some((c) => c.id === "gpt-6-astra"));
  assert("snapshot backing every claim → nothing reported", claimsMissingFromSnapshot([claimPages[0]], snapRows).length === 0);

  console.log(`\nself-test: ${pass}/${pass + fail} assertions passed`);
  return fail === 0;
}

// ── CLI ──────────────────────────────────────────────────────────────────────
function printHelp() {
  console.log(
    [
      "Usage: check-model-coverage.mjs [options]",
      "",
      "Reconciles the supported-model claims in quickstart/gateway.mdx and",
      "concepts/provider-support.mdx against the gateway model registry, and",
      "checks their fr/ and es/ translations and the /router model list",
      "(gateway/router-cross-dialect.mdx) for retired or unknown claims.",
      "",
      "Options:",
      "  --root <dir>        Docs root (default: repo root, resolved from scripts/).",
      "  --registry <path>   Local registry JSON (overrides MODEL_REGISTRY_PATH env).",
      "  --self-test         Run built-in fixtures and exit.",
      "  --write-snapshot    Rewrite scripts/model-registry-snapshot.json from the live",
      "                      registry and exit.",
      "  --help, -h          Show this help.",
      "",
      "Registry resolution precedence: MODEL_REGISTRY_PATH (or --registry) →",
      "live fetch of MODEL_REGISTRY_URL (default " + DEFAULT_REGISTRY_URL + ") →",
      "committed scripts/model-registry-snapshot.json.",
      "",
      "When the live registry loads, the committed snapshot is compared with it.",
      "Drift fails the run, except under GITHUB_EVENT_NAME=pull_request, where it",
      "is a warning: the gateway change and the docs change land separately.",
      "On a pull request, drift still fails when a page claims an id the snapshot",
      "does not list as supported.",
      "",
      "Exits 0 clean; 1 on unknown claim / disagreement / missing sentinel region /",
      "snapshot drift / registry hard-failure / self-test failure; 2 on bad CLI usage.",
    ].join("\n"),
  );
}

async function main() {
  const args = argv.slice(2);
  const defaultRoot = resolve(scriptDir(), "..");
  let root = defaultRoot;
  let registryPath = null;
  let writeSnapshot = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const need = (flag) => {
      if (i + 1 >= args.length) {
        console.error(`${flag} requires a path argument`);
        exit(2);
      }
      return args[++i];
    };
    if (a === "--self-test") exit((await selfTest()) ? 0 : 1);
    else if (a === "--root" || a === "--docs") root = resolve(need(a));
    else if (a === "--registry") registryPath = resolve(need(a));
    else if (a === "--write-snapshot") writeSnapshot = true;
    else if (a === "--help" || a === "-h") {
      printHelp();
      exit(0);
    } else {
      console.error(`Unknown flag: ${a}`);
      exit(2);
    }
  }

  // A --registry flag maps onto the MODEL_REGISTRY_PATH tier.
  const loaderEnv = registryPath ? { ...env, MODEL_REGISTRY_PATH: registryPath } : env;

  let registry;
  try {
    registry = await loadRegistry({ env: loaderEnv });
  } catch (err) {
    console.error(`✗ check-model-coverage: registry load failed: ${err.message}`);
    exit(1);
  }

  if (writeSnapshot) {
    if (registry.source !== "live") {
      console.error(`✗ --write-snapshot needs the live registry; it loaded from ${registry.source}.`);
      exit(1);
    }
    writeFileSync(DEFAULT_SNAPSHOT(), serializeSnapshot(registry.models));
    console.log(`✓ wrote ${registry.models.length} row(s) from the live registry to ${DEFAULT_SNAPSHOT()}`);
    exit(0);
  }

  const pages = [];
  for (const rel of PAGE_FILES) {
    const p = resolve(root, rel);
    if (!existsSync(p)) {
      console.error(`✗ check-model-coverage: page not found at ${p}`);
      exit(1);
    }
    pages.push({ file: rel, text: readFileSync(p, "utf8") });
  }
  const subsetPages = [];
  for (const rel of SUBSET_PAGE_FILES) {
    const p = resolve(root, rel);
    if (!existsSync(p)) {
      console.error(`✗ check-model-coverage: page not found at ${p}`);
      exit(1);
    }
    subsetPages.push({ file: rel, text: readFileSync(p, "utf8") });
  }
  const localizedPages = [];
  for (const rel of PAGE_FILES) {
    for (const locale of LOCALES) {
      const file = `${locale}/${rel}`;
      const p = resolve(root, file);
      if (existsSync(p)) localizedPages.push({ file, text: readFileSync(p, "utf8") });
    }
  }

  let result;
  try {
    result = checkModelCoverage({ pages, localizedPages, subsetPages, registry });
  } catch (err) {
    console.error(`✗ check-model-coverage failed: ${err.message}`);
    exit(1);
  }

  console.log(`registry source: ${result.source}`);
  for (const p of result.pages) {
    if (p.sentinelMissing) {
      console.error(`✗ sentinel region missing in ${p.file} (expected ${SENTINEL_START} … ${SENTINEL_END}).`);
      continue;
    }
    console.log(
      `  ${p.file}: ${p.claimedIds.size} supported claim(s)` +
        (p.unknownClaims.size ? `, ${p.unknownClaims.size} unknown` : ""),
    );
    if (p.unknownClaims.size) {
      for (const c of [...p.unknownClaims].sort()) {
        console.error(`    ✗ unknown claim (absent from registry's supported set): ${c}`);
      }
    }
  }

  if (result.disagreements.length) {
    console.error(`\n✗ ${result.disagreements.length} cross-page disagreement(s):`);
    for (const d of result.disagreements) {
      console.error(`    - ${d.id}: claimed by [${d.claimedBy.join(", ")}], missing from [${d.missingFrom.join(", ")}]`);
    }
  }

  for (const c of result.retiredClaims) {
    console.error(`    ✗ ${c.file}: retired model ${c.id} is claimed as supported (list it as retired in the deprecation schedule instead).`);
  }
  for (const p of result.lifecycleProblems) {
    console.error(`    ✗ ${LIFECYCLE_PAGE}: lifecycle row for ${p.id}: ${p.problem}`);
  }

  // The committed snapshot is only read when the live fetch fails, so check it
  // whenever the live registry is what this run read.
  let snapshotDrift = false;
  if (registry.source === "live") {
    const snapshotFile = DEFAULT_SNAPSHOT();
    const snapshotExists = existsSync(snapshotFile);
    const snapshotModels = snapshotExists ? parseModels(readFileSync(snapshotFile, "utf8"), snapshotFile) : [];
    const drift = snapshotExists
      ? diffSnapshot(snapshotModels, registry.models)
      : { ok: false, problems: [`${snapshotFile} does not exist`] };
    if (drift.ok) {
      console.log("  scripts/model-registry-snapshot.json: matches the live registry");
    } else {
      const onPr = env.GITHUB_EVENT_NAME === "pull_request";
      const level = onPr ? "warning" : "error";
      console.error(`\n${onPr ? "⚠" : "✗"} scripts/model-registry-snapshot.json differs from the live registry:`);
      for (const p of drift.problems) {
        console.error(`::${level} file=scripts/model-registry-snapshot.json::${p}`);
      }
      // A page claim the snapshot cannot back fails even on a pull request.
      const unbacked = claimsMissingFromSnapshot(result.pages, snapshotModels);
      for (const c of unbacked) {
        console.error(
          `::error file=scripts/model-registry-snapshot.json::${c.id}: claimed as supported by [${c.files.join(", ")}], not supported in the snapshot`,
        );
      }
      console.error("  Regenerate it: node scripts/check-model-coverage.mjs --write-snapshot");
      snapshotDrift = !onPr || unbacked.length > 0;
    }
  } else {
    console.log(`  scripts/model-registry-snapshot.json: not compared (registry source: ${registry.source})`);
  }

  if (!result.ok) {
    console.error("\n✗ check-model-coverage: pages are not reconciled against the registry.");
    exit(1);
  }
  if (snapshotDrift) {
    console.error("\n✗ check-model-coverage: the committed registry snapshot has drifted from the live registry.");
    exit(1);
  }
  console.log(
    "\n✓ check-model-coverage: both pages reconciled against the registry's supported set" +
      (localizedPages.length ? `, ${localizedPages.length} translation(s) claim no retired or unknown model` : "") +
      `, ${subsetPages.length} route list(s) claim no retired or unknown model.`,
  );
  exit(0);
}

// Run the CLI only when executed directly, not when imported (keeps the exported
// core functions unit-exercisable — no exit/print on `import`).
if (argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
