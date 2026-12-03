/**
 * mintlify-heading-id.test.mjs: unit suite for the Mintlify heading-id slugger
 * (`scripts/lib/mintlify-heading-id.mjs`) that check-anchors.mjs uses.
 *
 * Every expected id below is one docs.mnemom.ai serves (or Mintlify's own
 * pipeline gives) for the same heading text.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { headingId, pageHeadingIds } from "./mintlify-heading-id.mjs";

const cases = [
  // Dots become hyphens (GitHub-slugger strips them: 4.10 -> 410).
  ["4.10 Migrating from the legacy format", "4-10-migrating-from-the-legacy-format"],
  ["0.4.1 (2026-12-03)", "0-4-1-2026-12-03"],
  ["AAP v0.6.0", "aap-v0-6-0"],
  // Plain ASCII headings are unchanged from the old checker.
  ["Registration", "registration"],
  ["Stability guarantee", "stability-guarantee"],
  // Brackets, parens, colons, commas, ?, ! and quotes are dropped.
  ["mnemom org use [slug-or-id]", "mnemom-org-use-slug-or-id"],
  ["Step 1: Install the SDK", "step-1-install-the-sdk"],
  ["Why? Because!", "why-because"],
  // `+`, `/`, `%` and `&` survive in the rendered id.
  ["Key rotation + JWKS", "key-rotation-+-jwks"],
  ["Integrity (40%)", "integrity-40%"],
  ["Read/write scopes", "read/write-scopes"],
  ["Policies & cards", "policies-&-cards"],
  // Smartypants: an apostrophe is curled, `--` becomes an em dash.
  ["Don't do this", "don’t-do-this"],
  ["AAP 0.6.0 -- Fault line", "aap-0-6-0-—-fault-line"],
  // Inline code is literal (no smartypants); underscores survive.
  ["`allow_unmapped_tools`", "allow_unmapped_tools"],
  ["The `--dry-run` flag", "the-dry-run-flag"],
  // Links keep their text; JSX tags render to their content.
  ["See [the spec](/protocols/aap/specification)", "see-the-spec"],
  ["Nested <<b>b>tag section", "nested-tag-section"],
  // Emoji are removed.
  ["Ship it 🚀", "ship-it-"],
];

for (const [heading, id] of cases) {
  test(`heading "${heading}" -> #${id}`, () => {
    assert.equal(headingId(heading), id);
  });
}

test("a repeated heading gets -2, -3 (Mintlify's counter, not GitHub's -1)", () => {
  const ids = pageHeadingIds(["## Example", "## Example", "## Example"].join("\n"));
  assert.deepEqual(ids, ["example", "example-2", "example-3"]);
});

test("only levels 1-4 get ids; frontmatter and code fences are skipped", () => {
  const page = [
    "---",
    "title: T",
    "# not a heading",
    "---",
    "# One",
    "##### Five",
    "```bash",
    "# comment",
    "```",
    "#### Four",
  ].join("\n");
  assert.deepEqual(pageHeadingIds(page), ["one", "four"]);
});

test("a heading indented inside a JSX block is still a heading", () => {
  assert.deepEqual(pageHeadingIds("<Tab>\n    ### Inside a tab\n</Tab>"), ["inside-a-tab"]);
});

test("pages in custom or frame mode render no heading ids", () => {
  assert.deepEqual(pageHeadingIds("---\nmode: custom\n---\n## Hidden"), []);
  assert.deepEqual(pageHeadingIds("---\nmode: \"frame\"\n---\n## Hidden"), []);
});

test("a heading that opens with a quote after a question curls it closed", () => {
  // remark-smartypants reads the text before the heading; `?` ends a sentence.
  const page = '### "Why does this field have this value?"\n\nText.\n\n### "Why isn\'t it showing up?"';
  assert.deepEqual(pageHeadingIds(page), [
    "“why-does-this-field-have-this-value”",
    "”why-isn’t-it-showing-up”",
  ]);
});
