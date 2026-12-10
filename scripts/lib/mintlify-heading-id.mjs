/**
 * mintlify-heading-id.mjs: the `id` Mintlify gives a Markdown heading, computed
 * from the raw MDX source with no dependencies.
 *
 * check-anchors.mjs uses it to decide whether a deep link's `#fragment` exists
 * on the rendered page. The ids must be the ones docs.mnemom.ai serves, not a
 * GitHub-style approximation: GitHub strips dots (`4.10` -> `410`) where
 * Mintlify turns them into hyphens (`4-10`), so a link that matched the old
 * GitHub-style checker could miss its heading on the live site.
 *
 * Mintlify's pipeline, as shipped in the `mint` CLI (@mintlify/common 1.0.x,
 * @sindresorhus/slugify 2.2.0, remark-smartypants 3.0.2), is:
 *
 *   1. Title: the heading's text and inline-code values, concatenated, after
 *      remark-smartypants has curled quotes (`'` -> `’`) and turned `--` into
 *      `—` and `...` into `…` in the TEXT (never inside inline code). Link text
 *      counts; images, MDX expressions and markup do not.
 *      (`getTableOfContentsTitle`, remark-utils.js)
 *   2. `encodeURIComponent(title.toLowerCase().trim().replace(/\s+/g, "-"))`
 *      (`getUnicodeId`).
 *   3. When that contains a `%XX` escape, slugify it keeping `%` and `_` and
 *      without lowercasing (so the escapes survive); otherwise slugify it
 *      keeping `_`. Slugify replaces every other run of characters outside
 *      `[a-z0-9]` with `-`, drops a lone `-t` / `-s` after a word
 *      (`don-t` -> `dont`), collapses `--` and trims `-` at the ends
 *      (`slugify`, @mintlify/common slugify.js + @sindresorhus/slugify).
 *   4. A repeated slug on one page gets `-2`, `-3`, ... (`slugifyWithCounter`).
 *      Only heading levels 1 to 4 get an id, and pages in `custom` or `frame`
 *      mode get none (`remarkComponentIds`).
 *   5. The browser shows the id percent-decoded, with `?,;:!'"()[]{}` and emoji
 *      removed (`cleanHeadingId`). So `Key rotation + JWKS` -> `key-rotation-+-jwks`,
 *      `AAP 0.6.0 — Fault line` -> `aap-0-6-0-—-fault-line`, `Integrity (40%)`
 *      -> `integrity-40%`.
 *
 * Known approximation: remark-smartypants decides whether a straight quote that
 * STARTS a heading opens or closes from the text before the heading. That text
 * is approximated by the nearest preceding non-blank source line (outside code
 * fences and bare JSX tag lines). Quotes anywhere else in a heading are decided
 * from the heading itself, as Mintlify does.
 */

const HEADING_LEVELS_WITH_IDS = 4;
const MODES_WITHOUT_IDS = new Set(["custom", "frame"]);

// ── Step 1: heading title (text + inline code) ──────────────────────────────

// One piece of a heading: `text` gets smartypants, `code` is literal.
// Splits off inline code spans (CommonMark: a run of N backticks closes at the
// next run of exactly N), unwraps links and drops images, JSX/HTML tags,
// MDX `{expressions}`, backslash escapes and emphasis markers.
export function headingPieces(raw) {
  const pieces = [];
  const pushText = (s) => {
    if (!s) return;
    const last = pieces[pieces.length - 1];
    if (last && last.kind === "text") last.value += s;
    else pieces.push({ kind: "text", value: s });
  };
  let i = 0;
  let text = "";
  const flush = () => {
    pushText(cleanInline(text));
    text = "";
  };
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length && /[!-/:-@[-`{-~]/.test(raw[i + 1])) {
      // Escaped punctuation is literal text; keep it out of cleanInline.
      flush();
      pushText(raw[i + 1]);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let n = 0;
      while (raw[i + n] === "`") n++;
      const fence = "`".repeat(n);
      let j = i + n;
      let close = -1;
      while (j < raw.length) {
        const k = raw.indexOf(fence, j);
        if (k < 0) break;
        if (raw[k + n] !== "`" && raw[k - 1] !== "`") {
          close = k;
          break;
        }
        j = k + 1;
        while (raw[j] === "`") j++;
      }
      if (close < 0) {
        text += fence;
        i += n;
        continue;
      }
      flush();
      let code = raw.slice(i + n, close);
      if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) {
        code = code.slice(1, -1);
      }
      pieces.push({ kind: "code", value: code });
      i = close + n;
      continue;
    }
    text += ch;
    i++;
  }
  flush();
  return pieces;
}

