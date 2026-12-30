require('dotenv').config();
const express = require('express');
const lineBotSdk = require('@line/bot-sdk');
const config = require('./config');
const flexBuilder = require('./flexBuilder');
const lunarCalendar = require('./lunarCalendar');
const imouClient = require('./imouClient');

const lineConfig = {
        channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
        channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const app = express();
const fs = require('fs');
const path = require('path');
app.use(express.json({ limit: '15mb' }));

// --- Tăng tốc API đọc: nén gzip + cache ngắn (60s) cho dữ liệu báo cáo ---
const __zlib = require('zlib');
const __apiCache = new Map();
const __CACHEABLE = /^\/api\/(revenue|revenue-industries|bills|hours|loss|nhomhang-fresh|product888|mooncake|employees|gifts)(\/|\?|$)/;
app.use((req, res, next) => {
  if (req.method !== 'GET' || !req.path.startsWith('/api/')) return next();
  const key = req.originalUrl;
  const can = __CACHEABLE.test(req.originalUrl);
  const wantGz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (can) {
    const c = __apiCache.get(key);
    if (c && Date.now() - c.t < 60000) {
      res.set('Content-Type', 'application/json; charset=utf-8');
      res.set('Cache-Control', 'no-cache');
      if (wantGz) { res.set('Content-Encoding', 'gzip'); res.set('Vary', 'Accept-Encoding'); return res.end(c.gz); }
      return res.end(c.raw);
    }
  }
  const origSend = res.send.bind(res);
  res.send = function (body) {
    try {
      if (res.statusCode === 200 && (typeof body === 'string' || Buffer.isBuffer(body)) && !res.getHeader('Content-Encoding')) {
        const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        const type = String(res.getHeader('Content-Type') || '');
        if (/json/.test(type) && raw.length > 1024) {
          const gz = __zlib.gzipSync(raw, { level: 6 });
          if (can) { __apiCache.set(key, { t: Date.now(), raw, gz }); if (__apiCache.size > 200) __apiCache.delete(__apiCache.keys().next().value); }
          if (wantGz) { res.set('Content-Encoding', 'gzip'); res.set('Vary', 'Accept-Encoding'); return origSend(gz); }
        } else if (can && /json/.test(type)) {
          __apiCache.set(key, { t: Date.now(), raw, gz: __zlib.gzipSync(raw) });
        }
      }
    } catch (e) {}
    return origSend(body);
  };
  next();
});
const client = new lineBotSdk.Client(lineConfig);
app.use('/tmp', express.static(path.join(__dirname, 'public', 'tmp')));

// ---------- Theo doi xe giao hang ----------
let trackingDrivers = {};
const STORE_LAT = 9.768855;
const STORE_LNG = 105.987309;
let trackingSpeedKmh = 30;
const trackingSpeedPath = path.join(__dirname, 'public', 'tracking-speed.json');
try {
  if (fs.existsSync(trackingSpeedPath)) {
    const s = JSON.parse(fs.readFileSync(trackingSpeedPath, 'utf8'));
    if (typeof s.speedKmh === 'number') trackingSpeedKmh = s.speedKmh;
  }
} catch (e) { console.error('tracking speed load error', e); }

const zlibT = require('zlib');
let __trackCache = null;
app.get('/tracking', (req, res) => {
  try {
    const fp = path.join(__dirname, 'public', 'tracking.html');
    const st = require('fs').statSync(fp);
    if (!__trackCache || __trackCache.m !== st.mtimeMs) {
      const raw = require('fs').readFileSync(fp);
      __trackCache = { m: st.mtimeMs, raw, gz: zlibT.gzipSync(raw, { level: 9 }) };
    }
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      res.set('Content-Encoding', 'gzip');
      return res.send(__trackCache.gz);
    }
    return res.send(__trackCache.raw);
  } catch (e) {
    return res.sendFile(path.join(__dirname, 'public', 'tracking.html'));
  }
});

function slugifyDriver(s) {
  return String(s).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'tai-xe';
}

app.post('/api/tracking/driver', (req, res) => {
  const { name, lat, lng, status, acc, pos } = req.body || {};
  if (!name || typeof lat !== 'number' || typeof lng !== 'number') {
    return res.status(400).json({ error: 'missing fields' });
  }
  trackingDrivers[slugifyDriver(name)] = {
    name, lat, lng, updatedAt: Date.now(),
    status: status === 'delivering' ? 'delivering' : 'online',
    acc: typeof acc === 'number' ? acc : null,
    pos: typeof pos === 'string' ? pos.slice(0, 30) : ''
  };
  res.json({ ok: true });
});

app.delete('/api/tracking/driver/:slug', (req, res) => {
  const d = trackingDrivers[req.params.slug];
  if (d) d.status = 'offline';
  res.json({ ok: true });
});

let STAFF = {};
try { STAFF = JSON.parse(process.env.STAFF_JSON || '{}'); } catch (e) { console.error('STAFF_JSON invalid'); }
app.post('/api/staff/login', (req, res) => {
  const code = String((req.body || {}).code || '').replace(/[^0-9]/g, '');
  const st = STAFF[code];
  if (!st) return res.status(404).json({ ok: false });
  res.json({ ok: true, code, name: st.name, pos: st.pos });
});

const MGR_PIN_HDR = '452130';
app.get('/api/tracking/drivers', (req, res) => {
  if (req.headers['x-mgr-pin'] !== MGR_PIN_HDR) return res.status(403).json({ error: 'forbidden' });
  res.json(Object.values(trackingDrivers));
});

app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Cache-Control', 'no-cache');
  res.set('Service-Worker-Allowed', '/');
  res.send(`
const C = 'bhx-shell-v2';
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title || 'BHX 5152', { body: d.body || '', icon: '/icon.svg', badge: '/icon.svg', tag: d.tag || 'doanhthu', renotify: true, data: { url: '/tracking' } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => { for (const c of cs) { if ('focus' in c) return c.focus(); } return clients.openWindow('/tracking'); }));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.pathname !== '/tracking') return;
  e.respondWith((async () => {
    const c = await caches.open(C);
    try {
      const r = await Promise.race([fetch(e.request), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 4000))]);
      if (r && r.ok) { e.waitUntil(c.put('/tracking', r.clone())); }
      return r;
    } catch (err) {
      const cached = await c.match('/tracking');
      return cached || fetch(e.request);
    }
  })());
});
`);
});

app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json').send(JSON.stringify({
    name: 'BHX 5152 Kế Sách', short_name: 'BHX 5152', start_url: '/tracking', scope: '/',
    display: 'standalone', orientation: 'portrait', background_color: '#14171D', theme_color: '#14171D',
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }]
  }));
});
app.get('/icon.svg', (req, res) => {
  res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFB93B"/><stop offset="1" stop-color="#E0800F"/></linearGradient></defs><rect width="512" height="512" fill="#14171D"/><rect x="36" y="36" width="440" height="440" rx="104" fill="url(#g)"/><g transform="translate(96 120) scale(13)" fill="none" stroke="#1A1400" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5" fill="#FFB93B"/><circle cx="18.5" cy="18.5" r="2.5" fill="#FFB93B"/></g><text x="256" y="446" font-family="Arial,sans-serif" font-size="58" font-weight="800" text-anchor="middle" fill="#1A1400">5152</text></svg>');
});

app.post('/api/tracking/store', (req, res) => {
  const { speedKmh } = req.body || {};
  if (typeof speedKmh === 'number' && speedKmh > 0) {
    trackingSpeedKmh = speedKmh;
    try { fs.writeFileSync(trackingSpeedPath, JSON.stringify({ speedKmh: trackingSpeedKmh })); } catch (e) { console.error('tracking speed save error', e); }
  }
  res.json({ ok: true, lat: STORE_LAT, lng: STORE_LNG, speedKmh: trackingSpeedKmh });
});

app.get('/api/tracking/store', (req, res) => {
  res.json({ lat: STORE_LAT, lng: STORE_LNG, speedKmh: trackingSpeedKmh });
});

