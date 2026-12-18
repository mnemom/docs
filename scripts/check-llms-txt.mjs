#!/usr/bin/env node
/**
 * check-llms-txt.mjs — llms.txt (the root file Mintlify serves in place of its
 * generated one) must list five top-level entries: for-agents, CLI reference,
 * REST/OpenAPI overview, pricing and quickstart. Fails if any is missing or
 * points at a page that does not exist.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED = {
  'for-agents': '/agent/for-agents',
  'CLI reference': '/gateway/cli',
  'REST/OpenAPI overview': '/api-reference/overview',
  pricing: '/pricing/overview',
  quickstart: '/quickstart/overview',
};

export function check(text, pageExists = () => true) {
  const problems = [];
  for (const [name, path] of Object.entries(REQUIRED)) {
    const re = new RegExp(`^\\s*-\\s*\\[[^\\]]+\\]\\(https://docs\\.mnemom\\.ai${path}(\\.md)?\\)`, 'm');
    if (!re.test(text)) problems.push(`llms.txt is missing a top-level entry for ${name} (${path})`);
    else if (!pageExists(path)) problems.push(`llms.txt entry for ${name} points at a missing page (${path})`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const file = resolve(root, 'llms.txt');
  if (!existsSync(file)) { console.error('✗ llms.txt not found at repo root'); process.exit(1); }
  const problems = check(readFileSync(file, 'utf8'), (p) => existsSync(resolve(root, p.slice(1) + '.mdx')));
  if (problems.length) { problems.forEach((p) => console.error('✗ ' + p)); process.exit(1); }
  console.log('✓ llms.txt lists all five required top-level entries');
}