// Markdown/MDX syntax in heading text that renders to nothing (or to its inner
// text): images, links, JSX/HTML tags, `{expressions}`, emphasis markers.
function cleanInline(s) {
  let t = s;
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ""); // images: no text in the title
  let prev;
  do {
    prev = t;
    t = t.replace(/\[([^\][]*)\]\([^)]*\)/g, "$1"); // links: their text
  } while (t !== prev);
  t = t.replace(/<(https?:\/\/[^>\s]+)>/g, "$1"); // autolinks: the URL
  do {
    prev = t;
    t = t.replace(/<\/?[A-Za-z][^<>]*>/g, ""); // JSX/HTML tags (content kept)
  } while (t !== prev);
  t = t.replace(/\{[^{}]*\}/g, ""); // MDX expressions
  t = t.replace(/\*+/g, ""); // `*` / `**` emphasis
  // `_x_` / `__x__` emphasis only at word boundaries: snake_case stays.
  t = t.replace(/(^|[^\p{L}\p{N}_])(_{1,2})(?=\S)(.*?\S)\2(?![\p{L}\p{N}_])/gu, "$1$3");
  return t;
}

// ── Step 1b: remark-smartypants on the text pieces ──────────────────────────

const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c) => c !== undefined && /\s/.test(c);

// The retext token type at `pos` of `s` (word / whitespace / punctuation),
// with the token's extent, as parse-latin splits text.
function tokenAt(s, pos) {
  const c = s[pos];
  if (c === undefined) return null;
  let end = pos + 1;
  if (isWordChar(c)) {
    while (isWordChar(s[end])) end++;
    return { type: "word", value: s.slice(pos, end), end };
  }
  if (isSpace(c)) {
    while (isSpace(s[end])) end++;
    return { type: "space", value: s.slice(pos, end), end };
  }
  // parse-latin groups a run of the same punctuation character (`--`, `...`).
  while (s[end] === c && c !== '"' && c !== "'") end++;
  return { type: "punct", value: s.slice(pos, end), end };
}

// Quotes, as retext-smartypants' `quotesDefault` decides them over the
// document's concatenated text (inline code counts as letters).
function curlQuotes(s, start) {
  const out = s.split("");
  for (let i = start; i < s.length; i++) {
    const q = s[i];
    if (q !== '"' && q !== "'") continue;
    const dbl = q === '"';
    const open = dbl ? "“" : "‘";
    const close = dbl ? "”" : "’";
    const prevC = s[i - 1];
    const prevType =
      prevC === undefined ? null : isWordChar(prevC) ? "word" : isSpace(prevC) ? "space" : "punct";
    // parse-latin ends a sentence after terminal punctuation and keeps a quote
    // right after it in that sentence, as its last node: a closing quote.
    const afterTerminal = prevC !== undefined && /[.?!…]/.test(prevC);
    const next = afterTerminal ? null : tokenAt(s, i + 1);
    const nextNext = next ? tokenAt(s, next.end) : null;
    if (next && next.type === "punct" && (!nextNext || nextNext.type !== "word")) out[i] = close;
    else if (
      next &&
      next.type === "punct" &&
      (next.value === '"' || next.value === "'") &&
      nextNext &&
      nextNext.type === "word"
    )
      out[i] = open;
    else if (next && /^\d\ds$/.test(next.value)) out[i] = close;
    else if (prevType && prevType !== "word" && next && next.type === "word") out[i] = open;
    else if (prevType === "word") out[i] = close;
    else if (!next || next.type === "space" || (!dbl && next.value === "s")) out[i] = close;
    else out[i] = open;
  }
  return out.join("");
}

// Dashes, ellipses and double backtick/quote pairs (retext-smartypants
// defaults, second pass): exactly `--` -> em dash, `...` -> ellipsis.
function curlDashes(s) {
  return s
    .replace(/(?<!-)--(?!-)/g, "—")
    .replace(/\.{3,}/g, "…")
    .replace(/``/g, "“")
    .replace(/''/g, "”");
}

/**
 * The heading's title as Mintlify computes it: smartypants applied to the text,
 * inline code untouched. `before` is the document text before the heading
 * (only its last character matters).
 */
export function headingTitle(raw, before = "") {
  const pieces = headingPieces(raw);
  // Concatenate like remark-smartypants: code counts as letters ("A").
  const ctx = before.slice(-1);
  const joined = pieces.map((p) => (p.kind === "code" ? "A".repeat(p.value.length) : p.value)).join("");
  const curled = curlQuotes(ctx + joined, ctx.length).slice(ctx.length);
  let pos = 0;
  let title = "";
  for (const p of pieces) {
    const len = p.value.length;
    title += p.kind === "code" ? p.value : curlDashes(curled.slice(pos, pos + len));
    pos += len;
  }
  return title;
}