// ---------- Khach hang giao hang (luu qua Google Sheet, ben vung khi deploy lai) ----------
const CUSTOMER_SHEET_URL = 'https://script.google.com/macros/s/AKfycbyqNeDQZrIc5c2yqw0K62PEz4Elkyy7n4A5jeKOya2B_alL1M9Ms_ZiqEpR-O-aVzjAyg/exec';
const CUSTOMER_SHEET_KEY = 'kesach2026secret';

app.get('/api/tracking/customers', async (req, res) => {
  try {
    const r = await fetch(CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('customer sheet fetch error', e);
    res.status(500).json({ error: 'sheet fetch failed' });
  }
});

app.get('/api/tracking/customer/:phone', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&phone=' + encodeURIComponent(req.params.phone);
    const r = await fetch(url);
    const data = await r.json();
    if (data && data.error) return res.status(404).json(data);
    res.json(data);
  } catch (e) {
    console.error('customer sheet fetch error', e);
    res.status(500).json({ error: 'sheet fetch failed' });
  }
});

app.post('/api/tracking/customer', async (req, res) => {
  try {
    const body = Object.assign({}, req.body, { key: CUSTOMER_SHEET_KEY });
    const r = await fetch(CUSTOMER_SHEET_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('customer sheet save error', e);
    res.status(500).json({ error: 'sheet save failed' });
  }
});
app.post('/api/tracking/order', async (req, res) => {
  try {
    const body = Object.assign({}, req.body, { key: CUSTOMER_SHEET_KEY, action: 'order_log' });
    const r = await fetch(CUSTOMER_SHEET_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('order log error', e);
    res.status(500).json({ error: 'order log failed' });
  }
});

// ---------- Giao hang v2: luu chi tiet don (tab GiaoHang trong Google Sheet) ----------
app.post('/api/delivery', async (req, res) => {
  try {
    const body = Object.assign({}, req.body, { key: CUSTOMER_SHEET_KEY, action: 'delivery_log' });
    const r = await fetch(CUSTOMER_SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await r.json();
    res.json(out);
    try {
      if (out && out.ok && body.driver) {
        const gio = body.arriveAt || body.time || '';
        const txt = body.driver + ' đã giao xong đơn lúc ' + gio + (Number(body.minutes) > 0 ? ' (mất ' + Number(body.minutes) + ' phút)' : '');
        sendRevenuePush(true, txt, '🛵 Giao hàng xong').catch(e => console.error('push giao hang', e));
      }
    } catch (e2) {}
  } catch (e) {
    console.error('delivery log error', e);
    res.status(500).json({ error: 'delivery log failed' });
  }
});

app.get('/api/delivery/list', async (req, res) => {
  try {
    let url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=delivery_list';
    if (req.query.date) url += '&date=' + encodeURIComponent(req.query.date);
    if (req.query.month) url += '&month=' + encodeURIComponent(req.query.month);
    const r = await fetch(url);
    res.json(await r.json());
  } catch (e) {
    console.error('delivery list error', e);
    res.status(500).json({ error: 'delivery list failed' });
  }
});

app.get('/api/delivery/last/:phone', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=delivery_last&phone=' + encodeURIComponent(req.params.phone);
    const r = await fetch(url);
    res.json(await r.json());
  } catch (e) {
    console.error('delivery last error', e);
    res.status(500).json({ error: 'delivery last failed' });
  }
});

app.get('/api/lunar-today', (req, res) => {
  try {
    const text = lunarCalendar.getTodayLunarText();
    res.json({ text: text });
  } catch (e) {
    console.error('lunar today error', e);
    res.status(500).json({ error: 'lunar today failed' });
  }
});

app.post('/api/visit', async (req, res) => {
  try {
    const now = new Date();
    const vnDate = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: CUSTOMER_SHEET_KEY, action: 'visit_log', date: vnDate })
    });
    res.json({ ok: true });
  } catch (e) {
    console.error('visit log error', e);
    res.status(500).json({ error: 'visit log failed' });
  }
});

app.get('/api/visits', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=visit_stats';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('visit stats fetch error', e);
    res.status(500).json({ error: 'visit stats fetch failed' });
  }
});


