/**
 * verify-mintlify-heading-ids.test.mjs: the exit-code contract of
 * scripts/verify-mintlify-heading-ids.mjs (see EXIT CODES in its header):
 *
 *   0  every page's ids are equal
 *   1  a page's ids differ (only this)
 *   2  cannot verify: `yaml` not installed, no usable mint install, a package missing from it,
 *      `git ls-files` failed, or Mintlify's parser failed and no page differs
 *
 * The real verifier needs the whole `mint` CLI, which CI does not install. These
 * tests run it against a fake `mint` directory instead: every module it loads
 * from mint is a small stub. The stub `remarkComponentIds` gives the ids our
 * own slugger gives, so a page compares equal unless it carries a marker:
 *
 *   PARSE-FAIL  the stub parser throws on the page
 *   DIFFER      the stub changes the page's first Mintlify id
 *
 * What is tested is the verifier's own logic (finding mint, loading modules,
 * listing pages, comparing, choosing the exit code), not Mintlify's slugger.
 * Needs `npm ci` (the verifier imports `yaml`).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const VERIFIER = join(scriptsDir, "verify-mintlify-heading-ids.mjs");
const SLUGGER = pathToFileURL(
  join(scriptsDir, "lib", "mintlify-heading-id.mjs"),
).href;

const work = mkdtempSync(join(tmpdir(), "verify-mintlify-ids-"));
test.after(() => rmSync(work, { recursive: true, force: true }));

let seq = 0;
const freshDir = (name) => {
  const dir = join(work, `${seq++}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

function writeModule(mintDir, name, file, source) {
  const pkg = join(mintDir, "node_modules", name);
  mkdirSync(dirname(join(pkg, file)), { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name, version: "0.0.0-stub", type: "module" }),
  );
  writeFileSync(join(pkg, file), source);
}

const plugin = "export default function plugin() {}\n";

/** A fake `mint` install. `omit` leaves one package out of it. */
function fakeMint({ version = "4.2.930", omit } = {}) {
  const mintDir = freshDir("mint");
  writeFileSync(
    join(mintDir, "package.json"),
    JSON.stringify({ name: "mint", version }),
  );
  const modules = [
    [
      "unified",
      "index.js",
      `export function unified() {
  const processor = {
    use() { return processor; },
    parse(src) {
      if (src.includes("PARSE-FAIL")) throw new Error("stub parse failure");
      return { type: "root", children: [], src };
    },
    async run(tree) { return tree; },
  };
  return processor;
}
`,
    ],
    ["remark-parse", "index.js", plugin],
    ["remark-mdx", "index.js", plugin],
    ["remark-gfm", "index.js", plugin],
    ["remark-frontmatter", "index.js", plugin],
    ["remark-smartypants", "dist/plugin.js", plugin],
    [
      "@mintlify/common",
      "dist/slugify.js",
      "export const safeCleanHeadingId = (id) => id;\n",
    ],
    [
      "@mintlify/common",
      "dist/mdx/plugins/remark/remarkComponentIds.js",
      `import { pageHeadingIds } from ${JSON.stringify(SLUGGER)};
export const remarkComponentIds = () => (tree) => {
  const ids = pageHeadingIds(tree.src);
  if (tree.src.includes("DIFFER") && ids.length) ids[0] = ids[0] + "-mintlify";
  for (const id of ids) {
    tree.children.push({
      type: "mdxJsxFlowElement",
      name: "Heading",
      attributes: [{ name: "id", value: id }],
    });
  }
};
`,
    ],
    [
      "unist-util-visit",
      "index.js",
      `export function visit(tree, type, fn) {
  for (const node of tree.children) if (node.type === type) fn(node);
}
`,
    ],
    ["@sindresorhus/slugify", "index.js", "export default (s) => s;\n"],
  ];
  for (const [name, file, source] of modules) {
    if (name !== omit) writeModule(mintDir, name, file, source);
  }
  return mintDir;
}

/** A git repo of .mdx pages, each tracked. `pages` maps a file name to its body. */
function docsRoot(pages) {
  const root = freshDir("docs");
  for (const [file, body] of Object.entries(pages))
    writeFileSync(join(root, file), body);
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  return root;
}

