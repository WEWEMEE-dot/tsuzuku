import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import { existsSync } from 'node:fs';

const CHROMIUM_PATHS = [
  '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  '/opt/pw-browsers/chromium/chrome-linux64/chrome',
];
function findChromium() {
  for (const p of CHROMIUM_PATHS) if (existsSync(p)) return p;
  return undefined;
}

const COLORS = [
  '#f7b6c5', '#a5dfc3', '#a6cff3', '#f8da55', '#cabbf3',
  '#fca5a5', '#fdba74', '#fde68a', '#6ee7b7', '#67e8f9',
  '#c4b5fd', '#f9a8d4', '#d6d3d1', '#1e1b4b', '#1c1917',
  '#ff0000', '#00ff00', '#0000ff', '#808080', '#333333',
  '#cccccc', '#ffffff', '#000000', '#4a0e4e', '#2d1b69',
  '#7f7f7f', '#6b6b6b', '#949494', '#555555', '#aaaaaa',
];

const MODES = ['light', 'dark'];

function makeSettings(color, mode) {
  return JSON.stringify({
    v: 1, lib: {}, log: {}, gone: {},
    set: { mode, safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: color },
    at: { check: 0 }
  });
}

function checkContrastInBrowser() {
  const lin = c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  function lumFromRgb(r, g, b) { return 0.2126 * lin(r/255) + 0.7152 * lin(g/255) + 0.0722 * lin(b/255); }
  function ratio(l1, l2) { return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); }

  function resolveToRgb(prop, asBg) {
    const d = document.createElement('div');
    if (asBg) d.style.backgroundColor = `var(${prop})`;
    else d.style.color = `var(${prop})`;
    document.body.appendChild(d);
    const s = getComputedStyle(d);
    const raw = asBg ? s.backgroundColor : s.color;
    d.remove();
    // Force through a canvas to get reliable RGB
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = raw;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return { r, g, b, raw };
  }

  const results = [];
  const pairs = [
    ['--ink', '--stock', 'ink on background'],
    ['--soft', '--stock', 'soft on background'],
    ['--spot', '--stock', 'spot on background'],
    ['--ink', '--sheet', 'ink on sheet'],
    ['--soft', '--sheet', 'soft on sheet'],
    ['--spot', '--sheet', 'spot on sheet'],
    ['--onspot', '--spot', 'onspot on spot'],
    ['--onbar', '--bar', 'onbar on bar'],
  ];

  for (const [fg, bg, label] of pairs) {
    const fgC = resolveToRgb(fg, false);
    const bgC = resolveToRgb(bg, true);
    const fgL = lumFromRgb(fgC.r, fgC.g, fgC.b);
    const bgL = lumFromRgb(bgC.r, bgC.g, bgC.b);
    const r = ratio(fgL, bgL);
    results.push({ label, fg: `rgb(${fgC.r},${fgC.g},${fgC.b})`, bg: `rgb(${bgC.r},${bgC.g},${bgC.b})`, ratio: r, pass: r >= 4.5 });
  }
  return results;
}

describe('background contrast', () => {
  let browser;
  const chromePath = findChromium();
  const launchOpts = { headless: true, args: ['--no-sandbox'] };
  if (chromePath) launchOpts.executablePath = chromePath;

  before(async () => { browser = await chromium.launch(launchOpts); });
  after(async () => { await browser?.close(); });

  for (const mode of MODES) {
    for (const color of COLORS) {
      it(`${mode} ${color}: all text/surface pairs >= 4.5`, async () => {
        const page = await browser.newPage();
        try {
          await page.addInitScript(s => localStorage.setItem('tsuzuku.v1', s), makeSettings(color, mode));
          await page.goto('file://' + process.cwd() + '/index.html');
          await page.waitForTimeout(300);
          const results = await page.evaluate(checkContrastInBrowser);
          for (const r of results) {
            assert.ok(r.pass, `${r.label}: ${r.fg} on ${r.bg}, ratio ${r.ratio.toFixed(2)} < 4.5`);
          }
        } finally { await page.close(); }
      });
    }
  }

  it('default bg has no bgDark attribute', async () => {
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem('tsuzuku.v1', JSON.stringify({
        v: 1, lib: {}, log: {}, gone: {},
        set: { mode: 'auto', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: 'default' },
        at: { check: 0 }
      })));
      await page.goto('file://' + process.cwd() + '/index.html');
      await page.waitForTimeout(300);
      const bgDark = await page.evaluate(() => document.documentElement.dataset.bgDark);
      assert.equal(bgDark, undefined);
    } finally { await page.close(); }
  });

  it('early script sets bgDark before paint', async () => {
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem('tsuzuku.v1', JSON.stringify({
        v: 1, lib: {}, log: {}, gone: {},
        set: { mode: 'auto', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: '#1e1b4b' },
        at: { check: 0 }
      })));
      await page.goto('file://' + process.cwd() + '/index.html');
      await page.waitForTimeout(300);
      const bgDark = await page.evaluate(() => document.documentElement.dataset.bgDark);
      assert.equal(bgDark, 'true');
    } finally { await page.close(); }
  });

  it('color-scheme matches bgDark on dark bg in light mode', async () => {
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem('tsuzuku.v1', JSON.stringify({
        v: 1, lib: {}, log: {}, gone: {},
        set: { mode: 'light', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: '#1e1b4b' },
        at: { check: 0 }
      })));
      await page.goto('file://' + process.cwd() + '/index.html');
      await page.waitForTimeout(300);
      const cs = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
      assert.equal(cs, 'dark');
    } finally { await page.close(); }
  });

  it('color-scheme matches bgDark on light bg in dark mode', async () => {
    const page = await browser.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem('tsuzuku.v1', JSON.stringify({
        v: 1, lib: {}, log: {}, gone: {},
        set: { mode: 'dark', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: '#f7b6c5' },
        at: { check: 0 }
      })));
      await page.goto('file://' + process.cwd() + '/index.html');
      await page.waitForTimeout(300);
      const cs = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
      assert.equal(cs, 'light');
    } finally { await page.close(); }
  });
});
