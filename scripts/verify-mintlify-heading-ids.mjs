#!/usr/bin/env node
/**
 * verify-mintlify-heading-ids.mjs: checks that scripts/lib/mintlify-heading-id.mjs
 * (the slugger check-anchors.mjs uses) gives the same heading ids as Mintlify's
 * own pipeline, page by page, for every .mdx file in this repo.
 *
 * WHAT IT COMPARES
 *   For each tracked .mdx file (`git ls-files '*.mdx'`, translations and
 *   api-reference included):
 *     Mintlify: the page parsed with the remark plugins Mintlify uses for ids
 *       (remark-parse, remark-mdx, remark-gfm, remark-frontmatter,
 *       remark-smartypants), then Mintlify's own `remarkComponentIds` plugin
 *       from @mintlify/common, given the page's frontmatter. That plugin
 *       decides which headings get an id (its HEADING_LEVELS, 1-4, and no ids
 *       on its AVOIDED_PAGE_MODES, `mode: custom` / `frame`) and what the id is
 *       (`getTableOfContentsTitle` -> `slugify` with one counter per page).
 *       Each id is then passed through `safeCleanHeadingId`, the id the
 *       browser shows.
 *     Ours: `pageHeadingIds(content)` from scripts/lib/mintlify-heading-id.mjs.
 *   The two lists must be equal, in order. It prints the page and heading
 *   counts, the number matching, and the first difference on each page that
 *   differs.
 *
 * HOW TO RUN
 *   It loads Mintlify's own modules from an installed `mint` CLI, pinned to the
 *   version CI uses (.github/workflows/mintlify-ci.yml: mint@4.2.930). Install
 *   it once, either way:
 *
 *     npx -y mint@4.2.930 --version     # fills the npx cache (~/.npm/_npx/*)
 *     npm i -g mint@4.2.930             # or a global install
 *
 *   then, from the repo root (after `npm ci`, for the `yaml` dependency):
 *
 *     npm run verify:mintlify-heading-ids
 *     node scripts/verify-mintlify-heading-ids.mjs     # the same
 *
 *   The script finds `mint` in the npx cache or the global node_modules. Point
 *   it elsewhere with `--mint <dir>` (the `mint` package directory, the one
 *   holding its package.json). Another mint version is refused unless you pass
 *   `--any-version`: its slugger may differ, so its figures are not this
 *   script's. Other options: `--root <dir>` (docs root, default the repo),
 *   `--max-diffs <n>` (differences printed, default 20).
 *
 *   Last run 2026-12-04 on main @ 164052d8 (mint 4.2.930: @mintlify/common
 *   1.0.1168, @sindresorhus/slugify 2.2.0, remark-smartypants 3.0.2): 845
 *   pages, 2,751 heading ids, all equal.
 *
 * EXIT CODES
 *   0  every page's ids are equal.
 *   1  a page's ids differ (only this).
 *   2  cannot verify: bad usage, `yaml` not installed (`npm ci`), no usable
 *      `mint` install, a package missing from it, `git ls-files` failed, or
 *      Mintlify's parser failed on a page and no page differs.
 *   Tested by scripts/verify-mintlify-heading-ids.test.mjs (`npm run
 *   test:verify-mintlify-heading-ids`) against a stub mint install.
 *
 * NOT IN CI, on purpose: it is deterministic for a pinned mint version, but not
 * trivial. It needs the whole `mint` CLI installed (a large download), which no
 * validator job does. CI runs the cheap checks instead: check-anchors.mjs
 * --self-test and scripts/lib/mintlify-heading-id.test.mjs (`npm run
 * test:anchors`), whose expected ids were taken from this script's pipeline.
 * Re-run this by hand when mint is upgraded in mintlify-ci.yml or the slugger
 * changes.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { exit } from "node:process";
import { pageHeadingIds } from "./lib/mintlify-heading-id.mjs";

const PINNED_MINT = "4.2.930";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function usage(msg) {
  if (msg) console.error(`verify-mintlify-heading-ids: ${msg}`);
  console.error(
    "Usage: node scripts/verify-mintlify-heading-ids.mjs [--mint <dir>] [--any-version] [--root <dir>] [--max-diffs <n>]",
  );
  exit(2);
}

// Exit 2: the comparison could not be made, so neither "equal" nor "differ".
function cannotVerify(msg) {
  console.error(`verify-mintlify-heading-ids: cannot verify: ${msg}`);
  exit(2);
}

// `yaml` is this repo's dependency (`npm ci`). Imported here, not statically,
// so a missing install is exit 2 (cannot verify), not Node's crash exit 1,
// which would read as "ids differ".
let parseYaml;
try {
  ({ parse: parseYaml } = await import("yaml"));
} catch (err) {
  cannotVerify(
    `cannot load \`yaml\` (run \`npm ci\`): ${err.message.split("\n")[0]}`,
  );
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      mint: { type: "string" },
      "any-version": { type: "boolean", default: false },
      root: { type: "string" },
      "max-diffs": { type: "string", default: "20" },
      help: { type: "boolean", short: "h", default: false },
    },
  }));
} catch (err) {
  usage(err.message);
}
if (values.help) usage();
const maxDiffs = Number(values["max-diffs"]);
if (!Number.isInteger(maxDiffs) || maxDiffs < 0)
  usage("--max-diffs must be a whole number");
const root = resolve(values.root ?? repoRoot);

// ── Find the mint CLI ───────────────────────────────────────────────────────

const mintVersion = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
};

function mintCandidates() {
  if (values.mint) return [resolve(values.mint)];
  const found = [];
  const npxCache = join(homedir(), ".npm", "_npx");
  if (existsSync(npxCache)) {
    for (const hash of readdirSync(npxCache))
      found.push(join(npxCache, hash, "node_modules", "mint"));
  }
  try {
    const globalRoot = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
    }).trim();
    found.push(join(globalRoot, "mint"));
  } catch {
    // no npm on PATH: only the npx cache and --mint are searched
  }
  return found.filter((dir) => mintVersion(dir) !== null);
}

const candidates = mintCandidates();
const mintDir =
  candidates.find((dir) => mintVersion(dir) === PINNED_MINT) ??
  (values["any-version"] ? candidates[0] : undefined);
if (!mintDir) {
  const seen =
    candidates.map((d) => `${d} (${mintVersion(d)})`).join(", ") || "none";
  usage(
    `no mint@${PINNED_MINT} install found (seen: ${seen}). ` +
      `Run \`npx -y mint@${PINNED_MINT} --version\`, or pass --mint <dir> [--any-version].`,
  );
}

// A package as Node would find it from mint: mint's own node_modules, then each
// ancestor node_modules (npx and npm hoist dependencies differently).
function packageDir(name) {
  let dir = mintDir;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const sibling = join(dirname(dir), name);
    if (
      dirname(dir).endsWith("node_modules") &&
      existsSync(join(sibling, "package.json"))
    ) {
      return sibling;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`cannot find ${name} from ${mintDir}`);
    dir = parent;
  }
}
const load = (name, file) =>
  import(pathToFileURL(join(packageDir(name), file)).href);

let unified,
  remarkParse,
  remarkMdx,
  remarkGfm,
  remarkFrontmatter,
  remarkSmartypants;
let safeCleanHeadingId, remarkComponentIds, visit, versions;
try {
  ({ unified } = await load("unified", "index.js"));
  remarkParse = (await load("remark-parse", "index.js")).default;
  remarkMdx = (await load("remark-mdx", "index.js")).default;
  remarkGfm = (await load("remark-gfm", "index.js")).default;
  remarkFrontmatter = (await load("remark-frontmatter", "index.js")).default;
  remarkSmartypants = (await load("remark-smartypants", "dist/plugin.js"))
    .default;
  ({ safeCleanHeadingId } = await load("@mintlify/common", "dist/slugify.js"));
  ({ remarkComponentIds } = await load(
    "@mintlify/common",
    "dist/mdx/plugins/remark/remarkComponentIds.js",
  ));
  ({ visit } = await load("unist-util-visit", "index.js"));
  versions = ["@mintlify/common", "@sindresorhus/slugify", "remark-smartypants"]
    .map((name) => `${name} ${mintVersion(packageDir(name))}`)
    .join(", ");
} catch (err) {
  cannotVerify(
    `cannot load Mintlify's modules from ${mintDir}: ${err.message}`,
  );
}
console.log(`mint ${mintVersion(mintDir)} at ${mintDir}`);
console.log(`  ${versions}`);

// ── Compare ─────────────────────────────────────────────────────────────────

// Mintlify's remarkComponentIds turns each heading it ids into a `Heading`
// element carrying an `id` attribute, in document order.
function mintlifyIds(tree) {
  const fm = tree.children.find((n) => n.type === "yaml");
  let pageMetadata = {};
  if (fm) {
    try {
      pageMetadata = parseYaml(fm.value) ?? {};
    } catch {
      pageMetadata = {};
    }
  }
  remarkComponentIds(pageMetadata)(tree);
  const ids = [];
  visit(tree, "mdxJsxFlowElement", (node) => {
    if (node.name !== "Heading") return;
    const id = node.attributes.find((attr) => attr.name === "id")?.value;
    if (typeof id === "string") ids.push(safeCleanHeadingId(id));
  });
  return ids;
}

let files;
try {
  files = execFileSync("git", ["ls-files", "*.mdx"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
} catch (err) {
  cannotVerify(
    `\`git ls-files\` failed in ${root}: ${err.message.split("\n")[0]}`,
  );
}
const processor = unified()
  .use(remarkParse)
  .use(remarkMdx)
  .use(remarkGfm)
  .use(remarkFrontmatter)
  .use(remarkSmartypants);

let headings = 0;
let matching = 0;
let pagesDiffering = 0;
let parseErrors = 0;
let printed = 0;
for (const file of files) {
  const src = readFileSync(join(root, file), "utf8");
  let want;
  try {
    want = mintlifyIds(await processor.run(processor.parse(src)));
  } catch (err) {
    parseErrors++;
    console.error(
      `  ✗ ${file}: Mintlify's parser failed: ${String(err.message).split("\n")[0]}`,
    );
    continue;
  }
  const got = pageHeadingIds(src);
  headings += want.length;
  let differs = got.length !== want.length;
  for (let i = 0; i < want.length; i++) {
    if (want[i] === got[i]) matching++;
    else differs = true;
  }
  if (!differs) continue;
  pagesDiffering++;
  if (printed++ < maxDiffs) {
    const i = want.findIndex((id, k) => id !== got[k]);
    const k = i < 0 ? want.length : i;
    console.error(
      `  ✗ ${file} heading #${k + 1}: Mintlify "${want[k]}", ours "${got[k]}"`,
    );
  }
}

console.log(
  `\n${files.length} page(s), ${headings} Mintlify heading id(s); ${matching} equal in place; ` +
    `${pagesDiffering} page(s) differ; ${parseErrors} parse error(s).`,
);
if (pagesDiffering) {
  console.error(
    "✗ verify-mintlify-heading-ids: the slugger does not match Mintlify.",
  );
  exit(1);
}
if (parseErrors) {
  cannotVerify(
    `Mintlify's parser failed on ${parseErrors} page(s), so their ids were not compared.`,
  );
}
console.log(
  "✓ verify-mintlify-heading-ids: every page's heading ids match Mintlify's.",
);
