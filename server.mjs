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
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, name TEXT NOT NULL, until INTEGER NOT NULL);`);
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
  if (p) return p.hidden ? null : { name: p.name, unit: p.unit, dep: p.dep, price: p.price, deal: p.dn > 0 && p.dp > 0 ? [p.dn, p.dp] : null, real: true };
  const b = Object.hasOwn(catalog, id) ? catalog[id] : null;
  return b && !get('settings', 'shop')?.hideAll ? b : null;
}
const DEP = { super: 'סופרמרקט', phones: 'טלפונים', toys: 'צעצועים' };
const cost = (p, n) => round(p.deal ? Math.floor(n / p.deal[0]) * p.deal[1] + n % p.deal[0] * p.price : p.price * n);

function newOrder(b, staff) {
  if (!okId(b.id) || b.id.length < 12) throw new Bad(400, 'invalid_argument');
  const name = str(b.name, 80), phone = str(b.phone, 20), dig = phone.replace(/\D/g, ''), way = b.way === SHIP ? SHIP : PICK, addr = way === SHIP ? str(b.addr, 160) : '';
  if (!name || dig.length < 9 || dig.length > 15 || (way === SHIP && !addr)) throw new Bad(400, 'invalid_argument');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) throw new Bad(400, 'invalid_argument');
  const seen = new Set();
  const items = b.items.map(x => {
    if (!okId(x?.id) || seen.has(x.id) || !Number.isInteger(x.n) || x.n < 1 || x.n > 99) throw new Bad(400, 'invalid_argument'); seen.add(x.id);
    const p = product(x.id);
    if (!p || (!p.real && !staff)) throw new Bad(409, 'refused', 'אחד המוצרים בסל עדיין לא למכירה. הסירו אותו ונסו שוב.');
    const s = get('stock', x.id); if (s?.qty != null && s.qty <= 0) throw new Bad(409, 'refused', 'אחד המוצרים בסל אזל. רעננו את הדף ונסו שוב.');
    return { id: x.id, name: p.name, unit: p.unit, dep: DEP[p.dep] || '', price: p.price, n: x.n, sum: cost(p, x.n) };
  });
  const total = round(items.reduce((s, x) => s + x.sum, 0));
  if (typeof b.total === 'number' && Math.abs(b.total - total) > 0.011) throw new Bad(409, 'refused', 'המחיר של אחד המוצרים השתנה. רעננו את הדף ובדקו את הסכום.');
  return tx(() => { if (get('orders', b.id)) return { ok: true };
    put('orders', b.id, { no: b.id.replace(/[^a-z0-9]/gi, '').slice(-6).toUpperCase(), at: Date.now(), name, phone, way, addr, note: str(b.note, 500), slot: str(b.slot, 60), slotAt: nn(b.slotAt, Date.now() + 8 * 864e5), miss: MISS.includes(b.miss) ? b.miss : MISS[0], lang: b.lang === 'ar' ? 'ar' : 'he', items, total, status: 'חדשה' });
    return { ok: true }; });
}
function outs() { const o = Object.entries(all('stock')).filter(([, s]) => s.qty != null && s.qty <= 0).map(([i]) => i); put('settings', 'stock', { out: o }); }
function patchOrder(role, id, b) {
  return tx(() => { const o = get('orders', id); if (!o) throw new Bad(404, 'not_found');
    const to = b.status; if (!STATUS.includes(to)) throw new Bad(400, 'invalid_argument');
    const allow = role === 'owner' || (role === 'courier' && o.way === SHIP && TOOK.includes(o.status) && TOOK.includes(to)) ||
      (role === 'warehouse' && ['חדשה', 'בטיפול', 'מוכנה'].includes(o.status) && (to === 'בטיפול' || to === 'מוכנה' || (to === 'הושלמה' && o.way !== SHIP)));
    if (!allow) throw new Bad(403, 'forbidden');
    const n = { ...o, status: to }, now = Date.now(), took = TOOK.includes(to);
    if (to === 'הושלמה') n.doneAt = now; else { delete n.doneAt; delete n.paid; }
    if (to === 'הושלמה' && ['מזומן', 'אחר'].includes(b.paid)) n.paid = b.paid;
    if (to === 'בדרך') n.outAt = now; if (b.fail === true) n.fail = true;
    if (took !== !!o.stocked) { n.stocked = took; for (const x of o.items) { const s = get('stock', x.id); if (s?.qty != null) put('stock', x.id, { ...s, qty: round(s.qty + (took ? -x.n : x.n)) }); } outs(); }
    put('orders', id, n); return { ok: true }; });
}
function write(role, col, id, b) {
  if (!okId(id) || !['owner', 'warehouse'].includes(role)) throw new Bad(403, 'forbidden');
  const opt = (v, min = 0) => v === null || v === undefined ? null : typeof v === 'number' && Number.isFinite(v) && v >= min && v < 1e6 ? round(v) : (() => { throw new Bad(400, 'invalid_argument'); })();
  return tx(() => {
    if (col === 'stock') { put('stock', id, { qty: opt(b.qty, -9999), min: opt(b.min), cost: opt(b.cost) }); outs(); }
    else if (col === 'products') { const d = { name: str(b.name, 80), ar: str(b.ar, 80), dep: b.dep, cat: str(b.cat, 40), unit: str(b.unit, 40), price: round(nn(b.price)), dn: Math.floor(nn(b.dn, 999)), dp: round(nn(b.dp)), img: /^[\w-]+\.jpg$/.test(b.img || '') ? b.img : '', hidden: b.hidden === true, at: Date.now() };
      if (!d.name || !Object.hasOwn(DEP, d.dep) || !(d.price > 0) || (d.dn > 0 && !(d.dp > 0 && d.dp < d.dn * d.price))) throw new Bad(400, 'invalid_argument'); put('products', id, d); }
    else if (col === 'settings' && id === 'shop' && role === 'owner') put('settings', 'shop', { hideAll: b.hideAll === true });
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
    if (p === '/health') return send(200, 'text/plain', 'ok');
    const g = /^\/_blob\/([\w-]+\.jpg)$/.exec(p);
    if (g) { let f; try { f = await fs.promises.readFile(path.join(IMG, g[1])); } catch { throw new Bad(404, 'not_found'); } return send(200, 'image/jpeg', f, { 'Cache-Control': 'public, max-age=31536000, immutable' }); }
    if (p === '/api/me') { const u = who(req); return out({ role: u?.role || null, name: u?.name || null, setup: !users().length }); }
    if (p === '/api/data') { const role = who(req)?.role; return out(url.searchParams.get('rev') === String(rev) ? { rev } : view(role)); }
    if (p === '/api/users') { if (who(req)?.role !== 'owner') throw new Bad(403, 'forbidden'); return out({ users: users() }); }
    throw new Bad(404, 'not_found');
  }
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) throw new Bad(405, 'invalid_argument');
  // בקשות שמשנות משהו מתקבלות רק מהאתר עצמו
  let host; try { host = new URL(req.headers.origin).host; } catch {} if (host !== req.headers.host || req.headers['x-kastil'] !== '1') throw new Bad(403, 'forbidden');
  const me = who(req), role = me?.role;
  if (p === '/api/login' && m === 'POST') { const b = await json(req); limit('l' + ip(req), 20, 9e5); limit('n' + str(b.name, 40), 10, 9e5);
    if (!users().length) { const a = Buffer.from(sha(String(b.code ?? ''))), c = Buffer.from(sha(SETUP)); if (!crypto.timingSafeEqual(a, c)) throw new Bad(403, 'invalid', 'קוד ההקמה לא נכון.'); const u = await addUser(b.name, 'owner', b.pass); if (users().length) throw new Bad(409, 'invalid'); save(u); session(res, u.name); return out({ role: 'owner' }); }
    const u = await check(b.name, b.pass); if (!u) throw new Bad(401, 'invalid', 'השם או הסיסמה לא נכונים.'); hits.delete('n' + u.name); session(res, u.name); return out({ role: u.role }); }
  if (p === '/api/logout' && m === 'POST') { const t = token(req); if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(sha(t)); res.setHeader('Set-Cookie', 'kastil=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'); return out({ ok: true }); }
  if (p === '/api/orders' && m === 'POST') { limit('o' + ip(req), 30, 36e5); limit('all', 600, 36e5); return out(newOrder(await json(req), !!role)); }
  if (!role) throw new Bad(401, 'not_granted');
  let g;
  if ((g = /^\/api\/orders\/([\w-]+)$/.exec(p)) && m === 'PATCH') return out(patchOrder(role, g[1], await json(req)));
  if ((g = /^\/api\/doc\/(stock|products|settings)\/([\w-]+)$/.exec(p)) && m === 'PUT') return out(write(role, g[1], g[2], await json(req)));
  if (p === '/api/upload' && m === 'POST') { if (role === 'courier') throw new Bad(403, 'forbidden'); const b = await body(req, 5e6); if (b.length < 100 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) throw new Bad(415, 'unsupported_type'); const id = crypto.randomBytes(12).toString('hex') + '.jpg'; await fs.promises.writeFile(path.join(IMG, id), b); return out({ id, url: '/_blob/' + id }); }
  if (p === '/api/password' && m === 'POST') { const b = await json(req); limit('p' + me.name, 10, 9e5); if (!await check(me.name, b.old)) throw new Bad(403, 'invalid', 'הסיסמה הנוכחית לא נכונה.'); const u = await addUser(me.name, role, b.pass); db.prepare('UPDATE users SET salt=?,hash=? WHERE name=?').run(u.salt, u.hash, me.name); db.prepare('DELETE FROM sessions WHERE name=?').run(me.name); session(res, me.name); return out({ ok: true }); }
  if (role !== 'owner') throw new Bad(403, 'forbidden');
  if (p === '/api/users' && m === 'POST') { const b = await json(req), u = await addUser(b.name, b.role, b.pass); if (users().some(x => x.name === u.name)) throw new Bad(409, 'invalid', 'השם כבר קיים.'); save(u); return out({ ok: true }); }
  if (p === '/api/users' && m === 'DELETE') { const b = await json(req); if (b.name === me.name) throw new Bad(400, 'invalid', 'אי אפשר למחוק את עצמך.'); db.prepare('DELETE FROM sessions WHERE name=?').run(str(b.name, 40)); db.prepare('DELETE FROM users WHERE name=?').run(str(b.name, 40)); return out({ ok: true }); }
  throw new Bad(404, 'not_found');
}
const server = http.createServer((req, res) => {
  for (const [k, v] of Object.entries({ 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', ...(SECURE ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}) })) res.setHeader(k, v);
  route(req, res).catch(e => { const k = e instanceof Bad; if (!k) console.error(e); if (!res.headersSent && !res.destroyed) { res.writeHead(k ? e.status : 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ code: k ? e.code : 'unavailable', message: k ? e.message : 'error' })); } });
});
server.requestTimeout = 30000; server.listen(PORT, () => console.log('החנות פועלת על פורט ' + PORT));

// ---------- גיבוי יומי, 14 אחרונים
function backup() { const f = path.join(BAK, new Date().toISOString().slice(0, 10) + '.db'); if (!fs.existsSync(f)) db.exec(`VACUUM INTO '${f.replaceAll("'", "''")}'`); for (const x of fs.readdirSync(BAK).filter(x => /^\d{4}-\d\d-\d\d\.db$/.test(x)).sort().slice(0, -14)) fs.unlinkSync(path.join(BAK, x)); }
const bak = () => { try { backup(); } catch (e) { console.error('backup', e); } }; bak(); setInterval(bak, 36e5).unref();
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); });