// ---------- THONG BAO DOANH THU (Web Push) ----------
let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.error('web-push chua cai'); }
let VAPID_PUBLIC = process.env.VAPID_PUBLIC || '';
let VAPID_PRIVATE = process.env.VAPID_PRIVATE || '';
async function initVapid() {
  try {
    if (!webpush) return;
    if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
      const r = await (await fetch(CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=push_cfg_get')).json();
      if (r && r.pub && r.priv) { VAPID_PUBLIC = r.pub; VAPID_PRIVATE = r.priv; }
      else {
        const k = webpush.generateVAPIDKeys();
        await fetch(CUSTOMER_SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: CUSTOMER_SHEET_KEY, action: 'push_cfg_save', pub: k.publicKey, priv: k.privateKey }) });
        const r2 = await (await fetch(CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=push_cfg_get')).json();
        VAPID_PUBLIC = (r2 && r2.pub) || k.publicKey; VAPID_PRIVATE = (r2 && r2.priv) || k.privateKey;
      }
    }
    webpush.setVapidDetails('mailto:tranchitien270697@gmail.com', VAPID_PUBLIC, VAPID_PRIVATE);
  } catch (e) { console.error('vapid init error', e); }
}
const vapidReady = initVapid();
const PUSH_HOURS = []; // tat gui tu dong theo gio; Claude goi /api/push/revenue-now sau moi lan day doanh thu
function vnNow() { const d = new Date(Date.now() + 7 * 3600 * 1000); return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours(), min: d.getUTCMinutes() }; }
async function pushSubsList() {
  const r = await fetch(CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=push_sub_list');
  const j = await r.json(); return Array.isArray(j) ? j : [];
}
app.get('/api/push/key', async (req, res) => { await vapidReady; res.json({ key: VAPID_PUBLIC }); });
app.post('/api/push/subscribe', async (req, res) => {
  try {
    const sub = req.body && req.body.sub;
    if (!sub || !sub.endpoint) return res.status(400).json({ error: 'bad sub' });
    await fetch(CUSTOMER_SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: CUSTOMER_SHEET_KEY, action: 'push_sub_save', sub }) });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'save failed' }); }
});
async function sendRevenuePush(force, customText, customTitle, onlyLast, customTag) {
  { const q = vnNow(); const mins = q.hour * 60 + q.min; if (mins >= 22 * 60 + 30 || mins < 6 * 60) return { sent: 0, note: 'gio yen lang 22h30-6h' }; }
  await vapidReady;
  if (!webpush || !VAPID_PUBLIC || !VAPID_PRIVATE) return { sent: 0, note: 'chua cau hinh VAPID' };
  const now = vnNow();
  let payload;
  if (customText) payload = JSON.stringify({ title: customTitle || 'BHX 5152 Kế Sách', body: String(customText).slice(0, customTag ? 600 : 200), tag: customTag || (customTitle ? ('t' + Date.now()) : 'test') });
  else {
  const bills = await (await fetch(CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=bill_stats')).json();
  const t = (Array.isArray(bills) ? bills : []).find(b => b.date === now.date);
  if (!t) return { sent: 0, note: 'chua co so hom nay' };
  const vnd = n => Math.round(n).toLocaleString('vi-VN') + 'đ';
  payload = JSON.stringify({ title: 'BHX 5152 Kế Sách · ' + now.hour + 'h', body: 'Doanh thu hôm nay: ' + vnd(t.total) + ' · ' + t.bills + ' bill · TB ' + vnd(t.avg) + '/bill', tag: 'doanhthu' });
  }
  let subs = await pushSubsList(); if (onlyLast && subs.length) subs = [subs[subs.length - 1]]; let sent = 0, gone = [];
  for (const s of subs) {
    try { await webpush.sendNotification(s, payload); sent++; }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) gone.push(s.endpoint); }
  }
  for (const ep of gone) { try { await fetch(CUSTOMER_SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: CUSTOMER_SHEET_KEY, action: 'push_sub_delete', endpoint: ep }) }); } catch (e) {} }
  return { sent, removed: gone.length };
}
app.post('/api/push/revenue-now', async (req, res) => {
  if (!req.body || req.body.key !== CUSTOMER_SHEET_KEY) return res.status(403).json({ error: 'forbidden' });
  try { res.json(await sendRevenuePush(true, req.body.text, req.body.title ? String(req.body.title).slice(0, 80) : undefined, !!req.body.last, req.body.title ? 'doanhthu' : undefined)); } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
// ---------- NHAC VE SINH (lich luu trong Google Sheet tab VeSinh) ----------
async function vesinhText(period) {
  const rows = await (await fetch(CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=vesinh_get')).json();
  const dow = new Date(Date.now() + 7 * 3600 * 1000).getUTCDay();
  const item = (Array.isArray(rows) ? rows : []).find(x => Number(x.dow) === dow);
  if (!item || !item.text) return null;
  const nm = ['Chủ nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'][dow];
  return nm + ': ' + vesinhFullNames(String(item.text)) + (period === 'chieu' ? '. Ai chưa làm nhớ hoàn tất nha!' : '. Mình làm xong trước 21h nha!');
}
// Doi ten goi (Duy, Dung, Bien...) trong lich ve sinh thanh ho ten day du lay tu STAFF_JSON (khong luu ten vao repo)
function vesinhFullNames(text) {
  try {
    const people = [], seen = {};
    Object.values(STAFF || {}).forEach(st => {
      const full = String((st && st.name) || '').trim().replace(/\s+/g, ' ');
      if (full && !seen[full]) { seen[full] = 1; people.push(full); }
    });
    const lastCount = {};
    people.forEach(f => { const l = f.split(' ').pop().toLowerCase(); lastCount[l] = (lastCount[l] || 0) + 1; });
    const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const keep = [];
    people.forEach(full => {
      const t = full.split(' ');
      for (let k = t.length; k >= 1; k--) {
        if (k === 1 && lastCount[t[t.length - 1].toLowerCase()] > 1) break;
        const suf = t.slice(t.length - k).join(' ');
        const re = new RegExp('(?<![\\p{L}])' + esc(suf) + '(?![\\p{L}])', 'giu');
        if (re.test(text)) {
          text = text.replace(re, () => { keep.push(full); return '\u0001' + (keep.length - 1) + '\u0002'; });
        }
      }
    });
    return text.replace(/\u0001(\d+)\u0002/g, (m, i) => keep[+i]);
  } catch (e) { return text; }
}
async function sendVesinh(period, dry) {
  const text = await vesinhText(period);
  if (!text) return { sent: 0, note: 'khong co lich hom nay' };
  if (dry) return { dry: true, text };
  return await sendRevenuePush(true, text, period === 'chieu' ? '🧹 Nhắc lại vệ sinh hôm nay' : '🧹 Vệ sinh hôm nay');
}
app.post('/api/vesinh/send-now', async (req, res) => {
  if (!req.body || req.body.key !== CUSTOMER_SHEET_KEY) return res.status(403).json({ error: 'forbidden' });
  try { res.json(await sendVesinh(req.body.period === 'chieu' ? 'chieu' : 'sang', !!req.body.dry)); } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
let __lastVs = {};
setInterval(async () => {
  const n = vnNow(); let p = null;
  if (n.min <= 25) { if (n.hour === 9) p = 'sang'; else if (n.hour === 15 || n.hour === 19) p = 'chieu'; }
  if (!p) return;
  const k = n.date + '-' + n.hour + '-' + p;
  if (__lastVs[k]) return;
  __lastVs[k] = true;
  try { console.log('nhac ve sinh', k, JSON.stringify(await sendVesinh(p, false))); } catch (e) { console.error('vesinh error', e); }
}, 60 * 1000);
// ---------- CHIA SE MAN HINH ----------
const SCREEN_SHARE_PAGE = "<!doctype html><html lang=\"vi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Chia sẻ màn hình camera</title><style>body{margin:0;background:#111;color:#eee;font-family:sans-serif;text-align:center}button{font-size:18px;padding:12px 22px;margin:10px;border-radius:10px;border:0;background:#16a34a;color:#fff}.s{margin:6px;color:#9ca3af}video{max-width:100%;max-height:70vh;background:#000}</style></head><body><h3>Chia sẻ màn hình camera</h3><div class=\"s\" id=\"st\">Bấm nút, chọn cửa sổ/màn hình đang mở camera.</div><div class=\"s\" id=\"st2\"></div><button id=\"b\">▶ Bắt đầu chia sẻ</button><button id=\"b2\" style=\"display:none\">📡 Phát vùng đã chọn</button><br><div id=\"box\" style=\"position:relative;display:none;touch-action:none;cursor:crosshair;max-width:100%\"><video id=\"v\" muted autoplay playsinline style=\"display:block\"></video><div id=\"sel\" style=\"position:absolute;display:none;border:2px solid #22c55e;background:rgba(34,197,94,.2);pointer-events:none;box-sizing:border-box\"></div></div><script src=\"https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js\"></script><script>function $(i){return document.getElementById(i)}function gc(){var c=null;try{c=localStorage.getItem(\"scr-code\")}catch(e){}if(!c){c=prompt(\"Nhap ma nhan vien\");if(c){try{localStorage.setItem(\"scr-code\",c)}catch(e){}}}return c||\"\"}var ICE={iceServers:[{urls:\"stun:stun.l.google.com:19302\"},{urls:\"turn:openrelay.metered.ca:80\",username:\"openrelayproject\",credential:\"openrelayproject\"},{urls:\"turn:openrelay.metered.ca:443\",username:\"openrelayproject\",credential:\"openrelayproject\"}]};var st=$(\"st\"),st2=$(\"st2\"),box=$(\"box\"),sel=$(\"sel\"),v=$(\"v\"),n=0,busy=false,code=gc(),peer=null,outStream=null,conns=0,hid=null,crop=null,dragging=false,sx=0,sy=0,live=false;try{crop=JSON.parse(localStorage.getItem(\"scr-crop\"))}catch(e){}var oc=document.createElement(\"canvas\"),octx=oc.getContext(\"2d\");function showSel(){if(!crop){sel.style.display=\"none\";return}sel.style.display=\"block\";sel.style.left=crop.x*100+\"%\";sel.style.top=crop.y*100+\"%\";sel.style.width=crop.w*100+\"%\";sel.style.height=crop.h*100+\"%\"}function pt(e){var r=box.getBoundingClientRect();return[Math.min(1,Math.max(0,(e.clientX-r.left)/r.width)),Math.min(1,Math.max(0,(e.clientY-r.top)/r.height))]}box.onpointerdown=function(e){var p=pt(e);sx=p[0];sy=p[1];dragging=true;try{box.setPointerCapture(e.pointerId)}catch(x){}crop={x:sx,y:sy,w:0.001,h:0.001};showSel()};box.onpointermove=function(e){if(!dragging)return;var p=pt(e);crop={x:Math.min(sx,p[0]),y:Math.min(sy,p[1]),w:Math.abs(p[0]-sx),h:Math.abs(p[1]-sy)};showSel()};box.onpointerup=function(){dragging=false;if(crop&&crop.w>0.05&&crop.h>0.05){try{localStorage.setItem(\"scr-crop\",JSON.stringify(crop))}catch(e){}}};function draw(){if(!v.videoWidth||!crop||crop.w<0.05||crop.h<0.05)return;var a=crop.x*v.videoWidth,b=crop.y*v.videoHeight,c=crop.w*v.videoWidth,d=crop.h*v.videoHeight;var w=Math.min(960,Math.round(c)),h=Math.max(2,Math.round(d*w/c));if(oc.width!=w||oc.height!=h){oc.width=w;oc.height=h}octx.drawImage(v,a,b,c,d,0,0,w,h)}function pushJpeg(){if(busy||!live)return;busy=true;oc.toBlob(function(bl){if(!bl){busy=false;return}fetch(\"/api/screen/push\",{method:\"POST\",headers:{\"x-staff-code\":code,\"Content-Type\":\"image/jpeg\"},body:bl}).finally(function(){busy=false}).then(function(r){if(r.status==403){st.textContent=\"Sai mã nhân viên\";try{localStorage.removeItem(\"scr-code\")}catch(e){}}else{n++;st.textContent=\"Đang phát vùng đã chọn (\"+n+\" khung hình dự phòng)\"}}).catch(function(){st.textContent=\"Mất kết nối, đang thử lại...\"})},\"image/jpeg\",0.5)}function startPeer(){try{if(peer)peer.destroy()}catch(e){}peer=new Peer(hid,{config:ICE});peer.on(\"open\",function(){st2.textContent=\"Video trực tiếp: sẵn sàng\"});peer.on(\"call\",function(c){c.answer(outStream);setTimeout(function(){try{c.peerConnection.getSenders().forEach(function(s){if(s.track&&s.track.kind==\"video\"){var p=s.getParameters();if(!p.encodings||!p.encodings.length)p.encodings=[{}];p.encodings[0].maxBitrate=600000;s.setParameters(p)}})}catch(e){}},1500);conns++;c.on(\"close\",function(){conns=Math.max(0,conns-1)});c.on(\"error\",function(){conns=Math.max(0,conns-1)})});peer.on(\"disconnected\",function(){try{peer.reconnect()}catch(e){}});peer.on(\"error\",function(e){st2.textContent=\"Video: \"+e.type+\" (đang thử lại)\";if(e.type==\"unavailable-id\"||e.type==\"network\"||e.type==\"server-error\"||e.type==\"socket-error\")setTimeout(startPeer,10000)})}setInterval(function(){if(peer&&peer.open&&live)st2.textContent=\"Video trực tiếp: \"+conns+\" người đang xem\"},2000);$(\"b\").onclick=async function(){var s;try{s=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:15},audio:false})}catch(e){st.textContent=\"Không chia sẻ được: \"+e.message;return}v.srcObject=s;box.style.display=\"inline-block\";showSel();$(\"b2\").style.display=\"inline-block\";st.textContent=\"Kéo chuột trên hình để khoanh vùng camera, rồi bấm Phát. Chỉ vùng khoanh được gửi đi.\"};$(\"b2\").onclick=async function(){if(!crop||crop.w<0.05||crop.h<0.05){st.textContent=\"Hãy kéo chuột khoanh vùng camera trước\";return}draw();outStream=oc.captureStream(12);live=true;var wk=new Worker(URL.createObjectURL(new Blob([\"setInterval(function(){postMessage(1)},66)\"],{type:\"text/javascript\"})));var t=0;wk.onmessage=function(){draw();t++;if(t%8==0)pushJpeg()};try{var r=await fetch(\"/api/screen/id\",{headers:{\"x-staff-code\":code}});if(r.status==403){st.textContent=\"Sai mã nhân viên\";try{localStorage.removeItem(\"scr-code\")}catch(e){}return}hid=(await r.json()).id;startPeer()}catch(e){st2.textContent=\"Video: lỗi \"+e.message}st.textContent=\"Đang phát vùng đã chọn. Muốn đổi vùng thì kéo chuột khoanh lại.\";$(\"b2\").style.display=\"none\"};</script></body></html>";
const SCREEN_VIEW_PAGE = "<!doctype html><html lang=\"vi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Camera cửa hàng (trực tiếp)</title><style>body{margin:0;background:#111;color:#eee;font-family:sans-serif;text-align:center}button{font-size:18px;padding:12px 22px;margin:10px;border-radius:10px;border:0;background:#16a34a;color:#fff}.s{margin:6px;color:#9ca3af}video,img{display:block;margin:0 auto;width:100%;max-width:1280px;max-height:88vh;object-fit:contain;background:#000}</style></head><body><h3>Camera cửa hàng (trực tiếp)</h3><div class=\"s\" id=\"st\">Đang tải...</div><video id=\"vd\" muted autoplay playsinline style=\"display:none\"></video><img id=\"i\"><script src=\"https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js\"></script><script>function gc(){var c=null;try{c=localStorage.getItem(\"scr-code\")}catch(e){}if(!c){c=prompt(\"Nhap ma nhan vien\");if(c){try{localStorage.setItem(\"scr-code\",c)}catch(e){}}}return c||\"\"}var ICE={iceServers:[{urls:\"stun:stun.l.google.com:19302\"},{urls:\"turn:openrelay.metered.ca:80\",username:\"openrelayproject\",credential:\"openrelayproject\"},{urls:\"turn:openrelay.metered.ca:443\",username:\"openrelayproject\",credential:\"openrelayproject\"}]};var code=gc(),st=document.getElementById(\"st\"),im=document.getElementById(\"i\"),vd=document.getElementById(\"vd\"),peer=null;async function tick(){if(vd.style.display==\"block\"){setTimeout(tick,1500);return}try{var r=await fetch(\"/api/screen/frame\",{headers:{\"x-staff-code\":code}});if(r.status==403){st.textContent=\"Sai mã nhân viên\";try{localStorage.removeItem(\"scr-code\")}catch(e){}return}if(r.status==404){st.textContent=\"Chưa có hình. Quản lý chưa bật chia sẻ.\"}else{var age=+r.headers.get(\"x-age\")||0;var b=await r.blob();var o=im.src;im.src=URL.createObjectURL(b);if(o)URL.revokeObjectURL(o);st.textContent=age>15?\"Mất tín hiệu (\"+age+\" giây trước)\":\"Trực tiếp\"}}catch(e){st.textContent=\"Lỗi mạng\"}setTimeout(tick,500)}function back(){vd.style.display=\"none\";im.style.display=\"\";try{if(peer)peer.destroy()}catch(e){}peer=null;setTimeout(rtc,4000)}async function rtc(){try{var r=await fetch(\"/api/screen/id\",{headers:{\"x-staff-code\":code}});if(!r.ok){setTimeout(rtc,8000);return}var id=(await r.json()).id;peer=new Peer({config:ICE});peer.on(\"open\",function(){var cv=document.createElement(\"canvas\");cv.width=16;cv.height=16;cv.getContext(\"2d\").fillRect(0,0,16,16);var call=peer.call(id,cv.captureStream(1));call.on(\"stream\",function(s){vd.srcObject=s;vd.style.display=\"block\";im.style.display=\"none\";var p=vd.play();if(p&&p.catch)p.catch(function(){});st.textContent=\"Trực tiếp (video mượt)\"});call.on(\"close\",back);call.on(\"error\",back)});peer.on(\"error\",function(){back()})}catch(e){setTimeout(rtc,8000)}}tick();</script></body></html>";
let __scrFrame = null, __scrTs = 0;
const SCREEN_PEER_ID = "bhx" + require("crypto").createHash("sha256").update("scr" + String(process.env.STAFF_JSON || "x")).digest("hex").slice(0, 20);
app.get("/api/screen/id", camAuth, (req, res) => res.json({ id: SCREEN_PEER_ID }));
app.get("/chia-se", (req, res) => res.type("html").send(SCREEN_SHARE_PAGE));
app.get("/man-hinh", (req, res) => res.type("html").send(SCREEN_VIEW_PAGE));
app.post("/api/screen/push", camAuth, (req, res) => {
  const chunks = []; let size = 0;
  req.on("data", d => { size += d.length; if (size > 3000000) { req.destroy(); return; } chunks.push(d); });
  req.on("end", () => { if (size > 0 && size <= 3000000) { __scrFrame = Buffer.concat(chunks); __scrTs = Date.now(); } res.json({ ok: true }); });
});
app.get("/api/screen/frame", camAuth, (req, res) => {
  if (!__scrFrame) return res.status(404).json({ error: "none" });
  res.set("x-age", String(Math.round((Date.now() - __scrTs) / 1000)));
  res.set("Cache-Control", "no-store");
  res.type("image/jpeg").send(__scrFrame);
});
// ---------- CAMERA (Imou) cho nhan vien ----------
const CAMERA_PAGE = "<!doctype html><html lang=\"vi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Camera 5152</title>\n<style>body{margin:0;background:#14171D;color:#eee;font-family:system-ui,sans-serif}h1{font-size:18px;padding:14px 16px;margin:0}.cam{margin:12px 16px;background:#1f242d;border-radius:14px;overflow:hidden}.cam h2{font-size:15px;margin:0;padding:10px 14px}.box{background:#000;aspect-ratio:16/9;display:flex;align-items:center;justify-content:center}.box video,.box img{width:100%;height:100%;object-fit:contain;display:block}.row{display:flex;gap:8px;padding:10px 14px}button{border:0;border-radius:18px;padding:9px 14px;font-weight:700;background:#FFB93B;color:#1A1400}.msg{padding:0 14px 10px;font-size:12px;color:#9aa4b2}#login{padding:20px 16px}input{padding:10px;border-radius:10px;border:0;font-size:16px;width:160px}</style></head><body>\n<h1>📹 Camera siêu thị 5152</h1>\n<div id=\"login\" style=\"display:none\">Nhập mã nhân viên: <input id=\"code\" inputmode=\"numeric\"> <button id=\"go\">Vào</button><div class=\"msg\" id=\"lmsg\"></div></div>\n<div id=\"list\"></div>\n<script src=\"https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.13/hls.min.js\"></script>\n<script>\nvar CAMS=[['fresh','Fresh'],['thu ngan','Thu ngân'],['fmcg','FMCG']];\nvar timers={};\nfunction code(){try{return localStorage.getItem('cam-code')||'';}catch(e){return '';}}\nfunction showLogin(m){document.getElementById('login').style.display='block';document.getElementById('list').innerHTML='';document.getElementById('lmsg').textContent=m||'';}\nasync function api(p){var r=await fetch(p,{headers:{'x-staff-code':code()}});if(r.status===403){try{localStorage.removeItem('cam-code');}catch(e){}showLogin('Mã chưa đúng, thử lại.');throw new Error('403');}return r.json();}\ndocument.getElementById('go').onclick=function(){var c=document.getElementById('code').value.replace(/\\D/g,'');if(!c)return;try{localStorage.setItem('cam-code',c);}catch(e){}location.reload();};\nfunction snap(n,box,msg){\n  if(timers[n])clearInterval(timers[n]);\n  async function one(){try{var j=await api('/api/camera/'+encodeURIComponent(n)+'/snap');if(j.url){box.innerHTML='<img src=\"'+j.url+'\">';msg.textContent='Ảnh tự làm mới 20 giây/lần · '+new Date().toLocaleTimeString('vi-VN');}else{msg.textContent='Chưa lấy được ảnh.';}}catch(e){}}\n  one();timers[n]=setInterval(one,20000);\n}\nasync function live(n,box,msg){\n  if(timers[n]){clearInterval(timers[n]);timers[n]=null;}\n  msg.textContent='Đang mở video...';\n  try{\n    var j=await api('/api/camera/'+encodeURIComponent(n)+'/live');\n    if(!j.hls)throw new Error('no hls');\n    box.innerHTML='<video playsinline autoplay muted controls></video>';\n    var v=box.firstChild;\n    if(v.canPlayType('application/vnd.apple.mpegurl')){v.src=j.hls;}\n    else if(window.Hls&&Hls.isSupported()){var h=new Hls();h.loadSource(j.hls);h.attachMedia(v);h.on(Hls.Events.ERROR,function(e,d){if(d.fatal){msg.textContent='Video bị ngắt, chuyển sang ảnh.';snap(n,box,msg);}});}\n    else throw new Error('no player');\n    msg.textContent='Đang xem trực tiếp';\n  }catch(e){if(String(e.message)==='403')return;msg.textContent='Không mở được video trực tiếp, hiện ảnh chụp.';snap(n,box,msg);}\n}\nfunction build(){\n  var list=document.getElementById('list');list.innerHTML='';\n  CAMS.forEach(function(c){\n    var d=document.createElement('div');d.className='cam';\n    d.innerHTML='<h2>'+c[1]+'</h2><div class=\"box\"></div><div class=\"row\"><button class=\"bl\">▶ Xem trực tiếp</button><button class=\"bs\">🖼 Ảnh mới</button></div><div class=\"msg\"></div>';\n    var box=d.querySelector('.box'),msg=d.querySelector('.msg');\n    d.querySelector('.bl').onclick=function(){live(c[0],box,msg);};\n    d.querySelector('.bs').onclick=function(){snap(c[0],box,msg);};\n    list.appendChild(d);snap(c[0],box,msg);\n  });\n}\nif(!code())showLogin('');else build();\n</script></body></html>";
function camAuth(req, res, next) {
  const c = String(req.headers['x-staff-code'] || '').replace(/[^0-9]/g, '');
  if (!c || !STAFF[c]) return res.status(403).json({ error: 'forbidden' });
  next();
}
function camId(req) { return config.IMOU_CAMERAS[String(req.params.name || '').toLowerCase()]; }
app.get('/cameras', (req, res) => res.type('html').send(CAMERA_PAGE));
app.get('/api/camera/:name/snap', camAuth, async (req, res) => {
  try { const id = camId(req); if (!id) return res.status(404).json({ error: 'no camera' }); res.json({ url: await imouClient.getSnapshotUrl(id, '0') }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.get('/api/camera/:name/live', camAuth, async (req, res) => {
  try { const id = camId(req); if (!id) return res.status(404).json({ error: 'no camera' }); res.json({ hls: await imouClient.getLiveUrl(id, '0') }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

let __lastPushKey = '';
setInterval(async () => {
  const n = vnNow(); const k = n.date + '-' + n.hour;
  if (n.min > 20 || !PUSH_HOURS.includes(n.hour) || __lastPushKey === k) return;
  __lastPushKey = k;
  try { console.log('push doanh thu', k, JSON.stringify(await sendRevenuePush(false))); } catch (e) { console.error('push error', e); }
}, 60 * 1000);

app.get('/api/bills', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=bill_stats';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('bill stats fetch error', e);
    res.status(500).json({ error: 'bill stats fetch failed' });
  }
});

app.get('/api/loss', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=loss_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('loss list fetch error', e);
    res.status(500).json({ error: 'loss list fetch failed' });
  }
});

app.get('/api/nhomhang-fresh', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=nhomhang_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('nhomhang list fetch error', e);
    res.status(500).json({ error: 'fetch failed' });
  }
});

app.get('/api/mooncake', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=mooncake_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('mooncake list fetch error', e);
    res.status(500).json({ error: 'fetch failed' });
  }
});

app.get('/api/gifts', (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache');
    res.type('json').send(fs.readFileSync(path.join(__dirname, 'public', 'gifts.json'), 'utf8'));
  } catch (e) { res.json({ updated: '', days: [] }); }
});

app.get('/api/ton-kho', (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache');
    res.type('json').send(fs.readFileSync(path.join(__dirname, 'public', 'ton-kho.json'), 'utf8'));
  } catch (e) { res.json({ updated: '', items: [], neg: [] }); }
});

app.get('/api/don-online', (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache');
    res.type('json').send(fs.readFileSync(path.join(__dirname, 'public', 'don-online.json'), 'utf8'));
  } catch (e) { res.json({ updated: '', label: '', orders: [] }); }
});

// ---------- CANH BAO DON ONLINE SAP DEN GIO GIAO (tu dong, kiem tra moi phut) ----------
let __donOnlineAlerted = {};
setInterval(async () => {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'public', 'don-online.json'), 'utf8');
    const data = JSON.parse(raw);
    const orders = Array.isArray(data.orders) ? data.orders : [];
    const now = Date.now();
    const today = vnNow().date;
    for (const k of Object.keys(__donOnlineAlerted)) { if (!k.startsWith(today + '_')) delete __donOnlineAlerted[k]; }
    for (const o of orders) {
      if (o.done || !o.hengiao || !o.chungtu) continue;
      const hengiaoMs = new Date(o.hengiao).getTime();
      if (!hengiaoMs) continue;
      const diffMin = (hengiaoMs - now) / 60000;
      const stage = diffMin < 0 ? 0 : (diffMin <= 30 ? 30 : (diffMin <= 60 ? 60 : (diffMin <= 120 ? 120 : -1)));
      const key = today + '_' + o.chungtu + '_' + stage;
      if (stage >= 0 && diffMin > -600 && !__donOnlineAlerted[key]) {
        for (const s2 of [120, 60, 30, 0]) { if (s2 >= stage) __donOnlineAlerted[today + '_' + o.chungtu + '_' + s2] = true; }
        const vnd = n => Math.round(n).toLocaleString('vi-VN') + 'đ';
        const label = diffMin < 0 ? ('trễ hẹn ' + Math.round(-diffMin) + ' phút') : ('còn ' + Math.round(diffMin) + ' phút tới hẹn giao');
        const txt = 'Đơn ' + o.chungtu + ' (' + (o.hinhthuc || '') + ', ' + vnd(o.tien || 0) + ') ' + label + ' - xử lý ngay nha!';
        sendRevenuePush(true, txt, '⏰ Đơn online sắp đến giờ giao').catch(e => console.error('push don-online', e));
      }
    }
  } catch (e) {}
}, 60 * 1000);

