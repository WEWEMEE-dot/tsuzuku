import { test, expect } from '@playwright/test';
import { createServer } from 'http';
import { readFileSync } from 'fs';
import { join } from 'path';

const HTML_PATH = join(import.meta.dirname, '..', 'index.html');
const SW_PATH = join(import.meta.dirname, '..', 'sw.js');

let server;
let gistStore = {};
let gistDelay = 0;
let gistFail = false;
let nextGistId = 'g_test_' + Date.now();

test.beforeAll(async () => {
  const html = readFileSync(HTML_PATH, 'utf8');
  const sw = readFileSync(SW_PATH, 'utf8');
  server = createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html);
    } else if (req.url === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(sw);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
});

test.afterAll(() => { server?.close(); });

function appUrl() {
  return `http://127.0.0.1:${server.address().port}/`;
}

function mockRoutes(context) {
  context.route('https://api.github.com/**', async (route) => {
    if (gistFail) { await route.fulfill({ status: 500, body: 'Server error' }); return; }
    if (gistDelay) await new Promise(r => setTimeout(r, gistDelay));

    const req = route.request();
    const url = req.url();
    const method = req.method();

    if (method === 'GET' && url.includes('/gists?')) {
      const gists = Object.entries(gistStore).map(([id]) => ({
        id, files: { 'tsuzuku.json': { filename: 'tsuzuku.json' } }
      }));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(gists) });
      return;
    }

    const gistMatch = url.match(/\/gists\/([^?/]+)$/);
    if (gistMatch) {
      const id = gistMatch[1];
      if (method === 'GET') {
        if (!gistStore[id]) { await route.fulfill({ status: 404, body: '{}' }); return; }
        await route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ id, files: { 'tsuzuku.json': { filename: 'tsuzuku.json', content: JSON.stringify(gistStore[id]), truncated: false } } })
        });
        return;
      }
      if (method === 'PATCH') {
        const body = JSON.parse(req.postData());
        const content = body.files?.['tsuzuku.json']?.content;
        if (content) gistStore[id] = JSON.parse(content);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id, files: { 'tsuzuku.json': { filename: 'tsuzuku.json', content, truncated: false } } }) });
        return;
      }
    }

    if (method === 'POST' && url.endsWith('/gists')) {
      const body = JSON.parse(req.postData());
      const content = body.files?.['tsuzuku.json']?.content;
      const id = nextGistId;
      if (content) gistStore[id] = JSON.parse(content);
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id, files: { 'tsuzuku.json': { filename: 'tsuzuku.json', content, truncated: false } } }) });
      return;
    }

    await route.fulfill({ status: 404, body: '{}' });
  });

  context.route(url => {
    const h = new URL(url).hostname;
    return h !== '127.0.0.1' && h !== 'localhost' && !h.endsWith('github.com');
  }, route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
}

async function loadPage(context, page, { key = 'ghp_test123', db, gistId } = {}) {
  await page.goto(appUrl());
  await page.waitForLoadState('domcontentloaded');
  if (db) await page.evaluate((d) => localStorage.setItem('tsuzuku.v1', JSON.stringify(d)), db);
  if (key) {
    const kv = gistId ? { key, id: gistId } : { key };
    await page.evaluate((k) => localStorage.setItem('tsuzuku.gh', JSON.stringify(k)), kv);
  }
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await waitIdle(page);
}

async function waitIdle(page) {
  await page.waitForFunction(() => !window.tsuzuku || true, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(500);
}

async function triggerSync(page) {
  await page.waitForFunction(() => {
    const t = window.tsuzuku;
    return t && typeof t.cloudSync === 'function';
  }, null, { timeout: 5000 });
  await page.evaluate(async () => {
    while (true) {
      const before = JSON.stringify(JSON.parse(localStorage.getItem('tsuzuku.gh') || '{}'));
      await window.tsuzuku.cloudSync();
      await new Promise(r => setTimeout(r, 200));
      break;
    }
  });
  await page.waitForTimeout(500);
}

async function modifyDb(page, fn) {
  await page.evaluate(fn);
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await waitIdle(page);
}

async function getDb(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('tsuzuku.v1')));
}

async function getKeyring(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('tsuzuku.gh') || '{}'));
}

function makeDb(overrides = {}) {
  const base = {
    v: 1, lib: {}, log: {}, gone: {},
    set: { mode: 'auto', safe: false, adult: false, kind: 'all', view: 'grid', sort: 'unread', tip: false, bg: 'default', sites: [], customSites: [] },
    at: { check: 0 }, setAt: 0, setMod: {}
  };
  if (overrides.set) base.set = { ...base.set, ...overrides.set };
  if (overrides.setMod) base.setMod = { ...base.setMod, ...overrides.setMod };
  return { ...base, ...overrides, set: base.set, setMod: base.setMod };
}

