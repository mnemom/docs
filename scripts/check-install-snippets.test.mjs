// Tests for scripts/check-install-snippets.mjs. Run: npm run test:install-snippets
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSnippet, loadSnippets, countTyped, ratchet, packagesOf, registryUrl } from "./check-install-snippets.mjs";

const fence = (c) => "```bash\n" + c + "\n```\n";

test("a snippet is one fenced block with one command", () => {
  assert.deepEqual(parseSnippet(fence("npm install -g @mnemom/mnemom")), { lang: "bash", command: "npm install -g @mnemom/mnemom" });
  assert.throws(() => parseSnippet("Some words\n" + fence("x")), /exactly one fenced code block/);
  assert.throws(() => parseSnippet(fence("a\nb")), /exactly one command/);
  assert.throws(() => parseSnippet("<Tabs></Tabs>\n"), /exactly one fenced code block/);
});

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "inst-"));
  for (const [p, c] of Object.entries(files)) {
    const f = join(root, p);
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, c);
  }
  return root;
}

test("hand-typed copies are counted and the ratchet only lets them shrink", () => {
  const root = tree({
    "snippets/install-cli.mdx": fence("npm install -g @mnemom/mnemom"),
    "a.mdx": "x\n" + fence("npm install -g @mnemom/mnemom") + "or `npm install -g @mnemom/mnemom`\n",
    "b.mdx": 'import I from "/snippets/install-cli.mdx";\n<I />\n',
    "fr/c.mdx": "    npm install -g @mnemom/mnemom\n",
  });
  try {
    const sn = loadSnippets(root);
    const counts = countTyped(sn, root);
    assert.deepEqual(counts, { "a.mdx": 2, "fr/c.mdx": 1 });
    assert.deepEqual(ratchet(counts, { "a.mdx": 2, "fr/c.mdx": 1 }), []);
    assert.equal(ratchet(counts, { "a.mdx": 1, "fr/c.mdx": 1 }).length, 1);
    assert.equal(ratchet({ ...counts, "new.mdx": 1 }, { "a.mdx": 2, "fr/c.mdx": 1 }).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("package names are read from npm and pip snippets", () => {
  const sn = {
    cli: { command: "npm install -g @mnemom/mnemom" },
    py: { command: "pip install agent-integrity-proto" },
    bare: { command: "npm install agent-alignment-protocol" },
  };
  assert.deepEqual(packagesOf(sn).map((p) => `${p.registry}:${p.name}`), ["npm:@mnemom/mnemom", "pypi:agent-integrity-proto", "npm:agent-alignment-protocol"]);
});

test("registry URLs escape every slash in an npm name", () => {
  assert.equal(registryUrl({ registry: "npm", name: "@mnemom/mnemom" }), "https://registry.npmjs.org/@mnemom%2Fmnemom");
  assert.equal(registryUrl({ registry: "npm", name: "@a/b/c" }), "https://registry.npmjs.org/@a%2Fb%2Fc");
  assert.equal(registryUrl({ registry: "npm", name: "plain" }), "https://registry.npmjs.org/plain");
  assert.equal(registryUrl({ registry: "pypi", name: "agent-integrity-proto" }), "https://pypi.org/pypi/agent-integrity-proto/json");
});
