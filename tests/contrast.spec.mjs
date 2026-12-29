import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';

function relLum(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
  const lin = c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(hex1, hex2) {
  const l1 = relLum(hex1), l2 = relLum(hex2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbToHex(rgb) {
  const m = rgb.match(/(\d+)/g);
  if (!m || m.length < 3) return rgb;
  return '#' + m.slice(0, 3).map(n => parseInt(n).toString(16).padStart(2, '0')).join('');
}

const COLORS = [
  '#f7b6c5', '#a5dfc3', '#a6cff3', '#f8da55', '#cabbf3',
  '#fca5a5', '#fdba74', '#fde68a', '#6ee7b7', '#67e8f9',
  '#c4b5fd', '#f9a8d4', '#d6d3d1', '#1e1b4b', '#1c1917',
  '#ff0000', '#00ff00', '#0000ff', '#808080', '#333333',
  '#cccccc', '#ffffff', '#000000', '#4a0e4e', '#2d1b69',
];

describe('background contrast', () => {
  let browser, page;

  before(async () => {
    browser = await chromium.launch({
      headless: true,
      executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
      args: ['--no-sandbox']
    });
  });

  after(async () => { await browser?.close(); });

  for (const color of COLORS) {
    it(`${color} has readable text (ratio >= 4.5)`, async () => {
      page = await browser.newPage();
      await page.addInitScript((c) => {
        localStorage.setItem('tsuzuku.v1', JSON.stringify({
          v: 1, lib: {}, log: {}, gone: {},
          set: { mode: 'auto', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: c },
          at: { check: 0 }
        }));
      }, color);
      await page.goto('file://' + process.cwd() + '/index.html');
      await page.waitForTimeout(300);
      const ink = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ink').trim());
      const inkHex = ink.startsWith('#') ? ink : rgbToHex(ink);
      const ratio = contrastRatio(color, inkHex);
      assert.ok(ratio >= 4.5, `${color} vs ${inkHex}: ratio ${ratio.toFixed(2)} < 4.5`);
      await page.close();
    });
  }

  it('default bg has no bgDark attribute', async () => {
    page = await browser.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('tsuzuku.v1', JSON.stringify({
        v: 1, lib: {}, log: {}, gone: {},
        set: { mode: 'auto', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: 'default' },
        at: { check: 0 }
      }));
    });
    await page.goto('file://' + process.cwd() + '/index.html');
    await page.waitForTimeout(300);
    const bgDark = await page.evaluate(() => document.documentElement.dataset.bgDark);
    assert.equal(bgDark, undefined);
    await page.close();
  });

  it('early script sets bgDark before paint', async () => {
    page = await browser.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('tsuzuku.v1', JSON.stringify({
        v: 1, lib: {}, log: {}, gone: {},
        set: { mode: 'auto', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: '#1e1b4b' },
        at: { check: 0 }
      }));
    });
    await page.goto('file://' + process.cwd() + '/index.html');
    await page.waitForTimeout(300);
    const bgDark = await page.evaluate(() => document.documentElement.dataset.bgDark);
    assert.equal(bgDark, 'true');
    await page.close();
  });
});
