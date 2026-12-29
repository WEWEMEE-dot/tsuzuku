#!/usr/bin/env node
/* Tsuzuku alert check — runs as a GitHub Actions scheduled job.
   Reads the user's synced library + alert config (Firebase or gist), checks for new
   chapters, and sends Web Push notifications for favorites and most-read series.
   Logs are public: never print titles, IDs, URLs, endpoints or error bodies. */

import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, webcrypto } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const GIST_ID = process.env.TSUZUKU_GIST;
const GH_TOKEN = process.env.GITHUB_TOKEN;
const FIRE_EMAIL = process.env.TSUZUKU_FIRE_EMAIL;
const FIRE_PASSWORD = process.env.TSUZUKU_FIRE_PASSWORD;
const FIRE_API_KEY = 'AIzaSyDlA0YVlkPRS1bMaqhxngDY2zFHSUCsV1A';
const FIRE_PROJECT = 'manga-sync-b9fac';
const ALERTS_FILE = 'tsuzuku-alerts.json';
const LIB_FILE = 'tsuzuku.json';
const STATE_DIR = '/tmp/alert-state';
const STATE_FILE = `${STATE_DIR}/state.enc`;

const useFire = !!(FIRE_EMAIL && FIRE_PASSWORD);
if (!useFire && !GIST_ID) { console.log('No data source configured.'); process.exit(0); }

async function ghFetch(path, opts = {}) {
  const headers = { Accept: 'application/vnd.github+json', ...(opts.headers || {}) };
  if (GH_TOKEN) headers.Authorization = `Bearer ${GH_TOKEN}`;
  const r = await fetch(`https://api.github.com${path}`, { ...opts, headers });
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  return r.json();
}

async function fireAuth() {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + FIRE_API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: FIRE_EMAIL, password: FIRE_PASSWORD, returnSecureToken: true })
  });
  if (!r.ok) throw new Error(`Firebase auth ${r.status}`);
  const d = await r.json();
  return { uid: d.localId, token: d.idToken };
}

async function loadFirebase() {
  const { uid, token } = await fireAuth();
  const headers = { Authorization: 'Bearer ' + token };
  const dir = `projects/${FIRE_PROJECT}/databases/(default)/documents/users/${uid}/data`;
  const docs = (await (await fetch(`https://firestore.googleapis.com/v1/${dir}?pageSize=100`, { headers })).json()).documents || [];
  const at = Object.fromEntries(docs.map(d => [d.name.split('/').pop(), d.fields]));
  const n = +at.main?.n?.integerValue || 0;
  const lib = n ? JSON.parse(Array.from({ length: n }, (_, i) => at['p' + i].s.stringValue).join('')) : null;
  const alerts = at.alerts?.s?.stringValue ? JSON.parse(at.alerts.s.stringValue) : null;
  return { lib, alerts, uid };
}

async function loadGist() {
  const g = await ghFetch(`/gists/${GIST_ID}`);
  const libRaw = g.files?.[LIB_FILE];
  const alertRaw = g.files?.[ALERTS_FILE];
  const lib = libRaw ? JSON.parse(libRaw.truncated ? await (await fetch(libRaw.raw_url)).text() : libRaw.content) : null;
  const alerts = alertRaw ? JSON.parse(alertRaw.truncated ? await (await fetch(alertRaw.raw_url)).text() : alertRaw.content) : null;
  return { lib, alerts };
}

function deriveKey(id, vapidPrivateJwk) {
  const seed = `${id}:${JSON.stringify(vapidPrivateJwk)}`;
  return createHash('sha256').update(seed).digest();
}