app.get('/api/product888', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=product888_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('product888 list fetch error', e);
    res.status(500).json({ error: 'fetch failed' });
  }
});

app.get('/api/product-natafood', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=product_natafood_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('product natafood list fetch error', e);
    res.status(500).json({ error: 'fetch failed' });
  }
});

app.get('/api/mooncake-stock', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=mooncake_stock_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('mooncake stock list fetch error', e);
    res.status(500).json({ error: 'fetch failed' });
  }
});

app.get('/api/revenue-industries', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=revenue_industries_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('revenue industries fetch error', e);
    res.status(500).json({ error: 'fetch failed' });
  }
});

app.get('/api/today-info', (req, res) => {
  try {
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const dayNames = ['Chủ Nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
    const dayLabel = dayNames[now.getDay()];
    const dd = String(now.getDate()).padStart(2, '0');
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const yyyy = now.getFullYear();
    const solarText = dayLabel + ', ' + dd + '/' + mm + '/' + yyyy;
    let lunarText = '';
    try { lunarText = lunarCalendar.getTodayLunarText(); } catch (e) { lunarText = ''; }
    res.json({ solarText, lunarText });
  } catch (e) {
    console.error('today-info error', e);
    res.status(500).json({ error: 'today-info failed' });
  }
});

app.get('/api/tracking/orders/today', async (req, res) => {
  try {
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const today = yyyy + '-' + mm + '-' + dd;
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=orders_today&date=' + today;
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('orders today fetch error', e);
    res.status(500).json({ error: 'orders today fetch failed' });
  }
});


app.delete('/api/tracking/customer/:phone', async (req, res) => {
  try {
    const body = { key: CUSTOMER_SHEET_KEY, action: 'delete', phone: req.params.phone };
    const r = await fetch(CUSTOMER_SHEET_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('customer sheet delete error', e);
    res.status(500).json({ error: 'sheet delete failed' });
  }
});

app.get('/api/hours', async (req, res) => {
  try {
    const month = req.query.month || '';
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=hours_list' + (month ? '&month=' + encodeURIComponent(month) : '');
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('hours fetch error', e);
    res.status(500).json({ error: 'hours fetch failed' });
  }
});

app.get('/api/revenue', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=revenue_list';
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('revenue list fetch error', e);
    res.status(500).json({ error: 'revenue fetch failed' });
  }
});

