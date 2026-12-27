#!/usr/bin/env node
/* Verify that newestFrom and settle in check.mjs match the app's index.html. */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const check = readFileSync(new URL('./check.mjs', import.meta.url), 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`function ${name}\\b[^{]*\\{`);
  const m = re.exec(src);
  if (!m) throw new Error(`${name} not found`);
  let depth = 0, start = m.index;
  for (let i = m.index; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(start, i + 1); }
  }
  throw new Error(`${name}: unbalanced braces`);
}

let pass = 0, fail = 0;

const stripComments = s => s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
for (const fn of ['newestFrom', 'settle']) {
  const fromHtml = stripComments(extractFn(html, fn)).replace(/\s+/g, ' ').trim();
  const fromCheck = stripComments(extractFn(check, fn)).replace(/\s+/g, ' ').trim();
  if (fromHtml === fromCheck) {
    console.log(`OK ${fn} matches`);
    pass++;
  } else {
    console.log(`FAIL ${fn} differs`);
    console.log('  html hash:', createHash('md5').update(fromHtml).digest('hex'));
    console.log('  check hash:', createHash('md5').update(fromCheck).digest('hex'));
    fail++;
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