function encryptState(data, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptState(b64, key) {
  const buf = Buffer.from(b64, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8'));
}

/* Which series to alert: favorites, plus the top 5 most-read from the log over the last 90 days. */
function alertSet(lib, log) {
  const ids = new Set();
  for (const e of Object.values(lib)) if (e.list === 'reading' && e.fav) ids.add(String(e.id));

  const counts = {};
  const cutoff = new Date(Date.now() - 90 * 86400e3).toISOString().slice(0, 10);
  for (const [day, m] of Object.entries(log || {})) {
    if (day < cutoff) continue;
    for (const [id, n] of Object.entries(m)) {
      if (lib[id]?.list === 'reading') counts[id] = (counts[id] || 0) + (+n || 0);
    }
  }
  const top5 = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  for (const [id] of top5) ids.add(id);
  return ids;
}

/* newestFrom and settle — kept identical to index.html so a test can compare them. */
function newestFrom(acts) {
  const top = new Map();
  for (const a of acts || []) {
    const m = /(\d+)\s*$/.exec(a?.progress || ''), n = m && +m[1];
    if (n && n < 9000) top.set(a.userId, Math.max(n, top.get(a.userId) || 0));
  }
  const people = top.size, tally = new Map();
  for (const n of top.values()) tally.set(n, (tally.get(n) || 0) + 1);
  const need = people < 8 ? 2 : Math.max(3, Math.ceil(people * .08)), strays = Math.max(2, people * .08);
  let above = 0, strong = null, weak = null;
  for (const n of [...tally.keys()].sort((a, b) => b - a)) {
    const k = tally.get(n);
    if (k >= 2 && weak == null) weak = n;
    if (k >= need) { strong = n; break; }
    if ((above += k) > strays) break;
  }
  return { strong, weak, people };
}

const DAY = 86400e3;
function settle(e, sig, base) {
  let n = null, src = '';
  if (e.st === 'completed' && base) { n = base; src = 'final'; }
  else if (sig?.strong) { n = sig.strong; src = 'readers'; if (base > n && base - n <= 2) { n = base; src = 'catalogue'; } }
  else if (base != null) { n = base; src = 'catalogue'; if (sig?.weak > base && sig.weak - base <= 3) { n = sig.weak; src = 'readers'; } }
  else if (sig?.weak) { n = sig.weak; src = 'readers'; }
  if (n == null) return { n: e.latest, src: e.src };
  if (e.latest > n && e.latest - n <= 5 && (e.src === 'readers' || e.src === 'you') && Date.now() - (e.up || e.chk || 0) < 21 * DAY) return { n: e.latest, src: e.src };
  return { n, src };
}

/* AniList chapter check — same query structure as the app. */
async function checkAniList(entries) {
  const withAl = entries.filter(e => e.al);
  if (!withAl.length) return new Map();

  const results = new Map();
  const batches = [];
  for (let i = 0; i < withAl.length; i += 8) batches.push(withAl.slice(i, i + 8));

  for (const batch of batches) {
    const parts = batch.map((e, i) => `m${i}:Page(perPage:50){activities(mediaId:${e.al},sort:ID_DESC){... on ListActivity{progress userId}}}`);
    const query = `{${parts.join(' ')}}`;
    try {
      const r = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query })
      });
      if (!r.ok) { console.log(`AniList returned ${r.status}.`); continue; }
      const data = (await r.json()).data;
      batch.forEach((e, i) => {
        const acts = data?.[`m${i}`]?.activities;
        if (acts) results.set(String(e.id), newestFrom(acts));
      });
    } catch { console.log('AniList request failed.'); }
    if (batches.indexOf(batch) < batches.length - 1) await new Promise(r => setTimeout(r, 2500));
  }
  return results;
}

/* MangaBaka catalogue check. */
async function checkMangaBaka(entries) {
  const results = new Map();
  const batches = [];
  for (let i = 0; i < entries.length; i += 50) batches.push(entries.slice(i, i + 50));

  for (const batch of batches) {
    const ids = batch.map(e => `id=${e.id}`).join('&');
    try {
      const r = await fetch(`https://api.mangabaka.org/v2/series/batch?${ids}`);
      if (!r.ok) { console.log(`MangaBaka returned ${r.status}.`); continue; }
      const data = (await r.json()).data || [];
      for (const s of data) {
        if (s?.id) results.set(String(s.id), { ch: s.total_chapters ?? null, st: s.status || 'unknown' });
      }
    } catch { console.log('MangaBaka request failed.'); }
  }
  return results;
}