const page = (marker = "") =>
  `---\ntitle: Page\n---\n\n## 0.4.1 (2026-12-03)\n\n${marker}\n\n## Next\n`;

function verify(args) {
  const run = spawnSync(process.execPath, [VERIFIER, ...args], {
    encoding: "utf8",
  });
  return { code: run.status, out: run.stdout + run.stderr };
}

test("exit 0 when every page's ids are equal", () => {
  const r = verify([
    "--mint",
    fakeMint(),
    "--root",
    docsRoot({ "a.mdx": page(), "b.mdx": page() }),
  ]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 page\(s\) differ; 0 parse error\(s\)/);
});

test("exit 1 when a page's ids differ", () => {
  const r = verify([
    "--mint",
    fakeMint(),
    "--root",
    docsRoot({ "a.mdx": page(), "b.mdx": page("DIFFER") }),
  ]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /b\.mdx heading #1/);
});

test("exit 2 when Mintlify's parser fails on a page and no page differs", () => {
  const r = verify([
    "--mint",
    fakeMint(),
    "--root",
    docsRoot({ "a.mdx": page(), "b.mdx": page("PARSE-FAIL") }),
  ]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /cannot verify: Mintlify's parser failed on 1 page/);
});

test("exit 1 wins over a parse failure when another page differs", () => {
  const r = verify([
    "--mint",
    fakeMint(),
    "--root",
    docsRoot({ "a.mdx": page("DIFFER"), "b.mdx": page("PARSE-FAIL") }),
  ]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /1 page\(s\) differ; 1 parse error\(s\)/);
});

test("exit 2, not Node's crash exit 1, when the repo's yaml dependency is missing", () => {
  // A copy of the verifier and its slugger with no node_modules beside it.
  const bare = freshDir("bare");
  mkdirSync(join(bare, "scripts", "lib"), { recursive: true });
  copyFileSync(
    VERIFIER,
    join(bare, "scripts", "verify-mintlify-heading-ids.mjs"),
  );
  copyFileSync(
    join(scriptsDir, "lib", "mintlify-heading-id.mjs"),
    join(bare, "scripts", "lib", "mintlify-heading-id.mjs"),
  );
  const run = spawnSync(
    process.execPath,
    [
      join(bare, "scripts", "verify-mintlify-heading-ids.mjs"),
      "--mint",
      fakeMint(),
      "--root",
      docsRoot({ "a.mdx": page() }),
    ],
    { encoding: "utf8", cwd: bare },
  );
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /cannot verify: cannot load `yaml`/);
});

test("exit 2 when a package is missing from the mint install", () => {
  const r = verify([
    "--mint",
    fakeMint({ omit: "remark-gfm" }),
    "--root",
    docsRoot({ "a.mdx": page() }),
  ]);
  assert.equal(r.code, 2, r.out);
  assert.match(
    r.out,
    /cannot verify: cannot load Mintlify's modules.*cannot find remark-gfm/,
  );
});

test("exit 2 when the docs root is not a git checkout", () => {
  const notGit = freshDir("not-git");
  writeFileSync(join(notGit, "a.mdx"), page());
  // Outside any repo: GIT_CEILING_DIRECTORIES stops git walking up into a
  // checkout that holds the temp dir.
  const run = spawnSync(
    process.execPath,
    [VERIFIER, "--mint", fakeMint(), "--root", notGit],
    {
      encoding: "utf8",
      env: { ...process.env, GIT_CEILING_DIRECTORIES: resolve(work) },
    },
  );
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /cannot verify: `git ls-files` failed/);
});

test("exit 2 for another mint version unless --any-version", () => {
  const mint = fakeMint({ version: "4.2.1" });
  const root = docsRoot({ "a.mdx": page() });
  const refused = verify(["--mint", mint, "--root", root]);
  assert.equal(refused.code, 2, refused.out);
  assert.match(refused.out, /no mint@4\.2\.930 install found/);
  const allowed = verify(["--mint", mint, "--any-version", "--root", root]);
  assert.equal(allowed.code, 0, allowed.out);
});