app.get('/api/revenue/:date', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=revenue_detail&date=' + encodeURIComponent(req.params.date);
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('revenue detail fetch error', e);
    res.status(500).json({ error: 'revenue detail fetch failed' });
  }
});

app.get('/api/revenue/:date/products', async (req, res) => {
  try {
    const url = CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=revenue_products&date=' + encodeURIComponent(req.params.date);
    const r = await fetch(url);
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('revenue products fetch error', e);
    res.status(500).json({ error: 'revenue products fetch failed' });
  }
});

app.get('/api/employees', async (req, res) => {
  try {
    const r = await fetch(CUSTOMER_SHEET_URL + '?key=' + CUSTOMER_SHEET_KEY + '&action=employee_list');
    const data = await r.json();
    res.json(data);
  } catch (e) {
    console.error('employee list fetch error', e);
    res.status(500).json({ error: 'employee fetch failed' });
  }
});

app.get('/', (req, res) => res.send('LINE report bot is running'));

app.all('/push/revenue', express.json(), async (req, res) => {
  // POST: nhan key + du lieu trong body JSON (khong dat khoa tren URL). GET van dung duoc nhu cu.
  const q = Object.assign({}, req.method === 'POST' ? (req.body || {}) : req.query);
  ['industries', 'extra'].forEach(function (k) { if (q[k] !== undefined && typeof q[k] !== 'string') q[k] = JSON.stringify(q[k]); });
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).send('Method Not Allowed');
        try {
                  if (q.key !== config.CRON_SECRET) {
                              return res.status(403).send('Forbidden');
                  }
                  const storeLabel = q.store || '5152-Kế Sách';
                  const todayTotal = parseFloat(q.todayTotal) || 0;
                  const yesterdayTotal = parseFloat(q.yesterdayTotal) || 0;
                  const monthTotal = q.monthTotal !== undefined ? parseFloat(q.monthTotal) : undefined;
                  let industries = [];
                  try {
                              industries = JSON.parse(q.industries || '[]');
                  } catch (parseErr) {
                              console.error('Industries parse error:', parseErr);
                  }
                  let extraLines = [];
      try { extraLines = JSON.parse(q.extra || '[]'); } catch (extraErr) { extraLines = []; }
      const revenueMsg = flexBuilder.buildRevenueDetailFlexMessage(storeLabel, todayTotal, yesterdayTotal, industries, monthTotal, extraLines);
                  await client.pushMessage(config.TARGET_GROUP_ID, flexBuilder.wrapWithPromo(revenueMsg));
                  res.send('Sent revenue detail card');
        } catch (err) {
                  console.error('Push revenue error:', err);
                  res.status(500).send('Error sending revenue card');
        }
});