/* Web Push: VAPID + aes128gcm encryption, zero npm dependencies. */
async function sendPush(sub, payload, vapid) {
  const endpoint = sub.endpoint;
  const aud = new URL(endpoint).origin;

  const privateKeyJwk = vapid.private;
  const publicKeyRaw = base64urlDecode(vapid.pub);

  const key = await webcrypto.subtle.importKey('jwk', privateKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const header = base64urlEncode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = base64urlEncode(JSON.stringify({ aud, exp: now + 7200, sub: 'mailto:noreply@tsuzuku.app' }));
  const sig = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${header}.${claims}`));
  const jwt = `${header}.${claims}.${base64urlEncode(sig)}`;

  const encrypted = await encryptPayload(JSON.stringify(payload), sub.keys.p256dh, sub.keys.auth);

  const r = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt},k=${base64urlEncode(publicKeyRaw)}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400'
    },
    body: encrypted
  });

  return r.status;
}

async function encryptPayload(plaintext, p256dhB64, authB64) {
  const clientPublicKey = base64urlDecode(p256dhB64);
  const authSecret = base64urlDecode(authB64);

  const localKeyPair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const localPublicKey = new Uint8Array(await webcrypto.subtle.exportKey('raw', localKeyPair.publicKey));

  const sharedSecret = new Uint8Array(await webcrypto.subtle.deriveBits(
    { name: 'ECDH', public: await webcrypto.subtle.importKey('raw', clientPublicKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []) },
    localKeyPair.privateKey, 256
  ));

  const authInfo = concatBytes(new TextEncoder().encode('WebPush: info\0'), clientPublicKey, localPublicKey);
  const ikm = hkdfSha256(authSecret, sharedSecret, authInfo, 32);

  const salt = randomBytes(16);
  const keyInfo = new TextEncoder().encode('Content-Encoding: aes128gcm\0');
  const nonceInfo = new TextEncoder().encode('Content-Encoding: nonce\0');
  const prk = hkdfSha256(salt, ikm, new Uint8Array(0), 0);
  const contentKey = hkdfExpand(prk, keyInfo, 16);
  const nonce = hkdfExpand(prk, nonceInfo, 12);

  const paddedPlaintext = concatBytes(new TextEncoder().encode(plaintext), new Uint8Array([2]));

  const cipher = createCipheriv('aes-128-gcm', contentKey, nonce);
  const enc = Buffer.concat([cipher.update(paddedPlaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = 4096;
  const header = concatBytes(salt, new Uint8Array(new Uint32Array([rs]).buffer).reverse(), new Uint8Array([localPublicKey.length]), localPublicKey);
  return concatBytes(header, enc);
}

function hkdfSha256(salt, ikm, info, length) {
  const prk = createHmac('sha256', salt.length ? salt : Buffer.alloc(32)).update(ikm).digest();
  if (length === 0) return prk;
  return hkdfExpand(prk, info, length);
}

function hkdfExpand(prk, info, length) {
  const out = createHmac('sha256', prk).update(concatBytes(info, new Uint8Array([1]))).digest();
  return out.subarray(0, length);
}

function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { result.set(p, offset); offset += p.length; }
  return result;
}

function base64urlEncode(data) {
  const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
  return buf.toString('base64url');
}

function base64urlDecode(str) {
  return new Uint8Array(Buffer.from(str, 'base64url'));
}

/* ---- main ---- */
async function main() {
  console.log(useFire ? 'Loading from Firebase.' : 'Loading gist.');
  const { lib: libData, alerts: alertsData, uid } = useFire ? await loadFirebase() : await loadGist();
  if (!libData?.lib) { console.log('No library found.'); return; }
  if (!alertsData?.vapid?.pub) { console.log('Alerts not configured.'); return; }

  const devices = alertsData.devices || {};
  const subs = Object.entries(devices).filter(([, d]) => d.sub?.endpoint);
  if (!subs.length) { console.log('No devices registered.'); return; }

  const lib = libData.lib;
  const alertIds = alertSet(lib, libData.log);
  const toCheck = Object.values(lib).filter(e => alertIds.has(String(e.id)) && e.list === 'reading');
  if (!toCheck.length) { console.log('No series to check.'); return; }
  console.log(`Checking ${toCheck.length} series.`);

  const stateId = useFire ? uid : GIST_ID;
  const encKey = deriveKey(stateId, alertsData.vapid.private);
  let prev = {};
  try {
    if (existsSync(STATE_FILE)) {
      prev = decryptState(await readFile(STATE_FILE, 'utf8'), encKey);
    }
  } catch { prev = {}; }

  const alResults = await checkAniList(toCheck);
  const mbResults = await checkMangaBaka(toCheck);

  const updates = [];
  for (const e of toCheck) {
    const id = String(e.id);
    const sig = alResults.get(id) || null;
    const mb = mbResults.get(id);
    const base = mb?.ch ?? e.base ?? null;
    if (mb?.st) e.st = mb.st;

    const { n: newestCh } = settle(e, sig, base);
    if (newestCh == null) continue;

    const effective = Math.max(0, newestCh - (e.lag || 0));
    if (effective <= e.ch) continue;

    const prevCh = prev[id]?.ch ?? e.ch;
    if (effective <= prevCh) { prev[id] = { ch: prevCh }; continue; }

    if (!prev[id]) {
      prev[id] = { ch: effective };
      continue;
    }

    updates.push({ id, ch: effective, title: e.t });
    prev[id] = { ch: effective };
  }

  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(STATE_FILE, encryptState(prev, encKey));

  if (!updates.length) { console.log('No new chapters to alert.'); return; }
  console.log(`${updates.length} series have new chapters.`);

  const dead = new Set();
  for (const [devId, dev] of subs) {
    if (dead.has(devId)) continue;

    const isNew = dev.at && Date.now() - dev.at < 2 * 86400e3 && !prev[`_welcomed_${devId}`];
    if (isNew) {
      try {
        const status = await sendPush(dev.sub, {
          title: 'Tsuzuku',
          body: 'Alerts are on. You\'ll hear when your favorites have new chapters.',
          tag: 'welcome',
          url: './'
        }, alertsData.vapid);
        if (status === 404 || status === 410) { dead.add(devId); continue; }
        prev[`_welcomed_${devId}`] = 1;
      } catch { /* best effort */ }
      continue;
    }

    if (updates.length <= 3) {
      for (const u of updates) {
        try {
          const status = await sendPush(dev.sub, {
            title: `${u.title}: chapter ${u.ch}`,
            body: 'Looks to be out. The official English release can be a few days behind.',
            tag: `ch-${u.id}`,
            url: `./#m-${u.id}`
          }, alertsData.vapid);
          if (status === 404 || status === 410) { dead.add(devId); break; }
        } catch { /* best effort */ }
      }
    } else {
      try {
        const status = await sendPush(dev.sub, {
          title: `${updates.length} series have new chapters`,
          body: updates.map(u => u.title).join(', '),
          tag: 'summary',
          url: './#updates'
        }, alertsData.vapid);
        if (status === 404 || status === 410) dead.add(devId);
      } catch { /* best effort */ }
    }
  }

  console.log(`Sent to ${subs.length - dead.size} device(s). Done.`);
}

main().catch(err => { console.log('Check failed.'); process.exit(1); });