function makeSeries(id, overrides = {}) {
  const now = Date.now();
  return { id, t: `Series ${id}`, list: 'reading', ch: 1, score: 0, note: '', link: '', inApp: false, lag: 0, rr: 0, fav: false, sig: '', mod: now, ...overrides };
}

test.describe('two-device sync', () => {

  test.beforeEach(() => {
    gistStore = {};
    gistDelay = 0;
    gistFail = false;
    nextGistId = 'g_test_' + Date.now();
  });

  test('fresh device does not overwrite existing data with defaults', async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    mockRoutes(ctxA);
    mockRoutes(ctxB);
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const now = Date.now();
    const dbA = makeDb({
      lib: { 42: makeSeries(42, { t: 'Solo Leveling', ch: 50, fav: true, mod: now }), 99: makeSeries(99, { t: 'Tower of God', ch: 100, mod: now }) },
      log: { '2026-12-25': { 42: 3, 99: 2 } },
      set: { mode: 'dark', sort: 'alpha', sites: ['webtoon', 'mangaplus'], customSites: [{ name: 'MySite', url: 'https://my.site' }] },
      setAt: now, setMod: { mode: now, sort: now, sites: now, customSites: now }
    });

    await loadPage(ctxA, pageA, { db: dbA });
    await triggerSync(pageA);
    const gistId = (await getKeyring(pageA)).id;
    expect(gistId).toBeTruthy();
    expect(gistStore[gistId].lib[42].t).toBe('Solo Leveling');
    expect(gistStore[gistId].set.mode).toBe('dark');

    await loadPage(ctxB, pageB, { key: 'ghp_test456', gistId });
    await triggerSync(pageB);

    const dbB = await getDb(pageB);
    expect(dbB.lib[42]?.t).toBe('Solo Leveling');
    expect(dbB.lib[42]?.ch).toBe(50);
    expect(dbB.lib[99]?.t).toBe('Tower of God');
    expect(dbB.log['2026-12-25']?.[42]).toBe(3);
    expect(dbB.set.mode).toBe('dark');
    expect(dbB.set.sort).toBe('alpha');
    expect(dbB.set.sites).toEqual(['webtoon', 'mangaplus']);
    expect(dbB.set.customSites).toEqual([{ name: 'MySite', url: 'https://my.site' }]);

    await ctxA.close();
    await ctxB.close();
  });

  test('different settings on each device merge per key', async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    mockRoutes(ctxA);
    mockRoutes(ctxB);
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const t0 = Date.now() - 120000;
    const baseDb = makeDb({
      lib: { 1: makeSeries(1, { t: 'Test Manga', mod: t0 }) },
      set: { mode: 'auto', sort: 'unread', adult: false, safe: false },
      setAt: t0, setMod: { mode: t0, sort: t0, adult: t0, safe: t0 }
    });

    await loadPage(ctxA, pageA, { db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageA);
    const gistId = (await getKeyring(pageA)).id;

    await loadPage(ctxB, pageB, { key: 'ghp_test456', gistId, db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageB);

    const t1 = Date.now();
    await modifyDb(pageA, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      db.set.mode = 'dark';
      db.setAt = ${t1};
      if (!db.setMod) db.setMod = {};
      db.setMod.mode = ${t1};
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageA);

    const t2 = t1 + 5000;
    await modifyDb(pageB, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      db.set.adult = true;
      db.setAt = ${t2};
      if (!db.setMod) db.setMod = {};
      db.setMod.adult = ${t2};
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageB);

    const dbB = await getDb(pageB);
    expect(dbB.set.mode).toBe('dark');
    expect(dbB.set.adult).toBe(true);

    await triggerSync(pageA);
    const dbA = await getDb(pageA);
    expect(dbA.set.mode).toBe('dark');
    expect(dbA.set.adult).toBe(true);

    await ctxA.close();
    await ctxB.close();
  });

  test('chapters read on both devices merge by taking the higher count', async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    mockRoutes(ctxA);
    mockRoutes(ctxB);
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const now = Date.now();
    const baseDb = makeDb({
      lib: { 10: makeSeries(10, { t: 'One Piece', ch: 1000, mod: now }) },
      log: { '2026-12-25': { 10: 2 } }
    });

    await loadPage(ctxA, pageA, { db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageA);
    const gistId = (await getKeyring(pageA)).id;

    await loadPage(ctxB, pageB, { key: 'ghp_test456', gistId, db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageB);

    await modifyDb(pageA, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      if (!db.log['2026-12-26']) db.log['2026-12-26'] = {};
      db.log['2026-12-26'][10] = 5;
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageA);

    await modifyDb(pageB, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      if (!db.log['2026-12-26']) db.log['2026-12-26'] = {};
      db.log['2026-12-26'][10] = 3;
      db.log['2026-12-25'][10] = 4;
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageB);

    const dbB = await getDb(pageB);
    expect(dbB.log['2026-12-26'][10]).toBe(5);
    expect(dbB.log['2026-12-25'][10]).toBe(4);

    await triggerSync(pageA);
    const dbA = await getDb(pageA);
    expect(dbA.log['2026-12-25'][10]).toBe(4);
    expect(dbA.log['2026-12-26'][10]).toBe(5);

    await ctxA.close();
    await ctxB.close();
  });

  test('title removed on one device is removed on the other', async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    mockRoutes(ctxA);
    mockRoutes(ctxB);
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const now = Date.now();
    const baseDb = makeDb({
      lib: {
        5: makeSeries(5, { t: 'Remove Me', ch: 10, mod: now - 60000 }),
        6: makeSeries(6, { t: 'Keep Me', ch: 20, mod: now - 60000 })
      }
    });

    await loadPage(ctxA, pageA, { db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageA);
    const gistId = (await getKeyring(pageA)).id;

    await loadPage(ctxB, pageB, { key: 'ghp_test456', gistId, db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageB);

    await modifyDb(pageA, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      delete db.lib[5];
      db.gone[5] = { at: Date.now(), al: null };
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageA);

    expect(gistStore[gistId].gone[5]).toBeTruthy();

    await triggerSync(pageB);
    const dbB = await getDb(pageB);
    expect(dbB.lib[5]).toBeUndefined();
    expect(dbB.gone[5]).toBeTruthy();
    expect(dbB.lib[6]?.t).toBe('Keep Me');

    await ctxA.close();
    await ctxB.close();
  });

  test('site order and custom sites sync between devices', async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    mockRoutes(ctxA);
    mockRoutes(ctxB);
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const t0 = Date.now() - 60000;
    const baseDb = makeDb({
      set: { sites: ['webtoon', 'mangaplus', 'viz'] },
      setAt: t0, setMod: { sites: t0 }
    });

    await loadPage(ctxA, pageA, { db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageA);
    const gistId = (await getKeyring(pageA)).id;

    await loadPage(ctxB, pageB, { key: 'ghp_test456', gistId, db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageB);

    const t1 = Date.now();
    await modifyDb(pageA, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      db.set.sites = ['mangaplus', 'webtoon', 'viz'];
      db.set.customSites = [{ name: 'FanSub', url: 'https://fansub.example' }];
      db.setAt = ${t1};
      if (!db.setMod) db.setMod = {};
      db.setMod.sites = ${t1};
      db.setMod.customSites = ${t1};
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageA);

    await triggerSync(pageB);
    const dbB = await getDb(pageB);
    expect(dbB.set.sites).toEqual(['mangaplus', 'webtoon', 'viz']);
    expect(dbB.set.customSites).toEqual([{ name: 'FanSub', url: 'https://fansub.example' }]);

    await ctxA.close();
    await ctxB.close();
  });

  test('failed gist request does not corrupt local data', async ({ browser }) => {
    const ctx = await browser.newContext();
    mockRoutes(ctx);
    const page = await ctx.newPage();

    const now = Date.now();
    const dbBefore = makeDb({
      lib: { 1: makeSeries(1, { t: 'My Manga', ch: 25, mod: now }) },
      set: { mode: 'dark', sort: 'alpha' },
      setAt: now, setMod: { mode: now, sort: now }
    });

    await loadPage(ctx, page, { db: dbBefore });
    await triggerSync(page);

    gistFail = true;
    await triggerSync(page);

    const dbAfter = await getDb(page);
    expect(dbAfter.lib[1]?.t).toBe('My Manga');
    expect(dbAfter.lib[1]?.ch).toBe(25);
    expect(dbAfter.set.mode).toBe('dark');

    gistFail = false;
    await triggerSync(page);
    const dbRecovered = await getDb(page);
    expect(dbRecovered.lib[1]?.t).toBe('My Manga');

    await ctx.close();
  });

  test('slow gist request completes without data loss', async ({ browser }) => {
    const ctx = await browser.newContext();
    mockRoutes(ctx);
    const page = await ctx.newPage();

    const now = Date.now();
    const db = makeDb({
      lib: { 1: makeSeries(1, { t: 'Slow Test', ch: 10, mod: now }) },
      set: { mode: 'light' },
      setAt: now, setMod: { mode: now }
    });

    await loadPage(ctx, page, { db });
    gistDelay = 2000;
    await triggerSync(page);
    gistDelay = 0;

    const result = await getDb(page);
    expect(result.lib[1]?.t).toBe('Slow Test');
    expect(result.set.mode).toBe('light');

    const keyring = await getKeyring(page);
    expect(keyring.id).toBeTruthy();

    await ctx.close();
  });

  test('reread counts sync via entry mod timestamps', async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    mockRoutes(ctxA);
    mockRoutes(ctxB);
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const t0 = Date.now() - 60000;
    const baseDb = makeDb({
      lib: { 7: makeSeries(7, { t: 'Reread Test', ch: 50, rr: 0, mod: t0 }) }
    });

    await loadPage(ctxA, pageA, { db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageA);
    const gistId = (await getKeyring(pageA)).id;

    await loadPage(ctxB, pageB, { key: 'ghp_test456', gistId, db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageB);

    const t1 = Date.now();
    await modifyDb(pageA, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      db.lib[7].rr = 2;
      db.lib[7].mod = ${t1};
      db.lib[7].sig = '';
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageA);

    await triggerSync(pageB);
    const dbB = await getDb(pageB);
    expect(dbB.lib[7].rr).toBe(2);

    await ctxA.close();
    await ctxB.close();
  });

  test('gist ID is shown in settings with a copy button', async ({ browser }) => {
    const ctx = await browser.newContext();
    mockRoutes(ctx);
    const page = await ctx.newPage();

    const now = Date.now();
    const db = makeDb({ lib: { 1: makeSeries(1, { mod: now }) } });
    await loadPage(ctx, page, { db });
    await triggerSync(page);

    const gistId = (await getKeyring(page)).id;
    expect(gistId).toBeTruthy();

    await page.evaluate(() => { location.hash = 'settings'; });
    await page.waitForTimeout(1000);

    const cloudSection = await page.evaluate(() => {
      const el = document.querySelector('#cloud');
      return el?.innerHTML || '';
    });

    expect(cloudSection).toContain('Gist ID');
    expect(cloudSection).toContain(gistId);
    expect(cloudSection).toContain('data-act="copygist"');

    await ctx.close();
  });

  test('per-setting merge preserves both devices changes to different keys', async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    mockRoutes(ctxA);
    mockRoutes(ctxB);
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const t0 = Date.now() - 120000;
    const baseDb = makeDb({
      lib: { 1: makeSeries(1, { mod: t0 }) },
      set: { mode: 'auto', sort: 'unread', adult: false, kind: 'all' },
      setAt: t0, setMod: { mode: t0, sort: t0, adult: t0, kind: t0 }
    });

    await loadPage(ctxA, pageA, { db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageA);
    const gistId = (await getKeyring(pageA)).id;

    await loadPage(ctxB, pageB, { key: 'ghp_test456', gistId, db: JSON.parse(JSON.stringify(baseDb)) });
    await triggerSync(pageB);

    const t1 = Date.now();
    await modifyDb(pageA, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      db.set.mode = 'dark';
      db.set.kind = 'manhwa';
      db.setAt = ${t1};
      if (!db.setMod) db.setMod = {};
      db.setMod.mode = ${t1};
      db.setMod.kind = ${t1};
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageA);

    const t2 = t1 + 5000;
    await modifyDb(pageB, `(() => {
      const db = JSON.parse(localStorage.getItem('tsuzuku.v1'));
      db.set.sort = 'alpha';
      db.set.adult = true;
      db.setAt = ${t2};
      if (!db.setMod) db.setMod = {};
      db.setMod.sort = ${t2};
      db.setMod.adult = ${t2};
      localStorage.setItem('tsuzuku.v1', JSON.stringify(db));
    })()`);
    await triggerSync(pageB);

    const dbB = await getDb(pageB);
    expect(dbB.set.mode).toBe('dark');
    expect(dbB.set.kind).toBe('manhwa');
    expect(dbB.set.sort).toBe('alpha');
    expect(dbB.set.adult).toBe(true);

    await triggerSync(pageA);
    const dbA = await getDb(pageA);
    expect(dbA.set.mode).toBe('dark');
    expect(dbA.set.kind).toBe('manhwa');
    expect(dbA.set.sort).toBe('alpha');
    expect(dbA.set.adult).toBe(true);

    await ctxA.close();
    await ctxB.close();
  });
});
