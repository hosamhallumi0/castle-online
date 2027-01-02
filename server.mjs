// קסטיל אונליין: שרת החנות. בלי חבילות חיצוניות. דורש Node 22.13 ומעלה.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const DIR = import.meta.dirname, PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(DIR, 'data'), IMG = path.join(DATA, 'images'), BAK = path.join(DATA, 'backups');
const PROXY = process.env.TRUST_PROXY === '1', SECURE = process.env.INSECURE_HTTP !== '1';
for (const d of [DATA, IMG, BAK]) fs.mkdirSync(d, { recursive: true });
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = promisify(crypto.scrypt);

// ---------- מסד נתונים
const db = new DatabaseSync(path.join(DATA, 'shop.db'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS docs(col TEXT, id TEXT, body TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(col,id));
CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY, role TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, name TEXT NOT NULL, until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS members(key TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, marketing INTEGER NOT NULL DEFAULT 0, consent_at INTEGER, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS msessions(token TEXT PRIMARY KEY, key TEXT NOT NULL, until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS morders(id TEXT PRIMARY KEY, key TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS mo ON morders(key);
CREATE TABLE IF NOT EXISTS mcarts(key TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rused(id TEXT NOT NULL, rule TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(id,rule));
CREATE TABLE IF NOT EXISTS moauth(who TEXT PRIMARY KEY, key TEXT NOT NULL);`);
const q = { get: db.prepare('SELECT body FROM docs WHERE col=? AND id=?'), all: db.prepare('SELECT id,body FROM docs WHERE col=?'),
  recent: db.prepare("SELECT id,body FROM docs WHERE col='orders' ORDER BY at DESC LIMIT 500"),
  put: db.prepare('INSERT INTO docs(col,id,body,at) VALUES(?,?,?,?) ON CONFLICT(col,id) DO UPDATE SET body=excluded.body') };
let rev = Date.now();
const get = (c, i) => { const r = q.get.get(c, i); return r ? JSON.parse(r.body) : null; };
const all = c => Object.fromEntries((c === 'orders' ? q.recent.all() : q.all.all(c)).map(r => [r.id, JSON.parse(r.body)]));
const put = (c, i, d) => { q.put.run(c, i, JSON.stringify(d), Date.now()); rev++; };
const tx = f => { db.exec('BEGIN IMMEDIATE'); try { const r = f(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const catalog = JSON.parse(fs.readFileSync(path.join(DIR, 'catalog.json'), 'utf8'));

// ---------- כללים
class Bad extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }
const STATUS = ['חדשה', 'בטיפול', 'מוכנה', 'בדרך', 'הושלמה', 'בוטלה'], TOOK = ['מוכנה', 'בדרך', 'הושלמה'];
const SHIP = 'משלוח', PICK = 'איסוף מהחנות', MISS = ['להתקשר אליי', 'להחליף במוצר דומה', 'לוותר עליו'], ROLES = ['owner', 'warehouse', 'courier'];
const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, n) : '';
const nn = (v, max = 1e6) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : 0;
const okId = i => typeof i === 'string' && /^[\w-]{1,64}$/.test(i) && !i.startsWith('__');
const round = n => Math.round(n * 100) / 100;

function product(id) { // מחיר נקבע רק כאן, לא לפי מה שהדפדפן שלח
  const p = get('products', id);
  if (p) return p.hidden ? null : { name: p.name, unit: p.unit, dep: p.dep, kg: !!p.kg, sku: p.sku || '', price: p.price, deal: p.dn > 0 && p.dp > 0 ? [p.dn, p.dp] : null, real: true };
  const b = Object.hasOwn(catalog, id) ? catalog[id] : null;
  return b && !get('settings', 'shop')?.hideAll ? b : null;
}
const DEP = { super: 'סופרמרקט', phones: 'טלפונים', toys: 'צעצועים' };
const cost = (p, n) => round(p.deal ? Math.floor(n / p.deal[0]) * p.deal[1] + n % p.deal[0] * p.price : p.price * n);

const qtyOk = (p, n) => typeof n === 'number' && (p.kg ? n >= 0.25 && n <= 50 && Number.isInteger(n * 4) : Number.isInteger(n) && n >= 1 && n <= 99);
function newOrder(b, staff, m) {
  if (!staff && !m && get('settings', 'club')?.must !== false) throw new Bad(401, 'refused', 'כדי להזמין צריך חשבון במועדון הלקוחות.');
  if (!okId(b.id) || b.id.length < 12) throw new Bad(400, 'invalid_argument');
  const name = str(b.name, 80), phone = str(b.phone, 20), dig = phone.replace(/\D/g, ''), way = b.way === SHIP ? SHIP : PICK, addr = way === SHIP ? str(b.addr, 160) : '';
  if (!name || dig.length < 9 || dig.length > 15 || (way === SHIP && !addr)) throw new Bad(400, 'invalid_argument');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) throw new Bad(400, 'invalid_argument');
  const seen = new Set();
  const items = b.items.map(x => {
    if (!okId(x?.id) || seen.has(x.id)) throw new Bad(400, 'invalid_argument'); seen.add(x.id);
    const p = product(x.id);
    if (!p || (!p.real && !staff)) throw new Bad(409, 'refused', 'אחד המוצרים בסל עדיין לא למכירה. הסירו אותו ונסו שוב.');
    if (!qtyOk(p, x.n)) throw new Bad(400, 'invalid_argument');
    const s = get('stock', x.id); if (s?.qty != null && s.qty <= 0) throw new Bad(409, 'refused', 'אחד המוצרים בסל אזל. רעננו את הדף ונסו שוב.');
    return { id: x.id, name: p.name, unit: p.unit, dep: DEP[p.dep] || '', price: p.price, n: x.n, sum: cost(p, x.n), ...(p.deal ? { deal: p.deal } : {}), ...(p.kg ? { kg: true } : {}), ...(p.sku ? { sku: p.sku } : {}), ...(str(x.note, 120) ? { note: str(x.note, 120) } : {}) };
  });
  const total = round(items.reduce((s, x) => s + x.sum, 0));
  if (typeof b.total === 'number' && Math.abs(b.total - total) > 0.011) throw new Bad(409, 'refused', 'המחיר של אחד המוצרים השתנה. רעננו את הדף ובדקו את הסכום.');
  return tx(() => { const old = get('orders', b.id); if (old) return { ok: true, total: old.total, discount: old.discount || 0, gifts: old.gifts || [] };
    const won = m ? rewards(m.key).filter(w => w.ready > 0) : [], discount = round(Math.min(total, won.reduce((a, w) => a + (w.kind === 'ils' ? w.value : 0), 0))), gifts = won.filter(w => w.kind === 'gift').map(w => w.text), due = round(total - discount);
    for (const w of won) db.prepare('INSERT OR IGNORE INTO rused VALUES(?,?,?)').run(b.id, w.id, m.key);
    put('orders', b.id, { no: b.id.replace(/[^a-z0-9]/gi, '').slice(-6).toUpperCase(), at: Date.now(), name, phone, way, addr, note: str(b.note, 500), slot: str(b.slot, 60), slotAt: nn(b.slotAt, Date.now() + 8 * 864e5), miss: MISS.includes(b.miss) ? b.miss : MISS[0], lang: b.lang === 'ar' ? 'ar' : 'he', items, sub: total, total: due, ...(won.length ? { discount, gifts, rw: won.map(w => w.id), rwKey: m.key } : {}), ...(items.some(x => x.kg) ? { est: true } : {}), terms: b.terms === true, status: 'חדשה' });
    if (m) db.prepare('DELETE FROM mcarts WHERE key=?').run(m.key);
    return { ok: true, total: due, discount, gifts }; });
}
function outs() { const o = Object.entries(all('stock')).filter(([, s]) => s.qty != null && s.qty <= 0).map(([i]) => i); put('settings', 'stock', { out: o }); }
function patchOrder(role, id, b) {
  return tx(() => { const o = get('orders', id); if (!o) throw new Bad(404, 'not_found');
    const to = b.status; if (!STATUS.includes(to)) throw new Bad(400, 'invalid_argument');
    const allow = role === 'owner' || (role === 'courier' && o.way === SHIP && TOOK.includes(o.status) && TOOK.includes(to)) ||
      (role === 'warehouse' && ['חדשה', 'בטיפול', 'מוכנה'].includes(o.status) && (to === 'בטיפול' || to === 'מוכנה' || (to === 'הושלמה' && o.way !== SHIP)));
    if (!allow) throw new Bad(403, 'forbidden');
    const n = { ...o, status: to }, now = Date.now(), took = TOOK.includes(to);
    if (took && o.est) { // פירות וירקות: המחיר הסופי לפי השקילה במחסן
      n.items = o.items.map(x => { if (!x.kg) return x; const w = b.weights?.[x.id]; if (typeof w !== 'number' || !(w >= 0.01 && w <= 100)) throw new Bad(400, 'refused', 'חסרה שקילה של ' + x.name + '.'); const g = Math.round(w * 1000) / 1000; return { ...x, asked: x.n, n: g, sum: cost({ price: x.price, deal: x.deal }, g) }; });
      n.sub = round(n.items.reduce((a, x) => a + x.sum, 0)); n.total = round(Math.max(0, n.sub - (o.discount || 0))); n.est = false; }
    if (o.rw && (to === 'בוטלה') !== (o.status === 'בוטלה')) for (const id2 of o.rw) to === 'בוטלה' ? db.prepare('DELETE FROM rused WHERE id=? AND rule=?').run(id, id2) : db.prepare('INSERT OR IGNORE INTO rused VALUES(?,?,?)').run(id, id2, o.rwKey);
    if (to === 'בוטלה') delete n.cancelReq;
    if (to === 'הושלמה') n.doneAt = now; else { delete n.doneAt; delete n.paid; }
    if (to === 'הושלמה' && ['מזומן', 'אחר'].includes(b.paid)) n.paid = b.paid;
    if (to === 'בדרך') n.outAt = now; if (b.fail === true) n.fail = true;
    if (took !== !!o.stocked) { n.stocked = took; for (const x of n.items) { const s = get('stock', x.id); if (s?.qty != null) put('stock', x.id, { ...s, qty: Math.round((s.qty + (took ? -x.n : x.n)) * 1000) / 1000 }); } outs(); }
    put('orders', id, n); return { ok: true }; });
}
function write(role, col, id, b) {
  if (!okId(id) || !['owner', 'warehouse'].includes(role)) throw new Bad(403, 'forbidden');
  const opt = (v, min = 0) => v === null || v === undefined ? null : typeof v === 'number' && Number.isFinite(v) && v >= min && v < 1e6 ? round(v) : (() => { throw new Bad(400, 'invalid_argument'); })();
  return tx(() => {
    if (col === 'stock') { put('stock', id, { qty: opt(b.qty, -9999), min: opt(b.min), cost: opt(b.cost), memo: str(b.memo, 300) }); outs(); }
    else if (col === 'products') { const d = { name: str(b.name, 80), ar: str(b.ar, 80), dep: b.dep, cat: str(b.cat, 40), unit: str(b.unit, 40), price: round(nn(b.price)), dn: Math.floor(nn(b.dn, 999)), dp: round(nn(b.dp)), img: /^[\w-]+\.jpg$/.test(b.img || '') ? b.img : '', hidden: b.hidden === true, kg: b.kg === true, sku: str(b.sku, 40).replace(/[^\w.-]/g, ''), note: str(b.note, 500), noteAr: str(b.noteAr, 500), more: (Array.isArray(b.more) ? b.more : []).filter(x => /^[\w-]+\.jpg$/.test(x)).slice(0, 7), at: Date.now() };
      if (d.sku && Object.entries(all('products')).some(([i, x]) => i !== id && x.sku === d.sku)) throw new Bad(409, 'refused', 'המק״ט כבר שייך למוצר אחר.');
      if (!d.name || !Object.hasOwn(DEP, d.dep) || !(d.price > 0) || (d.dn > 0 && !(d.dp > 0 && d.dp < d.dn * d.price))) throw new Bad(400, 'invalid_argument'); put('products', id, d); }
    else if (col === 'settings' && id === 'shop' && role === 'owner') put('settings', 'shop', { hideAll: b.hideAll === true });
    else if (col === 'settings' && id === 'club' && role === 'owner') { const rules = (Array.isArray(b.rules) ? b.rules : []).slice(0, 10).map(x => ({ id: okId(x.id) ? x.id : crypto.randomBytes(5).toString('hex'), at: Math.floor(nn(x.at, 1000)), min: round(nn(x.min, 1e5)), kind: x.kind === 'ils' ? 'ils' : 'gift', value: round(nn(x.value, 1e4)), text: str(x.text, 80), ar: str(x.ar, 80) }));
      if (rules.some(x => x.at < 1 || (x.kind === 'ils' ? !(x.value > 0) : !x.text))) throw new Bad(400, 'invalid', 'בכל מתנה צריך מספר קניות, ותיאור או סכום.'); put('settings', 'club', { rules, must: b.must !== false }); }
    else if (col === 'settings' && id === 'login' && role === 'owner') { const g = str(b.google, 200), a = str(b.apple, 120); if (g && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(g)) throw new Bad(400, 'invalid', 'ה-Client ID של Google צריך להסתיים ב-apps.googleusercontent.com.'); if (a && !/^[\w-]+(\.[\w-]+)+$/.test(a)) throw new Bad(400, 'invalid', 'ה-Services ID של Apple לא תקין.'); put('settings', 'login', { google: g, apple: a }); }
    else if (col === 'settings' && id === 'business' && role === 'owner') put('settings', 'business', { name: str(b.name, 100), num: str(b.num, 20), email: str(b.email, 120) });
    else throw new Bad(403, 'forbidden');
    return { ok: true }; });
}
function view(role) {
  const r = { rev, products: all('products'), settings: all('settings') };
  if (role === 'owner' || role === 'warehouse') { r.orders = all('orders'); r.stock = all('stock'); }
  if (role === 'courier') { const t = Date.now() - 24 * 36e5; r.orders = Object.fromEntries(Object.entries(all('orders')).filter(([, o]) => o.way === SHIP && (o.status === 'מוכנה' || o.status === 'בדרך' || (o.status === 'הושלמה' && o.doneAt > t)))); r.stock = {}; }
  return r;
}

// ---------- כניסה
const users = () => db.prepare('SELECT name,role FROM users ORDER BY role,name').all();
const SETUP = process.env.SETUP_CODE || crypto.randomBytes(6).toString('hex');
if (!users().length) console.log(`\nכניסה ראשונה: פתחו /login והקלידו את קוד ההקמה${process.env.SETUP_CODE ? ' שהגדרתם' : ': ' + SETUP}\n`);
async function addUser(name, role, pass) {
  name = str(name, 40); if (!/^[\p{L}\p{N} ._-]{2,40}$/u.test(name) || !ROLES.includes(role)) throw new Bad(400, 'invalid', 'שם או תפקיד לא תקינים.');
  if (typeof pass !== 'string' || pass.length < 10 || pass.length > 200) throw new Bad(400, 'invalid', 'הסיסמה צריכה להיות באורך 10 תווים לפחות.');
  const salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(pass, salt, 64)).toString('hex');
  return { name, role, salt, hash };
}
const save = u => db.prepare('INSERT INTO users VALUES(?,?,?,?)').run(u.name, u.role, u.salt, u.hash);
async function check(name, pass) { const u = db.prepare('SELECT * FROM users WHERE name=?').get(str(name, 40)); const h = await scrypt(String(pass ?? '').slice(0, 200), u?.salt || 'x', 64); return u && crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex')) ? u : null; }
function session(res, name) { const t = crypto.randomBytes(32).toString('hex'); db.prepare('DELETE FROM sessions WHERE until<?').run(Date.now()); db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(sha(t), name, Date.now() + 14 * 864e5); res.setHeader('Set-Cookie', `kastil=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${14 * 86400}${SECURE ? '; Secure' : ''}`); }
const token = req => /(?:^|;\s*)kastil=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
const who = req => { const t = token(req); return t ? db.prepare('SELECT u.name,u.role FROM sessions s JOIN users u ON u.name=s.name WHERE s.token=? AND s.until>?').get(sha(t), Date.now()) : null; };
const hits = new Map(); setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (v.until < n) hits.delete(k); }, 6e4).unref();
function limit(key, max, ms) { const n = Date.now(); let h = hits.get(key); if (!h || h.until < n) hits.set(key, h = { c: 0, until: n + ms }); if (++h.c > max) throw new Bad(429, 'refused', 'יותר מדי ניסיונות. נסו שוב מאוחר יותר.'); }
const ip = req => (PROXY && String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';

// ---------- מועדון לקוחות. הטלפון לא מאומת ב-SMS, לכן חשבון רואה רק הזמנות שנעשו בו או שהמזהה הסודי שלהן ברשותו
const tel = v => { let d = String(v ?? '').replace(/\D/g, ''); if (d.startsWith('972')) d = '0' + d.slice(3); return d.length >= 9 && d.length <= 15 ? d : ''; };
const ident = v => { const t = str(v, 120).toLowerCase(); return t.includes('@') ? (/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/.test(t) ? t : '') : tel(t); };
const mtoken = req => /(?:^|;\s*)kmember=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
const whoM = req => { const t = mtoken(req); return t ? db.prepare('SELECT m.* FROM msessions s JOIN members m ON m.key=s.key WHERE s.token=? AND s.until>?').get(sha(t), Date.now()) : null; };
const mcookie = (v, age) => `kmember=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${SECURE ? '; Secure' : ''}`;
function msession(res, phone) { const t = crypto.randomBytes(32).toString('hex'); db.prepare('DELETE FROM msessions WHERE until<?').run(Date.now()); db.prepare('INSERT INTO msessions VALUES(?,?,?)').run(sha(t), phone, Date.now() + 90 * 864e5); res.setHeader('Set-Cookie', mcookie(t, 90 * 86400)); }
const link = (phone, ids) => { for (const i of (Array.isArray(ids) ? ids : []).slice(0, 21)) if (okId(i) && i.length >= 12 && get('orders', i)) db.prepare('INSERT OR IGNORE INTO morders VALUES(?,?)').run(i, phone); };
const tally = key => ordersAll(key).filter(o => o.status === 'הושלמה');
const ordersAll = key => db.prepare("SELECT d.body FROM morders m JOIN docs d ON d.col='orders' AND d.id=m.id WHERE m.key=?").all(key).map(r => JSON.parse(r.body));
function rewards(key) { const done = tally(key); return (get('settings', 'club')?.rules || []).map(w => { const c = done.filter(o => (o.sub ?? o.total) >= w.min).length, used = db.prepare('SELECT count(*) n FROM rused WHERE key=? AND rule=?').get(key, w.id).n; return { ...w, count: c, left: w.at - c % w.at, ready: Math.max(0, Math.floor(c / w.at) - used) }; }); }
const cartOf = key => { const c = db.prepare('SELECT body,at FROM mcarts WHERE key=?').get(key); if (!c) return null; const cart = JSON.parse(c.body); return { cart, at: c.at }; };
const LEVEL = (n, last) => last && Date.now() - last > 60 * 864e5 ? 'לא פעיל' : n >= 5 ? 'קבוע' : n >= 2 ? 'חוזר' : 'חדש';
function customers(one) { // לקוח = מספר טלפון שהזמין, או חבר מועדון
  const g = new Map(), at = k => g.get(k) || g.set(k, { key: k, name: '', phone: '', orders: [], members: [] }).get(k), where = {};
  for (const r2 of db.prepare("SELECT id,body FROM docs WHERE col='orders' ORDER BY at").all()) { const o = JSON.parse(r2.body), k = tel(o.phone) || o.phone, c = at(k); where[r2.id] = k; c.name = o.name; c.phone = o.phone; if (o.addr) c.addr = o.addr; c.orders.push({ id: r2.id, ...o }); }
  for (const m of db.prepare('SELECT * FROM members').all()) { const l = db.prepare('SELECT id FROM morders WHERE key=?').all(m.key).map(x => where[x.id]).filter(Boolean).pop(), c = at(m.key.includes('@') ? l || m.key : m.key); c.name ||= m.name; c.members.push({ id: m.key, name: m.name, marketing: !!m.marketing, at: m.at, cart: cartOf(m.key), ...(one ? { rewards: rewards(m.key) } : {}) }); }
  const a = [...g.values()].map(c => { const ok = c.orders.filter(o => o.status === 'הושלמה'), last = c.orders.at(-1)?.at || 0, open = c.orders.filter(o => !['הושלמה', 'בוטלה'].includes(o.status)).length, spent = round(ok.reduce((t, o) => t + o.total, 0)); return { ...c, n: c.orders.length, done: ok.length, spent, last, open, level: LEVEL(ok.length, last) }; }).sort((x, y) => y.last - x.last);
  if (one) { const c = a.find(x => x.key === one); return c ? { ...c, orders: c.orders.reverse().slice(0, 100) } : null; }
  return a.slice(0, 5000).map(({ orders, ...c }) => c); }
function askCancel(id, o, reason) { if (['הושלמה', 'בוטלה'].includes(o.status) && !(o.status === 'הושלמה')) return { done: true }; const n = { ...o };
  if (o.status === 'חדשה') { patchOrder('owner', id, { status: 'בוטלה' }); const c = get('orders', id); put('orders', id, { ...c, byCustomer: true, reason }); return { done: true }; }
  n.cancelReq = { at: Date.now(), reason }; put('orders', id, n); return { done: false }; }
const pub = (id, o) => ({ discount: o.discount || 0, gifts: o.gifts || [], est: !!o.est, cancelReq: !!o.cancelReq, id, no: o.no, at: o.at, status: o.status, way: o.way, slot: o.slot, slotAt: o.slotAt, total: o.total, doneAt: o.doneAt, items: o.items.map(x => ({ id: x.id, name: x.name, unit: x.unit, n: x.n, kg: !!x.kg, sum: x.sum, note: x.note })) });
const ordersOf = phone => db.prepare("SELECT d.id,d.body FROM morders m JOIN docs d ON d.col='orders' AND d.id=m.id WHERE m.key=? ORDER BY d.at DESC LIMIT 30").all(phone).map(r => [r.id, JSON.parse(r.body)]);
const isOauth = key => !!db.prepare('SELECT 1 FROM moauth WHERE key=?').get(key);
const profile = m => { const o = ordersOf(m.key).map(x => x[1]); return { oauth: isOauth(m.key), rewards: rewards(m.key), cart: cartOf(m.key)?.cart || null, id: m.key, name: m.name, phone: m.key.includes('@') ? o[0]?.phone || '' : m.key, marketing: !!m.marketing, addr: o.find(x => x.addr)?.addr || '' }; };
async function memberRoute(req, res, p, m, out) {
  const me = whoM(req);
  if (p === '/api/member/track' && m === 'POST') { limit('t' + ip(req), 400, 9e5); const b = await json(req); return out({ orders: (Array.isArray(b.ids) ? b.ids : []).slice(0, 20).filter(i => okId(i) && i.length >= 12).map(i => [i, get('orders', i)]).filter(x => x[1]).map(x => pub(...x)) }); }
  if (p === '/api/member/cancel' && m === 'POST') { limit('c' + ip(req), 20, 36e5); const b = await json(req), reason = str(b.reason, 300); let id = b.id, o = okId(id) && id.length >= 12 ? get('orders', id) : null;
    if (!o && b.no) { const no = str(b.no, 10).toUpperCase(), ph = tel(b.phone), h = ph && Object.entries(all('orders')).find(([, x]) => x.no === no && tel(x.phone) === ph); if (h) [id, o] = h; }
    if (!o) throw new Bad(404, 'invalid', 'לא מצאנו הזמנה עם הפרטים האלה. בדקו אותם, או התקשרו לחנות.'); return out(askCancel(id, o, reason)); }
  if (p === '/api/member/join' && m === 'POST') { const b = await json(req); limit('j' + ip(req), 10, 36e5); const phone = ident(b.login), name = str(b.name, 80);
    if (!phone || !name) throw new Bad(400, 'invalid', 'כתבו שם, וטלפון או מייל תקינים.');
    if (typeof b.pass !== 'string' || b.pass.length < 8 || b.pass.length > 200) throw new Bad(400, 'invalid', 'הסיסמה צריכה להיות באורך 8 תווים לפחות.');
    const salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(b.pass, salt, 64)).toString('hex'), now = Date.now(), mk = b.marketing === true;
    if (!db.prepare('INSERT OR IGNORE INTO members VALUES(?,?,?,?,?,?,?)').run(phone, name, salt, hash, mk ? 1 : 0, mk ? now : null, now).changes) throw new Bad(409, 'invalid', 'הפרטים כבר רשומים במועדון. נסו להיכנס, או התקשרו לחנות.');
    link(phone, b.orders); msession(res, phone); return out(profile(db.prepare('SELECT * FROM members WHERE key=?').get(phone))); }
  if (p === '/api/member/login' && m === 'POST') { const b = await json(req), phone = ident(b.login); limit('ml' + ip(req), 20, 9e5); limit('mp' + phone, 10, 9e5); const u = db.prepare('SELECT * FROM members WHERE key=?').get(phone);
    const h = await scrypt(String(b.pass ?? '').slice(0, 200), u?.salt || 'x', 64); if (!u || !crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'))) throw new Bad(401, 'invalid', 'הפרטים או הסיסמה לא נכונים.');
    hits.delete('mp' + phone); link(phone, b.orders); msession(res, phone); return out(profile(u)); }
  if (p === '/api/member/logout' && m === 'POST') { const t = mtoken(req); if (t) db.prepare('DELETE FROM msessions WHERE token=?').run(sha(t)); res.setHeader('Set-Cookie', mcookie('', 0)); return out({ ok: true }); }
  if (!me) throw new Bad(401, 'not_granted');
  if (p === '/api/member' && m === 'PATCH') { const b = await json(req), mk = b.marketing === true; db.prepare('UPDATE members SET marketing=?,consent_at=? WHERE key=?').run(mk ? 1 : 0, mk ? Date.now() : null, me.key); return out({ ok: true }); }
  if (p === '/api/member/cart' && m === 'POST') { const b = await json(req), c = {}; for (const [k, n] of Object.entries(b.cart || {}).slice(0, 100)) if (okId(k) && typeof n === 'number' && n > 0 && n <= 99) c[k] = n;
    if (Object.keys(c).length) db.prepare('INSERT INTO mcarts VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body,at=excluded.at').run(me.key, JSON.stringify(c), Date.now()); else db.prepare('DELETE FROM mcarts WHERE key=?').run(me.key); return out({ ok: true }); }
  if (p === '/api/member' && m === 'DELETE') { const b = await json(req), h = await scrypt(String(b.pass ?? '').slice(0, 200), me.salt, 64); limit('md' + me.key, 10, 9e5); if (!isOauth(me.key) && !crypto.timingSafeEqual(h, Buffer.from(me.hash, 'hex'))) throw new Bad(403, 'invalid', 'הסיסמה לא נכונה.'); wipe(me.key); res.setHeader('Set-Cookie', mcookie('', 0)); return out({ ok: true }); }
  throw new Bad(404, 'not_found');
}
const wipe = key => tx(() => { for (const t of ['msessions', 'morders', 'mcarts', 'rused', 'moauth', 'members']) db.prepare(`DELETE FROM ${t} WHERE key=?`).run(key); });

// ---------- כניסה עם Google ועם Apple. נדרש רק מזהה ציבורי, בלי סוד. החתימה של הספק נבדקת כאן
const FAKE = process.env.INSECURE_HTTP === '1' && process.env.OIDC_TEST;
const IDP = { google: { url: 'https://accounts.google.com/o/oauth2/v2/auth', keys: 'https://www.googleapis.com/oauth2/v3/certs', iss: ['https://accounts.google.com', 'accounts.google.com'], type: 'id_token', scope: 'openid email profile' },
  apple: { url: 'https://appleid.apple.com/auth/authorize', keys: 'https://appleid.apple.com/auth/keys', iss: ['https://appleid.apple.com'], type: 'code id_token', scope: 'name email' } };
if (FAKE) for (const [k, v] of Object.entries(IDP)) Object.assign(v, { url: `${FAKE}/${k}/auth`, keys: `${FAKE}/keys`, iss: [FAKE] });
const jwks = {}; async function jwk(p, kid) { const c = jwks[p]; if (!c || Date.now() - c.at > 36e5 || (!c.keys.some(k => k.kid === kid) && Date.now() - c.at > 6e4)) { const r = await fetch(IDP[p].keys, { signal: AbortSignal.timeout(10000) }); if (!r.ok) throw Error('jwks'); jwks[p] = { at: Date.now(), keys: (await r.json()).keys }; } return jwks[p].keys.find(k => k.kid === kid && k.kty === 'RSA'); }
async function idToken(p, t, aud, nonce) { const [h, b, sig, x] = String(t || '').split('.'); if (!sig || x !== undefined) throw Error('token'); const H = JSON.parse(Buffer.from(h, 'base64url')), C = JSON.parse(Buffer.from(b, 'base64url')); if (H.alg !== 'RS256') throw Error('alg');
  const k = await jwk(p, H.kid); if (!k || !crypto.verify('RSA-SHA256', Buffer.from(h + '.' + b), crypto.createPublicKey({ key: k, format: 'jwk' }), Buffer.from(sig, 'base64url'))) throw Error('signature');
  if (!IDP[p].iss.includes(C.iss) || C.aud !== aud || !(C.exp * 1000 > Date.now() - 6e4) || C.nonce !== nonce || !C.sub) throw Error('claims'); return C; }
const origin = req => (SECURE ? 'https://' : 'http://') + req.headers.host, ocookie = (v, age) => `koauth=${v}; Path=/auth; HttpOnly; Max-Age=${age}; ${SECURE ? 'SameSite=None; Secure' : 'SameSite=Lax'}`;
function oauthStart(req, res, p, back) { const id = get('settings', 'login')?.[p]; if (!id) throw new Bad(404, 'not_found'); limit('oa' + ip(req), 40, 9e5); const state = crypto.randomBytes(24).toString('hex'), nonce = sha('n' + state);
  res.setHeader('Set-Cookie', ocookie(state + (back === 'cart' ? 'c' : 'o'), 600)); const q2 = new URLSearchParams({ client_id: id, redirect_uri: `${origin(req)}/auth/${p}/callback`, response_type: IDP[p].type, response_mode: 'form_post', scope: IDP[p].scope, state, nonce, ...(p === 'google' ? { prompt: 'select_account' } : {}) }); res.writeHead(302, { Location: IDP[p].url + '?' + q2, 'Cache-Control': 'no-store' }); res.end(); }
async function oauthBack(req, res, p) { const go = (where, ck) => { res.setHeader('Set-Cookie', [ocookie('', 0), ...(ck ? [ck] : [])]); res.writeHead(303, { Location: '/#' + where, 'Cache-Control': 'no-store' }); res.end(); };
  limit('ob' + ip(req), 40, 9e5); const f = new URLSearchParams((await body(req, 65536)).toString('utf8')), m = /(?:^|;\s*)koauth=([0-9a-f]{48})([co])/.exec(req.headers.cookie || ''), aud = get('settings', 'login')?.[p];
  if (!m || !aud || f.get('state') !== m[1]) return go('login-failed'); const where = m[2] === 'c' ? 'cart' : 'orders'; if (f.get('error')) return go(where);
  let c; try { c = await idToken(p, f.get('id_token'), aud, sha('n' + m[1])); } catch (e) { console.error('oauth', p, e.message); return go('login-failed'); }
  const mail = ident(c.email_verified === true || c.email_verified === 'true' ? String(c.email || '') : ''), who2 = p + ':' + c.sub; let key = db.prepare('SELECT key FROM moauth WHERE who=?').get(who2)?.key;
  if (!key) { if (!mail.includes('@')) return go('login-failed'); let nm = str(c.name, 80); try { const u = JSON.parse(f.get('user') || '{}').name; nm ||= str([u?.firstName, u?.lastName].filter(Boolean).join(' '), 80); } catch {}
    key = mail; const salt = crypto.randomBytes(16).toString('hex'), junk = crypto.randomBytes(64).toString('hex');
    tx(() => { if (!db.prepare('INSERT OR IGNORE INTO members VALUES(?,?,?,?,0,NULL,?)').run(key, nm || mail.split('@')[0], salt, junk, Date.now()).changes && !isOauth(key)) { // המייל אומת עכשיו לראשונה: סיסמה ישנה שנקבעה בלי אימות מתבטלת
        db.prepare('UPDATE members SET salt=?,hash=? WHERE key=?').run(salt, junk, key); db.prepare('DELETE FROM msessions WHERE key=?').run(key); }
      db.prepare('INSERT INTO moauth VALUES(?,?)').run(who2, key); }); }
  const old = res.getHeader('Set-Cookie'); msession(res, key); const ck = res.getHeader('Set-Cookie'); if (old) res.removeHeader('Set-Cookie'); return go(where, ck); }

// ---------- HTTP
const page = fs.readFileSync(path.join(DIR, 'public/index.html'), 'utf8'), appjs = fs.readFileSync(path.join(DIR, 'public/app.js')), teamjs = fs.readFileSync(path.join(DIR, 'public/team.js')), team = fs.readFileSync(path.join(DIR, 'public/team.html'));
const hashes = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
const CSP = `default-src 'none'; script-src 'self' ${hashes}; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
function body(req, max) { return new Promise((ok, no) => { const a = []; let n = 0; req.on('data', c => { n += c.length; if (n > max) { no(new Bad(413, 'too_large')); req.destroy(); } else a.push(c); }); req.on('end', () => ok(Buffer.concat(a))); req.on('error', no); }); }
const json = async (req, max = 65536) => { if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Bad(415, 'invalid_argument'); let b; try { b = JSON.parse(await body(req, max)); } catch (e) { if (e instanceof Bad) throw e; throw new Bad(400, 'invalid_argument'); } if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Bad(400, 'invalid_argument'); return b; };

async function route(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, m = req.method;
  const send = (s, t, b, h = {}) => { res.writeHead(s, { 'Content-Type': t, 'Cache-Control': 'no-store', ...h }); res.end(m === 'HEAD' ? undefined : b); };
  const out = o => send(200, 'application/json; charset=utf-8', JSON.stringify(o));
  if (m === 'GET' || m === 'HEAD') {
    if (p === '/') return send(200, 'text/html; charset=utf-8', page);
    if (p === '/login' || p === '/team') return send(200, 'text/html; charset=utf-8', team);
    if (p === '/app.js') return send(200, 'text/javascript; charset=utf-8', appjs);
    if (p === '/team.js') return send(200, 'text/javascript; charset=utf-8', teamjs);
    const oa = /^\/auth\/(google|apple)\/start$/.exec(p); if (oa && m === 'GET') return oauthStart(req, res, oa[1], url.searchParams.get('back'));
    if (p === '/health') return send(200, 'text/plain', 'ok');
    const g = /^\/_blob\/([\w-]+\.jpg)$/.exec(p);
    if (g) { let f; try { f = await fs.promises.readFile(path.join(IMG, g[1])); } catch { throw new Bad(404, 'not_found'); } return send(200, 'image/jpeg', f, { 'Cache-Control': 'public, max-age=31536000, immutable' }); }
    if (p === '/api/me') { const u = who(req); return out({ role: u?.role || null, name: u?.name || null, setup: !users().length }); }
    if (p === '/api/data') { const role = who(req)?.role; return out(url.searchParams.get('rev') === String(rev) ? { rev } : view(role)); }
    if (p === '/api/member') { const u = whoM(req); return out({ member: u ? profile(u) : null }); }
    if (p === '/api/member/orders') { const u = whoM(req); if (!u) throw new Bad(401, 'not_granted'); return out({ orders: ordersOf(u.key).map(x => pub(...x)) }); }
    if (p === '/api/customers') { if (who(req)?.role !== 'owner') throw new Bad(403, 'forbidden'); return out({ customers: customers() }); }
    if (p === '/api/members') { if (who(req)?.role !== 'owner') throw new Bad(403, 'forbidden'); return out({ members: db.prepare("SELECT m.key id,m.name,m.marketing,m.at,(SELECT count(*) FROM morders o WHERE o.key=m.key) n,(SELECT max(d.at) FROM morders o JOIN docs d ON d.col='orders' AND d.id=o.id WHERE o.key=m.key) last,(SELECT coalesce(sum(json_extract(d.body,'$.total')),0) FROM morders o JOIN docs d ON d.col='orders' AND d.id=o.id WHERE o.key=m.key AND json_extract(d.body,'$.status')='הושלמה') spent FROM members m ORDER BY m.at DESC LIMIT 2000").all() }); }
    if (p === '/api/users') { if (who(req)?.role !== 'owner') throw new Bad(403, 'forbidden'); return out({ users: users() }); }
    throw new Bad(404, 'not_found');
  }
  const ob = /^\/auth\/(google|apple)\/callback$/.exec(p); if (ob && m === 'POST') return oauthBack(req, res, ob[1]);
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) throw new Bad(405, 'invalid_argument');
  // בקשות שמשנות משהו מתקבלות רק מהאתר עצמו
  let host; try { host = new URL(req.headers.origin).host; } catch {} if (host !== req.headers.host || req.headers['x-kastil'] !== '1') throw new Bad(403, 'forbidden');
  const me = who(req), role = me?.role;
  if (p === '/api/login' && m === 'POST') { const b = await json(req); limit('l' + ip(req), 20, 9e5); limit('n' + str(b.name, 40), 10, 9e5);
    if (!users().length) { const a = Buffer.from(sha(String(b.code ?? ''))), c = Buffer.from(sha(SETUP)); if (!crypto.timingSafeEqual(a, c)) throw new Bad(403, 'invalid', 'קוד ההקמה לא נכון.'); const u = await addUser(b.name, 'owner', b.pass); if (users().length) throw new Bad(409, 'invalid'); save(u); session(res, u.name); return out({ role: 'owner' }); }
    const u = await check(b.name, b.pass); if (!u) throw new Bad(401, 'invalid', 'השם או הסיסמה לא נכונים.'); hits.delete('n' + u.name); session(res, u.name); return out({ role: u.role }); }
  if (p === '/api/logout' && m === 'POST') { const t = token(req); if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(sha(t)); res.setHeader('Set-Cookie', 'kastil=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'); return out({ ok: true }); }
  if (p === '/api/orders' && m === 'POST') { limit('o' + ip(req), 30, 36e5); limit('all', 600, 36e5); const b = await json(req), isNew = okId(b.id) && !get('orders', b.id), c = whoM(req), o = newOrder(b, !!role, c); if (c && isNew) link(c.key, [b.id]); return out(o); }
  if (p === '/api/member' || p.startsWith('/api/member/')) return memberRoute(req, res, p, m, out);
  if (!role) throw new Bad(401, 'not_granted');
  let g;
  if ((g = /^\/api\/orders\/([\w-]+)$/.exec(p)) && m === 'PATCH') return out(patchOrder(role, g[1], await json(req)));
  if ((g = /^\/api\/doc\/(stock|products|settings)\/([\w-]+)$/.exec(p)) && m === 'PUT') return out(write(role, g[1], g[2], await json(req)));
  if (p === '/api/upload' && m === 'POST') { if (role === 'courier') throw new Bad(403, 'forbidden'); const b = await body(req, 5e6); if (b.length < 100 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) throw new Bad(415, 'unsupported_type'); const id = crypto.randomBytes(12).toString('hex') + '.jpg'; await fs.promises.writeFile(path.join(IMG, id), b); return out({ id, url: '/_blob/' + id }); }
  if (p === '/api/password' && m === 'POST') { const b = await json(req); limit('p' + me.name, 10, 9e5); if (!await check(me.name, b.old)) throw new Bad(403, 'invalid', 'הסיסמה הנוכחית לא נכונה.'); const u = await addUser(me.name, role, b.pass); db.prepare('UPDATE users SET salt=?,hash=? WHERE name=?').run(u.salt, u.hash, me.name); db.prepare('DELETE FROM sessions WHERE name=?').run(me.name); session(res, me.name); return out({ ok: true }); }
  if (role !== 'owner') throw new Bad(403, 'forbidden');
  if (p === '/api/users' && m === 'POST') { const b = await json(req), u = await addUser(b.name, b.role, b.pass); if (users().some(x => x.name === u.name)) throw new Bad(409, 'invalid', 'השם כבר קיים.'); save(u); return out({ ok: true }); }
  if (p === '/api/customers/get' && m === 'POST') { const c = customers(str((await json(req)).key, 120)); if (!c) throw new Bad(404, 'not_found'); return out({ customer: c, names: { ...Object.fromEntries(Object.entries(catalog).map(([i, x]) => [i, x.name])), ...Object.fromEntries(Object.entries(all('products')).map(([i, x]) => [i, x.name])) } }); }
  if (p === '/api/members/reset' && m === 'POST') { const phone = ident((await json(req)).id), pass = String(crypto.randomInt(10000000, 99999999)), salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(pass, salt, 64)).toString('hex'); if (!db.prepare('UPDATE members SET salt=?,hash=? WHERE key=?').run(salt, hash, phone).changes) throw new Bad(404, 'not_found'); db.prepare('DELETE FROM msessions WHERE key=?').run(phone); return out({ pass }); }
  if (p === '/api/members' && m === 'DELETE') { const phone = ident((await json(req)).id); wipe(phone); return out({ ok: true }); }
  if (p === '/api/users' && m === 'DELETE') { const b = await json(req); if (b.name === me.name) throw new Bad(400, 'invalid', 'אי אפשר למחוק את עצמך.'); db.prepare('DELETE FROM sessions WHERE name=?').run(str(b.name, 40)); db.prepare('DELETE FROM users WHERE name=?').run(str(b.name, 40)); return out({ ok: true }); }
  throw new Bad(404, 'not_found');
}
const server = http.createServer((req, res) => {
  for (const [k, v] of Object.entries({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()', ...(SECURE ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}) })) res.setHeader(k, v);
  route(req, res).catch(e => { const k = e instanceof Bad; if (!k) console.error(e); if (!res.headersSent && !res.destroyed) { res.writeHead(k ? e.status : 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ code: k ? e.code : 'unavailable', message: k ? e.message : 'error' })); } });
});
server.requestTimeout = 30000; server.listen(PORT, () => console.log('החנות פועלת על פורט ' + PORT));

// ---------- גיבוי יומי, 14 אחרונים
function backup() { const f = path.join(BAK, new Date().toISOString().slice(0, 10) + '.db'); if (!fs.existsSync(f)) db.exec(`VACUUM INTO '${f.replaceAll("'", "''")}'`); for (const x of fs.readdirSync(BAK).filter(x => /^\d{4}-\d\d-\d\d\.db$/.test(x)).sort().slice(0, -14)) fs.unlinkSync(path.join(BAK, x)); }
const bak = () => { try { backup(); } catch (e) { console.error('backup', e); } }; bak(); setInterval(bak, 36e5).unref();
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); });