app.post('/push/image', async (req, res) => {
try {
if (req.query.key !== config.CRON_SECRET) {
return res.status(403).send('Forbidden');
}
const imageBase64 = req.body.imageBase64;
const filename = 'report_' + Date.now() + '.png';
if (!imageBase64) {
return res.status(400).send('Missing imageBase64');
}
const dir = path.join(__dirname, 'public', 'tmp');
fs.mkdirSync(dir, { recursive: true });
const filePath = path.join(dir, filename);
fs.writeFileSync(filePath, Buffer.from(imageBase64, 'base64'));
const publicUrl = 'https://' + req.get('host') + '/tmp/' + filename;
const imageMsg = { type: 'image', originalContentUrl: publicUrl, previewImageUrl: publicUrl };
await client.pushMessage(config.TARGET_GROUP_ID, imageMsg);
res.send('Sent image: ' + publicUrl);
} catch (err) {
console.error('Push image error:', err);
res.status(500).send('Error sending image: ' + err.message);
}
});

app.get('/camera/:name', async (req, res) => {
        try {
                  if (req.query.key !== config.CRON_SECRET) {
                              return res.status(403).send('Forbidden');
                  }
                  const camName = req.params.name.toLowerCase();
                  const deviceId = config.IMOU_CAMERAS[camName];
                  if (!deviceId) {
                              return res.status(404).send('Camera not found: ' + camName);
                  }
                  const snapUrl = await imouClient.getSnapshotUrl(deviceId, '0');
                  const imageMsg = { type: 'image', originalContentUrl: snapUrl, previewImageUrl: snapUrl };
                  await client.pushMessage(config.TARGET_GROUP_ID, imageMsg);
                  res.send('Sent camera snapshot: ' + camName + ' -> ' + snapUrl);
        } catch (err) {
                  console.error('Camera push error:', err);
                  res.status(500).send('Error sending camera snapshot: ' + err.message);
        }
});