// ── Steps 2-5: slug, counter, rendered id ───────────────────────────────────

function sindresorhusSlugify(s, { lowercase, preserve }) {
  let t = lowercase ? s.toLowerCase() : s;
  const keep = preserve.map((c) => "\\" + c).join("");
  const pattern = new RegExp(`[^a-z\\d${lowercase ? "" : "A-Z"}${keep}]+`, "g");
  t = t.replace(pattern, "-");
  t = t.replace(/\\/g, "");
  t = t.replace(/([a-zA-Z\d]+)-([ts])(-|$)/g, "$1$2$3");
  return t.replace(/-{2,}/g, "-").replace(/^-|-$/g, "");
}

/** Mintlify's slug for a title (before the per-page counter). */
export function mintlifySlug(title) {
  const encoded = encodeURIComponent(title.toLowerCase().trim().replace(/\s+/g, "-"));
  return /%[0-9A-F]{2}/.test(encoded)
    ? sindresorhusSlugify(encoded, { lowercase: false, preserve: ["%", "_"] })
    : sindresorhusSlugify(encoded, { lowercase: true, preserve: ["_"] });
}

/** @sindresorhus/slugify's `slugifyWithCounter`: `-2`, `-3`, ... on repeats. */
export function slugCounter() {
  const occurrences = new Map();
  return (slug) => {
    if (!slug) return "";
    const lower = slug.toLowerCase();
    const numberless = occurrences.get(lower.replace(/(?:-\d+?)+?$/, "")) || 0;
    const counter = occurrences.get(lower);
    occurrences.set(lower, typeof counter === "number" ? counter + 1 : 1);
    const n = occurrences.get(lower) || 2;
    return n >= 2 || numberless > 2 ? `${slug}-${n}` : slug;
  };
}

const EMOJI =
  /\p{Emoji_Modifier}|\p{Emoji_Modifier_Base}|\p{Emoji_Presentation}|\p{Extended_Pictographic}|[‍︎️]/gu;

/** The id as the browser shows it (@mintlify/common `safeCleanHeadingId`). */
export function renderedId(slug) {
  try {
    return decodeURIComponent(slug.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"))
      .replace(/[?,;:!'"()[\]{}]/g, "")
      .replace(EMOJI, "");
  } catch {
    return slug;
  }
}

/** The rendered id of one heading's raw text, ignoring repeats on the page. */
export function headingId(raw, before = "") {
  return renderedId(mintlifySlug(headingTitle(raw, before)));
}

// ── Whole page ──────────────────────────────────────────────────────────────

// The last literal character of a non-heading source line, for the quote
// context of a heading that follows it.
function lineTail(line) {
  const pieces = headingPieces(line.replace(/^\s*(?:[-*+]|\d+[.)]|>|\|)\s*/, "").replace(/\|\s*$/, ""));
  const text = pieces.map((p) => (p.kind === "code" ? "A".repeat(p.value.length) : p.value)).join("");
  return text.trimEnd();
}

/**
 * Every heading id Mintlify renders for an MDX page, in page order: ATX
 * headings of levels 1 to 4 outside YAML frontmatter and fenced code blocks.
 */
export function pageHeadingIds(content) {
  const lines = content.split(/\r?\n/);
  let i = 0;
  if (lines[0] !== undefined && lines[0].trim() === "---") {
    i = 1;
    let mode = null;
    while (i < lines.length && lines[i].trim() !== "---") {
      const m = lines[i].match(/^mode:\s*["']?([\w-]+)["']?\s*$/);
      if (m) mode = m[1];
      i++;
    }
    if (i < lines.length) i++;
    if (mode && MODES_WITHOUT_IDS.has(mode)) return [];
  }
  const count = slugCounter();
  const ids = [];
  let fence = null;
  let before = "";
  for (; i < lines.length; i++) {
    const line = lines[i];
    const fm = line.match(/^\s*(```+|~~~+)/);
    if (fm) {
      const marker = fm[1][0];
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    // MDX has no indented code blocks, so a heading indented inside a JSX
    // block (`<Tab>`, `<Step>`) is still a heading.
    const h = line.match(/^\s*(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/);
    if (h) {
      if (h[1].length <= HEADING_LEVELS_WITH_IDS) {
        const raw = h[2];
        const slug = count(mintlifySlug(headingTitle(raw, before)));
        if (slug) ids.push(renderedId(slug));
      }
      before = lineTail(h[2]) || before;
      continue;
    }
    if (!line.trim() || /^\s*<\/?[A-Za-z][^<>]*>\s*$/.test(line)) continue;
    before = lineTail(line) || before;
  }
  return ids;
}