app.get('/cron/:id', async (req, res) => {
        try {
                  if (req.query.key !== config.CRON_SECRET) {
                              return res.status(403).send('Forbidden');
                  }

          if (req.params.id === 'morning') {
const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
const dow = now.getDay();
const people = config.CLEANING_SCHEDULE[dow] || [];
const dayLabel = config.DAY_LABELS[dow];
let weatherText = 'Khong lay duoc du lieu thoi tiet';
try {
const wRes = await fetch('https://wttr.in/' + config.WEATHER_LOCATION + '?format=3&m&lang=vi');
weatherText = (await wRes.text()).trim(); const wColonIdx = weatherText.indexOf(':'); if (wColonIdx > -1) { weatherText = 'Sóc Trăng:' + weatherText.slice(wColonIdx + 1); }
} catch (weatherErr) {
console.error('Weather fetch error:', weatherErr);
}
const lunarText = lunarCalendar.getTodayLunarText();
const solarText = dayLabel + ', ngày ' + now.getDate() + ' tháng ' + (now.getMonth() + 1) + ' năm ' + now.getFullYear();
const quote = config.LIFE_QUOTES[Math.floor(Math.random() * config.LIFE_QUOTES.length)];
const holidayText = lunarCalendar.getTodayHoliday();
const greetingText = config.SCHEDULED_MESSAGES['1'];
const morningMsg = flexBuilder.buildMorningCombinedFlexMessage(greetingText, weatherText, solarText, lunarText, quote, holidayText, dayLabel, people);
await client.pushMessage(config.TARGET_GROUP_ID, flexBuilder.wrapWithPromo(morningMsg));
return res.send('Sent morning combined card');
}

if (req.params.id === 'morning2') {
const text2 = 'Xin chào ngày mới Anh Chị !\n\nCác công việc sáng nay cần hoàn tất trước 9h\n\n1. Nhập Aba\n2. Nhập Fresh\n3. Kiểm Date/Kiểm Kê/Tem giá /Bắn kệ\n\nTất cả công việc vui lòng có ảnh chụp màn hình và tạo Album báo cáo đầy đủ (Cân Aba,....)\n\nChúc Anh chị làm việc vui vẻ ! Cảm ơn Anh Chị !';
const msg2 = flexBuilder.buildReminderFlexMessage(text2);
await client.pushMessage(config.TARGET_GROUP_ID, flexBuilder.wrapWithPromo(msg2));
return res.send('Sent morning2 combined message');
}

if (req.params.id === 'midday') {
const text45 = 'Xin chào Anh Chị, Anh Chị cần hoàn tất các công việc sau:\n\n1. Báo cáo Hình ảnh chất lượng Fresh nhóm 5152- Kế Sách\n(Nhóm Zalo siêu thị cũng gần gửi hình Fresh-Các khuyến mãi đến với Khách Hàng)\n2. Báo cáo Fresh nhóm KV\n3. Báo cáo Thu Ngân nhóm KV\n\nCảm Ơn Anh Chị đã hoàn tất !';
const msg45 = flexBuilder.buildReminderFlexMessage(text45);
await client.pushMessage(config.TARGET_GROUP_ID, flexBuilder.wrapWithPromo(msg45));
return res.send('Sent midday combined message');
}

if (req.params.id === '9') {
                      let weatherText9 = 'Không lấy được dữ liệu thời tiết';
                      try {
                                    const wRes9 = await fetch('https://wttr.in/' + config.WEATHER_LOCATION + '?format=3&m&lang=vi');
                                    weatherText9 = (await wRes9.text()).trim();
                      } catch (weatherErr9) {
                                    console.error('Weather fetch error:', weatherErr9);
                      }
                      const tip = config.BUDDHIST_QUOTES[Math.floor(Math.random() * config.BUDDHIST_QUOTES.length)];
                      const goodnightMsg = flexBuilder.buildGoodnightFlexMessage(weatherText9, tip);
                      await client.pushMessage(config.TARGET_GROUP_ID, flexBuilder.wrapWithPromo(goodnightMsg));
                      return res.send('Sent goodnight card');
          }
                  if (req.params.id === '6') {
const now6 = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
const dow6 = now6.getDay();
const people6 = config.CLEANING_SCHEDULE[dow6] || [];
const dayLabel6 = config.DAY_LABELS[dow6];
const text6 = 'Xin chào Anh Chị, Anh Chị cần hoàn tất các công việc sau:\n\n1. Báo cáo Hình ảnh chất lượng Fresh nhóm 5152- Kế Sách\n(Nhóm Zalo siêu thị cũng gần gửi hình Fresh-Các khuyến mãi đến với Khách Hàng)\n2. Anh Chị đã hoàn tất Úp phiếu nộp tiền và hoàn tất báo cáo nhóm KT-KV chưa ?\n\nCảm Ơn Anh Chị đã hoàn tất !';
const msg6 = flexBuilder.buildReminderWithCleaningFlexMessage(text6, dayLabel6, people6);
await client.pushMessage(config.TARGET_GROUP_ID, flexBuilder.wrapWithPromo(msg6));
return res.send('Sent id 6 with cleaning reminder');
}

const text = config.SCHEDULED_MESSAGES[req.params.id];
                  if (!text) {
                              return res.status(404).send('No message for id ' + req.params.id);
                  }
                  const reminderMsg = flexBuilder.buildReminderFlexMessage(text);
                  await client.pushMessage(config.TARGET_GROUP_ID, flexBuilder.wrapWithPromo(reminderMsg));
                  res.send('Sent message ' + req.params.id);
        } catch (err) {
                  console.error('Cron error:', err);
                  res.status(500).send('Error sending message');
        }
});

app.post('/webhook', lineBotSdk.middleware(lineConfig), async (req, res) => {
        try {
                  const events = req.body.events || [];
                  await Promise.all(events.map(handleEvent));
                  res.status(200).end();
        } catch (err) {
                  console.error('Webhook error:', err);
                  res.status(500).end();
        }
});

async function handleEvent(event) {
        console.log('DEBUG source:', JSON.stringify(event.source));
        if (event.type === 'message' && event.message.type === 'text') {
                  const rawText = (event.message.text || '').trim();
                  const lowerText = rawText.toLowerCase();
                  if (lowerText.startsWith('camera ') || lowerText.startsWith('cam ')) {
                              const camName = lowerText.replace(/^camera\s+|^cam\s+/, '').trim();
                              const deviceId = config.IMOU_CAMERAS[camName];
                              if (!deviceId) {
                                            return client.replyMessage(event.replyToken, {
                                                            type: 'text',
                                                            text: 'Không tìm thấy camera "' + camName + '". Các camera: ' + Object.keys(config.IMOU_CAMERAS).join(', '),
                                            });
                              }
                              try {
                                            const snapUrl = await imouClient.getSnapshotUrl(deviceId, '0');
                                            return client.replyMessage(event.replyToken, {
                                                            type: 'image',
                                                            originalContentUrl: snapUrl,
                                                            previewImageUrl: snapUrl,
                                            });
                              } catch (camErr) {
                                            console.error('Camera snapshot error:', camErr);
                                            return client.replyMessage(event.replyToken, {
                                                            type: 'text',
                                                            text: 'Không lấy được ảnh camera, vui lòng thử lại sau.',
                                            });
                              }
                  }
        }
        return null;}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server listening on port ' + PORT));


app.post('/api/don-online', (req, res) => {
  if (!req.body || req.body.key !== CUSTOMER_SHEET_KEY) return res.status(403).json({ error: 'forbidden' });
  try {
    const b = req.body;
    if (!Array.isArray(b.orders)) return res.status(400).json({ error: 'bad orders' });
    try {
      let prev = null;
      try { prev = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'don-online.json'), 'utf8')); } catch (e0) {}
      const pt = prev && prev.updated ? Date.parse(prev.updated) : NaN;
      if (prev && Array.isArray(prev.orders) && !isNaN(pt) && Date.now() - pt < 3 * 3600 * 1000) {
        const pm = {};
        prev.orders.forEach(function (p) { pm[p.chungtu] = p; });
        const hh = function (x) { const d = new Date(new Date(x).getTime() + 25200000); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' ' + String(d.getUTCDate()).padStart(2, '0') + '/' + String(d.getUTCMonth() + 1).padStart(2, '0'); };
        const msgs = [];
        b.orders.forEach(function (o) {
          const p = pm[o.chungtu]; if (!p) return;
          const id = String(o.chungtu).slice(-6);
          if (p.hengiao !== o.hengiao) msgs.push('Đơn ' + id + ' đổi giờ hẹn giao: ' + hh(p.hengiao) + ' → ' + hh(o.hengiao));
          if (/h[uủ]y/i.test(String(o.trangthai || '').normalize('NFC')) && !/h[uủ]y/i.test(String(p.trangthai || '').normalize('NFC'))) msgs.push('🚫 Đơn ' + id + ' bị HỦY (hẹn giao ' + hh(o.hengiao) + ', ' + (o.tien || 0) + 'đ)');
            else if (!p.done && o.done) { /* hoàn tất bình thường: không báo */ }
          else if (p.trangthai !== o.trangthai) msgs.push('Đơn ' + id + ' đổi trạng thái: ' + (p.trangthai || '?') + ' → ' + (o.trangthai || '?'));
          if (p.thieu !== o.thieu) msgs.push('Đơn ' + id + (o.thieu ? ' bị thiếu hàng' : ' đã đủ hàng'));
        });
        if (msgs.length) sendRevenuePush(true, msgs.slice(0, 4).join('\n') + (msgs.length > 4 ? '\n... và ' + (msgs.length - 4) + ' thay đổi nữa' : ''), '🔔 Đơn online có thay đổi');
      }
    } catch (e1) { console.error('don-online diff', e1); }
    fs.writeFileSync(path.join(__dirname, 'public', 'don-online.json'), JSON.stringify({ updated: b.updated || '', label: b.label || '', orders: b.orders }), 'utf8');
    __kvSave('don-online', { updated: b.updated || '', label: b.label || '', orders: b.orders }); res.json({ ok: true, n: b.orders.length });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});


// ---------- BAO NGAY KHI CO DON ONLINE MOI ----------
const __donSeen = { day: '', ids: new Set() };
setInterval(() => {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'don-online.json'), 'utf8'));
    const orders = Array.isArray(data.orders) ? data.orders : [];
    const today = vnNow().date;
    if (__donSeen.day !== today) { __donSeen.day = today; __donSeen.ids = new Set(); }
    for (const o of orders) {
      if (!o.chungtu || __donSeen.ids.has(o.chungtu)) continue;
      __donSeen.ids.add(o.chungtu);
      const t = o.tao ? new Date(o.tao).getTime() : 0;
      if (o.done || !t || Date.now() - t > 90 * 60000) continue;
      const txt = 'Đơn ' + String(o.chungtu).slice(-6) + ' (' + (o.hinhthuc || '') + ', ' + Math.round(o.tien || 0).toLocaleString('vi-VN') + 'đ) hẹn giao ' + (o.hengiaoLabel || '') + ' - soạn hàng nha!';
      sendRevenuePush(true, txt, '🛒 Có đơn online mới').catch(e => console.error('push don moi', e));
    }
  } catch (e) {}
}, 20 * 1000);


// ===== Công việc ST (POS 939 + 469) =====
const __cvFile = path.join(__dirname, 'public', 'cong-viec.json');
function __vnNow() { return new Date(Date.now() + 25200000); }
app.get('/api/cong-viec', (req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(__cvFile, 'utf8'))); } catch (e) { res.json({}); }
});
app.post('/api/cong-viec', (req, res) => {
  if (!req.body || req.body.key !== CUSTOMER_SHEET_KEY) return res.status(403).json({ error: 'forbidden' });
  try {
    const b = req.body;
    if (!Array.isArray(b.tasks)) return res.status(400).json({ error: 'bad tasks' });
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(__cvFile, 'utf8')); } catch (e0) {}
    const today = __vnNow().toISOString().slice(0, 10);
    if (prev && prev.date === today && b.date === today && Array.isArray(prev.tasks)) {
      const seen = {};
      prev.tasks.forEach(function (p) { seen[String(p.id)] = true; });
      const fresh = b.tasks.filter(function (o) { return !seen[String(o.id)]; });
      if (fresh.length) {
        sendRevenuePush(true, fresh.slice(0, 4).map(function (o) { return 'Việc mới: ' + o.name; }).join('\n') + (fresh.length > 4 ? '\n... và ' + (fresh.length - 4) + ' việc nữa' : ''), '📋 Có công việc mới');
      }
    }
    fs.writeFileSync(__cvFile, JSON.stringify({ date: b.date || today, updated: b.updated || '', label: b.label || '', tasks: b.tasks, gsd: b.gsd || {} }), 'utf8');
    __kvSave('cong-viec', { date: b.date || today, updated: b.updated || '', label: b.label || '', tasks: b.tasks, gsd: b.gsd || {} }); res.json({ ok: true, n: b.tasks.length });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
// Nhắc việc chưa xong: 11h, 15h, 19h, 21h (giờ VN), mỗi mốc 1 lần/ngày
const __cvRemind = {};
setInterval(function () {
  try {
    const n = __vnNow(); const day = n.toISOString().slice(0, 10); const h = n.getUTCHours(); const m = n.getUTCMinutes();
    if ([11, 15, 19, 21].indexOf(h) < 0 || m > 5) return;
    const k = day + '_' + h; if (__cvRemind[k]) return;
    const d = JSON.parse(fs.readFileSync(__cvFile, 'utf8'));
    if (d.date !== day || !Array.isArray(d.tasks)) return;
    const left = d.tasks.filter(function (o) { return o.pct < 100; });
    __cvRemind[k] = true;
    if (!left.length) return;
    sendRevenuePush(true, 'Còn ' + left.length + ' việc chưa xong: ' + left.slice(0, 4).map(function (o) { return o.name + ' (' + o.pct + '%)'; }).join(', '), '⏰ Nhắc công việc trong ngày');
  } catch (e) {}
}, 60000);


function __kvSave(name, data) {
  try { fetch(CUSTOMER_SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: CUSTOMER_SHEET_KEY, action: 'kv_save', name: name, data: data }) }).catch(function () {}); } catch (e) {}
}
async function __kvLoad(name) {
  try {
    const r = await fetch(CUSTOMER_SHEET_URL + (String(CUSTOMER_SHEET_URL).indexOf('?') >= 0 ? '&' : '?') + 'action=kv_get&key=' + encodeURIComponent(CUSTOMER_SHEET_KEY) + '&name=' + encodeURIComponent(name));
    return await r.json();
  } catch (e) { return null; }
}
setTimeout(async function () {
  try {
    const cv = await __kvLoad('cong-viec');
    if (cv && Array.isArray(cv.tasks)) {
      let cur = null; try { cur = JSON.parse(fs.readFileSync(__cvFile, 'utf8')); } catch (e) {}
      if (!cur || !cur.tasks || (Date.parse(cv.updated || '') || 0) > (Date.parse(cur.updated || '') || 0)) fs.writeFileSync(__cvFile, JSON.stringify(cv), 'utf8');
    }
    const dn = await __kvLoad('don-online');
    if (dn && Array.isArray(dn.orders)) {
      const f = path.join(__dirname, 'public', 'don-online.json');
      let cur = null; try { cur = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
      if (!cur || (Date.parse(dn.updated || '') || 0) > (Date.parse(cur.updated || '') || 0)) fs.writeFileSync(f, JSON.stringify(dn), 'utf8');
    }
  } catch (e) {}
}, 3000);

// --- Giờ cập nhật từng báo cáo: server tự phát hiện dữ liệu đổi (3 phút/lần), lưu bản sao vào Google Sheet (KV) ---
const __stampCrypto = require('crypto');
let __stamps = {};
const __stampSrc = { revenue: 'revenue_list', bills: 'bill_stats', loss: 'loss_list', product888: 'product888_list', nhomhang: 'nhomhang_list', industries: 'revenue_industries_list', hours: 'hours_list&month=__M__' };
async function __stampPoll() {
  let changed = false;
  for (const k of Object.keys(__stampSrc)) {
    try {
      const url = CUSTOMER_SHEET_URL + (String(CUSTOMER_SHEET_URL).indexOf('?') >= 0 ? '&' : '?') + 'key=' + encodeURIComponent(CUSTOMER_SHEET_KEY) + '&action=' + __stampSrc[k].replace('__M__', vnNow().date.slice(0, 7));
      const txt = await (await fetch(url)).text();
      if (!txt || txt.length < 2 || txt.indexOf('"error"') === 0 || txt.indexOf('{"error"') === 0) continue;
      const h = __stampCrypto.createHash('md5').update(txt).digest('hex');
      if (!__stamps[k] || __stamps[k].h !== h) { __stamps[k] = { h: h, t: new Date().toISOString() }; changed = true; }
    } catch (e) {}
  }
  if (changed) __kvSave('stamps', __stamps);
}
setTimeout(async function () {
  try { const s = await __kvLoad('stamps'); if (s && typeof s === 'object' && !s.error && !Array.isArray(s)) __stamps = s; } catch (e) {}
  await __stampPoll();
  setInterval(__stampPoll, 3 * 60 * 1000);
}, 8000);
app.get('/api/stamps', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  const o = {}; Object.keys(__stamps).forEach(function (k) { o[k] = __stamps[k].t; });
  res.json(o);
});
