// קסטיל אונליין: שרת החנות לגרסת Vercel. בלי חבילות חיצוניות, כל הנתונים במסד Turso.
// כל בקשה יכולה לרוץ במחשב אחר, לכן שום נתון לא נשמר בזיכרון או בקובץ.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { connect, TABLES } from './db.mjs';

const DIR = [import.meta.dirname, process.cwd()].find(d => fs.existsSync(path.join(d, 'web/index.html')));
const SECURE = process.env.INSECURE_HTTP !== '1';
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = promisify(crypto.scrypt);
const db = connect(process.env.TURSO_DATABASE_URL, process.env.TURSO_AUTH_TOKEN);
const catalog = JSON.parse(fs.readFileSync(path.join(DIR, 'catalog.json'), 'utf8'));

// ---------- מסמכים. t הוא db, או החיבור של פעולה שלמה (tx)
const marks = a => a.map(() => '?').join(',');
const SQL = { all: 'SELECT id,body FROM docs WHERE col=?', recent: "SELECT id,body FROM docs WHERE col='orders' ORDER BY at DESC LIMIT 500", put: 'INSERT INTO docs(col,id,body,at) VALUES(?,?,?,?) ON CONFLICT(col,id) DO UPDATE SET body=excluded.body' };
const map = rows => Object.fromEntries(rows.map(r => [r.id, JSON.parse(r.body)]));
const get = async (t, c, i) => { const r = await t.get('SELECT body FROM docs WHERE col=? AND id=?', c, i); return r ? JSON.parse(r.body) : null; };
const all = async (t, c) => map(await t.all(SQL.all, c));
const puts = (t, list) => { t.dirty = true; return t.many(list.map(([c, i, d]) => [SQL.put, c, i, JSON.stringify(d), Date.now()])); }; // רק בתוך tx
const put = (t, c, i, d) => puts(t, [[c, i, d]]);

// ---------- כללים
class Bad extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }
const STATUS = ['חדשה', 'בטיפול', 'מוכנה', 'בדרך', 'הושלמה', 'בוטלה'], TOOK = ['מוכנה', 'בדרך', 'הושלמה'];
const SHIP = 'משלוח', PICK = 'איסוף מהחנות', MISS = ['להתקשר אליי', 'להחליף במוצר דומה', 'לוותר עליו'], ROLES = ['owner', 'warehouse', 'courier'];
const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, n) : '';
const nn = (v, max = 1e6) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : 0;
const okId = i => typeof i === 'string' && /^[\w-]{1,64}$/.test(i) && !i.startsWith('__');
const round = n => Math.round(n * 100) / 100;

function product(at, id) { // מחיר נקבע רק כאן, לא לפי מה שהדפדפן שלח
  const p = at('products', id);
  if (p) return p.hidden ? null : { name: p.name, unit: p.unit, dep: p.dep, kg: !!p.kg, sku: p.sku || '', price: p.price, deal: p.dn > 0 && p.dp > 0 ? [p.dn, p.dp] : null, real: true };
  const b = Object.hasOwn(catalog, id) ? catalog[id] : null;
  return b && !at('settings', 'shop')?.hideAll ? b : null;
}
const DEP = { super: 'סופרמרקט', phones: 'טלפונים', toys: 'צעצועים' };
const cost = (p, n) => round(p.deal ? Math.floor(n / p.deal[0]) * p.deal[1] + n % p.deal[0] * p.price : p.price * n);
const qtyOk = (p, n) => typeof n === 'number' && (p.kg ? n >= 0.25 && n <= 50 && Number.isInteger(n * 4) : Number.isInteger(n) && n >= 1 && n <= 99);

async function newOrder(b, staff, m) {
  const ids = (Array.isArray(b.items) ? b.items : []).slice(0, 100).map(x => x?.id).filter(okId);
  const docs = new Map((await db.all(`SELECT col,id,body FROM docs WHERE (col='settings' AND id IN ('shop','club')) OR (col='products' AND id IN (${marks(ids)})) OR (col='stock' AND id IN (${marks(ids)}))`, ...ids, ...ids)).map(r => [r.col + '/' + r.id, JSON.parse(r.body)]));
  const at = (c, i) => docs.get(c + '/' + i) || null;
  if (!staff && !m && at('settings', 'club')?.must !== false) throw new Bad(401, 'refused', 'כדי להזמין צריך חשבון במועדון הלקוחות.');
  if (!okId(b.id) || b.id.length < 12) throw new Bad(400, 'invalid_argument');
  const name = str(b.name, 80), phone = str(b.phone, 20), dig = phone.replace(/\D/g, ''), way = b.way === SHIP ? SHIP : PICK, addr = way === SHIP ? str(b.addr, 160) : '';
  if (!name || dig.length < 9 || dig.length > 15 || (way === SHIP && !addr)) throw new Bad(400, 'invalid_argument');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) throw new Bad(400, 'invalid_argument');
  const seen = new Set();
  const items = b.items.map(x => {
    if (!okId(x?.id) || seen.has(x.id)) throw new Bad(400, 'invalid_argument'); seen.add(x.id);
    const p = product(at, x.id);
    if (!p || (!p.real && !staff)) throw new Bad(409, 'refused', 'אחד המוצרים בסל עדיין לא למכירה. הסירו אותו ונסו שוב.');
    if (!qtyOk(p, x.n)) throw new Bad(400, 'invalid_argument');
    const s = at('stock', x.id); if (s?.qty != null && s.qty <= 0) throw new Bad(409, 'refused', 'אחד המוצרים בסל אזל. רעננו את הדף ונסו שוב.');
    return { id: x.id, name: p.name, unit: p.unit, dep: DEP[p.dep] || '', price: p.price, n: x.n, sum: cost(p, x.n), ...(p.deal ? { deal: p.deal } : {}), ...(p.kg ? { kg: true } : {}), ...(p.sku ? { sku: p.sku } : {}), ...(str(x.note, 120) ? { note: str(x.note, 120) } : {}) };
  });
  const total = round(items.reduce((s, x) => s + x.sum, 0));
  if (typeof b.total === 'number' && Math.abs(b.total - total) > 0.011) throw new Bad(409, 'refused', 'המחיר של אחד המוצרים השתנה. רעננו את הדף ובדקו את הסכום.');
  return db.tx(async t => {
    const old = await get(t, 'orders', b.id); if (old) return { ok: true, total: old.total, discount: old.discount || 0, gifts: old.gifts || [] };
    const won = m ? (await rewards(t, m.key)).filter(w => w.ready > 0) : [], discount = round(Math.min(total, won.reduce((a, w) => a + (w.kind === 'ils' ? w.value : 0), 0))), gifts = won.filter(w => w.kind === 'gift').map(w => w.text), due = round(total - discount);
    await put(t, 'orders', b.id, { no: b.id.replace(/[^a-z0-9]/gi, '').slice(-6).toUpperCase(), at: Date.now(), name, phone, way, addr, note: str(b.note, 500), slot: str(b.slot, 60), slotAt: nn(b.slotAt, Date.now() + 8 * 864e5), miss: MISS.includes(b.miss) ? b.miss : MISS[0], lang: b.lang === 'ar' ? 'ar' : 'he', items, sub: total, total: due, ...(won.length ? { discount, gifts, rw: won.map(w => w.id), rwKey: m.key } : {}), ...(items.some(x => x.kg) ? { est: true } : {}), terms: b.terms === true, status: 'חדשה' });
    if (m) await t.many([...won.map(w => ['INSERT OR IGNORE INTO rused VALUES(?,?,?)', b.id, w.id, m.key]), ['INSERT OR IGNORE INTO morders VALUES(?,?)', b.id, m.key], ['DELETE FROM mcarts WHERE key=?', m.key]]);
    return { ok: true, total: due, discount, gifts };
  });
}
async function outs(t) { const o = Object.entries(await all(t, 'stock')).filter(([, s]) => s.qty != null && s.qty <= 0).map(([i]) => i); await put(t, 'settings', 'stock', { out: o }); }
async function patchOrder(t, role, id, b, extra) {
  const o = await get(t, 'orders', id); if (!o) throw new Bad(404, 'not_found');
  const to = b.status; if (!STATUS.includes(to)) throw new Bad(400, 'invalid_argument');
  const allow = role === 'owner' || (role === 'courier' && o.way === SHIP && TOOK.includes(o.status) && TOOK.includes(to)) ||
    (role === 'warehouse' && ['חדשה', 'בטיפול', 'מוכנה'].includes(o.status) && (to === 'בטיפול' || to === 'מוכנה' || (to === 'הושלמה' && o.way !== SHIP)));
  if (!allow) throw new Bad(403, 'forbidden');
  const n = { ...o, status: to }, now = Date.now(), took = TOOK.includes(to);
  if (took && o.est) { // פירות וירקות: המחיר הסופי לפי השקילה במחסן
    n.items = o.items.map(x => { if (!x.kg) return x; const w = b.weights?.[x.id]; if (typeof w !== 'number' || !(w >= 0.01 && w <= 100)) throw new Bad(400, 'refused', 'חסרה שקילה של ' + x.name + '.'); const g = Math.round(w * 1000) / 1000; return { ...x, asked: x.n, n: g, sum: cost({ price: x.price, deal: x.deal }, g) }; });
    n.sub = round(n.items.reduce((a, x) => a + x.sum, 0)); n.total = round(Math.max(0, n.sub - (o.discount || 0))); n.est = false; }
  if (o.rw && (to === 'בוטלה') !== (o.status === 'בוטלה')) await t.many(o.rw.map(r => to === 'בוטלה' ? ['DELETE FROM rused WHERE id=? AND rule=?', id, r] : ['INSERT OR IGNORE INTO rused VALUES(?,?,?)', id, r, o.rwKey]));
  if (to === 'בוטלה') delete n.cancelReq;
  if (to === 'הושלמה') n.doneAt = now; else { delete n.doneAt; delete n.paid; }
  if (to === 'הושלמה' && ['מזומן', 'אחר'].includes(b.paid)) n.paid = b.paid;
  if (to === 'בדרך') n.outAt = now; if (b.fail === true) n.fail = true;
  if (took !== !!o.stocked) { n.stocked = took; const ids = n.items.map(x => x.id), stock = map(await t.all(`SELECT id,body FROM docs WHERE col='stock' AND id IN (${marks(ids)})`, ...ids));
    await puts(t, n.items.filter(x => stock[x.id]?.qty != null).map(x => ['stock', x.id, { ...stock[x.id], qty: Math.round((stock[x.id].qty + (took ? -x.n : x.n)) * 1000) / 1000 }])); await outs(t); }
  await put(t, 'orders', id, { ...n, ...extra }); return { ok: true };
}
function write(role, col, id, b) {
  if (!okId(id) || !['owner', 'warehouse'].includes(role)) throw new Bad(403, 'forbidden');
  const opt = (v, min = 0) => v === null || v === undefined ? null : typeof v === 'number' && Number.isFinite(v) && v >= min && v < 1e6 ? round(v) : (() => { throw new Bad(400, 'invalid_argument'); })();
  return db.tx(async t => {
    if (col === 'stock') { await put(t, 'stock', id, { qty: opt(b.qty, -9999), min: opt(b.min), cost: opt(b.cost), memo: str(b.memo, 300) }); await outs(t); }
    else if (col === 'products') { const d = { name: str(b.name, 80), ar: str(b.ar, 80), dep: b.dep, cat: str(b.cat, 40), unit: str(b.unit, 40), price: round(nn(b.price)), dn: Math.floor(nn(b.dn, 999)), dp: round(nn(b.dp)), img: /^[\w-]+\.jpg$/.test(b.img || '') ? b.img : '', hidden: b.hidden === true, kg: b.kg === true, sku: str(b.sku, 40).replace(/[^\w.-]/g, ''), note: str(b.note, 500), noteAr: str(b.noteAr, 500), more: (Array.isArray(b.more) ? b.more : []).filter(x => /^[\w-]+\.jpg$/.test(x)).slice(0, 7), at: Date.now() };
      if (d.sku && Object.entries(await all(t, 'products')).some(([i, x]) => i !== id && x.sku === d.sku)) throw new Bad(409, 'refused', 'המק״ט כבר שייך למוצר אחר.');
      if (!d.name || !Object.hasOwn(DEP, d.dep) || !(d.price > 0) || (d.dn > 0 && !(d.dp > 0 && d.dp < d.dn * d.price))) throw new Bad(400, 'invalid_argument'); await put(t, 'products', id, d); }
    else if (col === 'settings' && id === 'shop' && role === 'owner') await put(t, 'settings', 'shop', { hideAll: b.hideAll === true });
    else if (col === 'settings' && id === 'club' && role === 'owner') { const rules = (Array.isArray(b.rules) ? b.rules : []).slice(0, 10).map(x => ({ id: okId(x.id) ? x.id : crypto.randomBytes(5).toString('hex'), at: Math.floor(nn(x.at, 1000)), min: round(nn(x.min, 1e5)), kind: x.kind === 'ils' ? 'ils' : 'gift', value: round(nn(x.value, 1e4)), text: str(x.text, 80), ar: str(x.ar, 80) }));
      if (rules.some(x => x.at < 1 || (x.kind === 'ils' ? !(x.value > 0) : !x.text))) throw new Bad(400, 'invalid', 'בכל מתנה צריך מספר קניות, ותיאור או סכום.'); await put(t, 'settings', 'club', { rules, must: b.must !== false }); }
    else if (col === 'settings' && id === 'login' && role === 'owner') { const g = str(b.google, 200), a = str(b.apple, 120); if (g && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(g)) throw new Bad(400, 'invalid', 'ה-Client ID של Google צריך להסתיים ב-apps.googleusercontent.com.'); if (a && !/^[\w-]+(\.[\w-]+)+$/.test(a)) throw new Bad(400, 'invalid', 'ה-Services ID של Apple לא תקין.'); await put(t, 'settings', 'login', { google: g, apple: a }); }
    else if (col === 'settings' && id === 'business' && role === 'owner') await put(t, 'settings', 'business', { name: str(b.name, 100), num: str(b.num, 20), email: str(b.email, 120) });
    else throw new Bad(403, 'forbidden');
    return { ok: true }; });
}
async function view(role) { // הגרסה נקראת לפני הנתונים: אם משהו השתנה באמצע, הדפדפן יבקש שוב
  const [v, p, s, o, k] = (await db.many([["SELECT v FROM meta WHERE k='rev'"], [SQL.all, 'products'], [SQL.all, 'settings'], ...(role ? [[SQL.recent]] : []), ...(role && role !== 'courier' ? [[SQL.all, 'stock']] : [])])).map(x => x.rows);
  const r = { rev: v[0].v, products: map(p), settings: map(s) };
  if (role === 'owner' || role === 'warehouse') { r.orders = map(o); r.stock = map(k); }
  if (role === 'courier') { const t = Date.now() - 24 * 36e5; r.orders = Object.fromEntries(Object.entries(map(o)).filter(([, x]) => x.way === SHIP && (x.status === 'מוכנה' || x.status === 'בדרך' || (x.status === 'הושלמה' && x.doneAt > t)))); r.stock = {}; }
  return r;
}

// ---------- כניסה
const users = () => db.all('SELECT name,role FROM users ORDER BY role,name');
async function newUser(name, role, pass) {
  name = str(name, 40); if (!/^[\p{L}\p{N} ._-]{2,40}$/u.test(name) || !ROLES.includes(role)) throw new Bad(400, 'invalid', 'שם או תפקיד לא תקינים.');
  if (typeof pass !== 'string' || pass.length < 10 || pass.length > 200) throw new Bad(400, 'invalid', 'הסיסמה צריכה להיות באורך 10 תווים לפחות.');
  return { name, role, ...await secret(pass) };
}
async function secret(pass) { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: (await scrypt(pass, salt, 64)).toString('hex') }; }
async function match(u, pass) { const h = await scrypt(String(pass ?? '').slice(0, 200), u?.salt || 'x', 64); return !!u && crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex')); }
async function check(name, pass) { const u = await db.get('SELECT * FROM users WHERE name=?', str(name, 40)); return await match(u, pass) ? u : null; }
const cookie = (n, v, age) => `${n}=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${SECURE ? '; Secure' : ''}`;
async function session(res, name) { const t = crypto.randomBytes(32).toString('hex'); await db.many([['DELETE FROM sessions WHERE until<?', Date.now()], ['INSERT INTO sessions VALUES(?,?,?)', sha(t), name, Date.now() + 14 * 864e5]]); res.setHeader('Set-Cookie', cookie('kastil', t, 14 * 86400)); }
const token = req => /(?:^|;\s*)kastil=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
const who = async req => { const t = token(req); return t ? await db.get('SELECT u.name,u.role FROM sessions s JOIN users u ON u.name=s.name WHERE s.token=? AND s.until>?', sha(t), Date.now()) || null : null; };
// מגבלת ניסיונות, משותפת לכל השרתים. נשמר רק קוד מוצפן, לא הכתובת או הטלפון
async function limit(key, max, ms) { const n = Date.now();
  const r = await db.get('INSERT INTO limits(k,c,until) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET c=CASE WHEN until<? THEN 1 ELSE c+1 END, until=CASE WHEN until<? THEN excluded.until ELSE until END RETURNING c', sha('limit ' + key), n + ms, n, n);
  if (crypto.randomInt(100) === 0) await db.run('DELETE FROM limits WHERE until<?', n);
  if (r.c > max) throw new Bad(429, 'refused', 'יותר מדי ניסיונות. נסו שוב מאוחר יותר.'); }
const unlimit = key => db.run('DELETE FROM limits WHERE k=?', sha('limit ' + key));
const ip = req => (process.env.VERCEL && String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || '').split(',')[0].trim()) || req.socket?.remoteAddress || '?';

// ---------- מועדון לקוחות. הטלפון לא מאומת ב-SMS, לכן חשבון רואה רק הזמנות שנעשו בו או שהמזהה הסודי שלהן ברשותו
const tel = v => { let d = String(v ?? '').replace(/\D/g, ''); if (d.startsWith('972')) d = '0' + d.slice(3); return d.length >= 9 && d.length <= 15 ? d : ''; };
const ident = v => { const t = str(v, 120).toLowerCase(); return t.includes('@') ? (/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/.test(t) ? t : '') : tel(t); };
const mtoken = req => /(?:^|;\s*)kmember=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
const whoM = async req => { const t = mtoken(req); return t ? await db.get('SELECT m.* FROM msessions s JOIN members m ON m.key=s.key WHERE s.token=? AND s.until>?', sha(t), Date.now()) || null : null; };
async function msession(key) { const t = crypto.randomBytes(32).toString('hex'); await db.many([['DELETE FROM msessions WHERE until<?', Date.now()], ['INSERT INTO msessions VALUES(?,?,?)', sha(t), key, Date.now() + 90 * 864e5]]); return cookie('kmember', t, 90 * 86400); }
const secretIds = (ids, max) => (Array.isArray(ids) ? ids : []).slice(0, max).filter(i => okId(i) && i.length >= 12);
const link = (key, ids) => { ids = secretIds(ids, 21); return ids.length ? db.run(`INSERT OR IGNORE INTO morders(id,key) SELECT id,? FROM docs WHERE col='orders' AND id IN (${marks(ids)})`, key, ...ids) : null; };
const MINE = "SELECT d.id,d.body FROM morders m JOIN docs d ON d.col='orders' AND d.id=m.id WHERE m.key=? ORDER BY d.at DESC";
const count = (rules, orders, used) => { const done = orders.filter(o => o.status === 'הושלמה'); return (rules || []).map(w => { const c = done.filter(o => (o.sub ?? o.total) >= w.min).length; return { ...w, count: c, left: w.at - c % w.at, ready: Math.max(0, Math.floor(c / w.at) - (used[w.id] || 0)) }; }); };
const clubOf = key => [['SELECT body FROM docs WHERE col=? AND id=?', 'settings', 'club'], [MINE, key], ['SELECT rule,count(*) n FROM rused WHERE key=? GROUP BY rule', key]];
const sumUp = ([c, o, u]) => ({ orders: o.rows.map(r => [r.id, JSON.parse(r.body)]), rewards: count(c.rows[0] && JSON.parse(c.rows[0].body).rules, o.rows.map(r => JSON.parse(r.body)), Object.fromEntries(u.rows.map(r => [r.rule, r.n]))) });
const rewards = async (t, key) => sumUp(await t.many(clubOf(key))).rewards;
const LEVEL = (n, last) => last && Date.now() - last > 60 * 864e5 ? 'לא פעיל' : n >= 5 ? 'קבוע' : n >= 2 ? 'חוזר' : 'חדש';
async function customers(one) { // לקוח = מספר טלפון שהזמין, או חבר מועדון
  const [os, ms, ls, cs, club, us] = (await db.many([["SELECT id,body FROM docs WHERE col='orders' ORDER BY at"], ['SELECT * FROM members ORDER BY rowid'], ['SELECT id,key FROM morders ORDER BY rowid'], ['SELECT * FROM mcarts'], ['SELECT body FROM docs WHERE col=? AND id=?', 'settings', 'club'], ['SELECT key,rule,count(*) n FROM rused GROUP BY key,rule']])).map(x => x.rows);
  const g = new Map(), at = k => g.get(k) || g.set(k, { key: k, name: '', phone: '', orders: [], members: [] }).get(k), where = {}, byId = {}, links = {}, carts = Object.fromEntries(cs.map(c => [c.key, { cart: JSON.parse(c.body), at: c.at }]));
  for (const r of os) { const o = JSON.parse(r.body), k = tel(o.phone) || o.phone, c = at(k); where[r.id] = k; byId[r.id] = o; c.name = o.name; c.phone = o.phone; if (o.addr) c.addr = o.addr; c.orders.push({ id: r.id, ...o }); }
  for (const l of ls) if (where[l.id]) (links[l.key] ||= []).push(l.id);
  const rules = club[0] && JSON.parse(club[0].body).rules;
  for (const m of ms) { const mine = links[m.key] || [], l = mine.length ? where[mine.at(-1)] : '', c = at(m.key.includes('@') ? l || m.key : m.key); c.name ||= m.name; c.members.push({ id: m.key, name: m.name, marketing: !!m.marketing, at: m.at, cart: carts[m.key] || null, ...(one ? { rewards: count(rules, mine.map(i => byId[i]), Object.fromEntries(us.filter(u => u.key === m.key).map(u => [u.rule, u.n]))) } : {}) }); }
  const a = [...g.values()].map(c => { const ok = c.orders.filter(o => o.status === 'הושלמה'), last = c.orders.at(-1)?.at || 0, open = c.orders.filter(o => !['הושלמה', 'בוטלה'].includes(o.status)).length, spent = round(ok.reduce((t, o) => t + o.total, 0)); return { ...c, n: c.orders.length, done: ok.length, spent, last, open, level: LEVEL(ok.length, last) }; }).sort((x, y) => y.last - x.last);
  if (one) { const c = a.find(x => x.key === one); return c ? { ...c, orders: c.orders.reverse().slice(0, 100) } : null; }
  return a.slice(0, 5000).map(({ orders, ...c }) => c); }
const askCancel = (id, reason) => db.tx(async t => { const o = await get(t, 'orders', id); if (!o) throw new Bad(404, 'not_found');
  if (o.status === 'בוטלה') return { done: true };
  if (o.status === 'חדשה') { await patchOrder(t, 'owner', id, { status: 'בוטלה' }, { byCustomer: true, reason }); return { done: true }; }
  await put(t, 'orders', id, { ...o, cancelReq: { at: Date.now(), reason } }); return { done: false }; });
const pub = (id, o) => ({ discount: o.discount || 0, gifts: o.gifts || [], est: !!o.est, cancelReq: !!o.cancelReq, id, no: o.no, at: o.at, status: o.status, way: o.way, slot: o.slot, slotAt: o.slotAt, total: o.total, doneAt: o.doneAt, items: o.items.map(x => ({ id: x.id, name: x.name, unit: x.unit, n: x.n, kg: !!x.kg, sum: x.sum, note: x.note })) });
const ordersOf = async key => (await db.all(MINE + ' LIMIT 30', key)).map(r => [r.id, JSON.parse(r.body)]);
const isOauth = async (t, key) => !!await t.get('SELECT 1 x FROM moauth WHERE key=? LIMIT 1', key);
async function profile(m) { const r = await db.many([...clubOf(m.key), ['SELECT body FROM mcarts WHERE key=?', m.key], ['SELECT 1 x FROM moauth WHERE key=? LIMIT 1', m.key]]), s = sumUp(r), o = s.orders.map(x => x[1]);
  return { oauth: !!r[4].rows.length, rewards: s.rewards, cart: r[3].rows[0] ? JSON.parse(r[3].rows[0].body) : null, id: m.key, name: m.name, phone: m.key.includes('@') ? o[0]?.phone || '' : m.key, marketing: !!m.marketing, addr: o.slice(0, 30).find(x => x.addr)?.addr || '' }; }
async function memberRoute(req, res, p, m, out) {
  if (p === '/api/member/track' && m === 'POST') { await limit('t' + ip(req), 400, 9e5); const ids = secretIds((await json(req)).ids, 20); if (!ids.length) return out({ orders: [] }); const o = map(await db.all(`SELECT id,body FROM docs WHERE col='orders' AND id IN (${marks(ids)})`, ...ids)); return out({ orders: ids.filter(i => o[i]).map(i => pub(i, o[i])) }); }
  if (p === '/api/member/cancel' && m === 'POST') { await limit('c' + ip(req), 20, 36e5); const b = await json(req), reason = str(b.reason, 300); let id = secretIds([b.id], 1)[0]; if (id && !await get(db, 'orders', id)) id = null;
    if (!id && b.no) { const no = str(b.no, 10).toUpperCase(), ph = tel(b.phone); id = ph && Object.entries(map(await db.all(SQL.recent))).find(([, x]) => x.no === no && tel(x.phone) === ph)?.[0]; }
    if (!id) throw new Bad(404, 'invalid', 'לא מצאנו הזמנה עם הפרטים האלה. בדקו אותם, או התקשרו לחנות.'); return out(await askCancel(id, reason)); }
  if (p === '/api/member/join' && m === 'POST') { const b = await json(req); await limit('j' + ip(req), 10, 36e5); const key = ident(b.login), name = str(b.name, 80);
    if (!key || !name) throw new Bad(400, 'invalid', 'כתבו שם, וטלפון או מייל תקינים.');
    if (typeof b.pass !== 'string' || b.pass.length < 8 || b.pass.length > 200) throw new Bad(400, 'invalid', 'הסיסמה צריכה להיות באורך 8 תווים לפחות.');
    const s = await secret(b.pass), now = Date.now(), mk = b.marketing === true;
    if (!(await db.run('INSERT OR IGNORE INTO members VALUES(?,?,?,?,?,?,?)', key, name, s.salt, s.hash, mk ? 1 : 0, mk ? now : null, now)).changes) throw new Bad(409, 'invalid', 'הפרטים כבר רשומים במועדון. נסו להיכנס, או התקשרו לחנות.');
    await link(key, b.orders); res.setHeader('Set-Cookie', await msession(key)); return out(await profile({ key, name, marketing: mk })); }
  if (p === '/api/member/login' && m === 'POST') { const b = await json(req), key = ident(b.login); await limit('ml' + ip(req), 20, 9e5); await limit('mp' + key, 10, 9e5); const u = await db.get('SELECT * FROM members WHERE key=?', key);
    if (!await match(u, b.pass)) throw new Bad(401, 'invalid', 'הפרטים או הסיסמה לא נכונים.');
    await unlimit('mp' + key); await link(key, b.orders); res.setHeader('Set-Cookie', await msession(key)); return out(await profile(u)); }
  if (p === '/api/member/logout' && m === 'POST') { const t = mtoken(req); if (t) await db.run('DELETE FROM msessions WHERE token=?', sha(t)); res.setHeader('Set-Cookie', cookie('kmember', '', 0)); return out({ ok: true }); }
  const me = await whoM(req); if (!me) throw new Bad(401, 'not_granted');
  if (p === '/api/member' && m === 'PATCH') { const b = await json(req), mk = b.marketing === true; await db.run('UPDATE members SET marketing=?,consent_at=? WHERE key=?', mk ? 1 : 0, mk ? Date.now() : null, me.key); return out({ ok: true }); }
  if (p === '/api/member/cart' && m === 'POST') { const b = await json(req), c = {}; for (const [k, n] of Object.entries(b.cart || {}).slice(0, 100)) if (okId(k) && typeof n === 'number' && n > 0 && n <= 99) c[k] = n;
    if (Object.keys(c).length) await db.run('INSERT INTO mcarts VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body,at=excluded.at', me.key, JSON.stringify(c), Date.now()); else await db.run('DELETE FROM mcarts WHERE key=?', me.key); return out({ ok: true }); }
  if (p === '/api/member' && m === 'DELETE') { const b = await json(req); await limit('md' + me.key, 10, 9e5); if (!await isOauth(db, me.key) && !await match(me, b.pass)) throw new Bad(403, 'invalid', 'הסיסמה לא נכונה.'); await wipe(me.key); res.setHeader('Set-Cookie', cookie('kmember', '', 0)); return out({ ok: true }); }
  throw new Bad(404, 'not_found');
}
const wipe = key => db.tx(t => t.many(['msessions', 'morders', 'mcarts', 'rused', 'moauth', 'members'].map(x => [`DELETE FROM ${x} WHERE key=?`, key])));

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
async function oauthStart(req, res, p, back) { const id = (await get(db, 'settings', 'login'))?.[p]; if (!id) throw new Bad(404, 'not_found'); await limit('oa' + ip(req), 40, 9e5); const state = crypto.randomBytes(24).toString('hex'), nonce = sha('n' + state);
  res.setHeader('Set-Cookie', ocookie(state + (back === 'cart' ? 'c' : 'o'), 600)); const q2 = new URLSearchParams({ client_id: id, redirect_uri: `${origin(req)}/auth/${p}/callback`, response_type: IDP[p].type, response_mode: 'form_post', scope: IDP[p].scope, state, nonce, ...(p === 'google' ? { prompt: 'select_account' } : {}) }); res.writeHead(302, { Location: IDP[p].url + '?' + q2, 'Cache-Control': 'no-store' }); res.end(); }
async function oauthBack(req, res, p) { const go = (where, ck) => { res.setHeader('Set-Cookie', [ocookie('', 0), ...(ck ? [ck] : [])]); res.writeHead(303, { Location: '/#' + where, 'Cache-Control': 'no-store' }); res.end(); };
  await limit('ob' + ip(req), 40, 9e5); const f = new URLSearchParams((await body(req, 65536)).toString('utf8')), m = /(?:^|;\s*)koauth=([0-9a-f]{48})([co])/.exec(req.headers.cookie || ''), aud = (await get(db, 'settings', 'login'))?.[p];
  if (!m || !aud || f.get('state') !== m[1]) return go('login-failed'); const where = m[2] === 'c' ? 'cart' : 'orders'; if (f.get('error')) return go(where);
  let c; try { c = await idToken(p, f.get('id_token'), aud, sha('n' + m[1])); } catch (e) { console.error('oauth', p, e.message); return go('login-failed'); }
  const mail = ident(c.email_verified === true || c.email_verified === 'true' ? String(c.email || '') : ''), who2 = p + ':' + c.sub; let key = (await db.get('SELECT key FROM moauth WHERE who=?', who2))?.key;
  if (!key) { if (!mail.includes('@')) return go('login-failed'); let nm = str(c.name, 80); try { const u = JSON.parse(f.get('user') || '{}').name; nm ||= str([u?.firstName, u?.lastName].filter(Boolean).join(' '), 80); } catch {}
    key = mail; const salt = crypto.randomBytes(16).toString('hex'), junk = crypto.randomBytes(64).toString('hex');
    await db.tx(async t => { const fresh = (await t.run('INSERT OR IGNORE INTO members VALUES(?,?,?,?,0,NULL,?)', key, nm || mail.split('@')[0], salt, junk, Date.now())).changes;
      if (!fresh && !await isOauth(t, key)) await t.many([['UPDATE members SET salt=?,hash=? WHERE key=?', salt, junk, key], ['DELETE FROM msessions WHERE key=?', key]]); // המייל אומת עכשיו לראשונה: סיסמה ישנה שנקבעה בלי אימות מתבטלת
      await t.run('INSERT OR IGNORE INTO moauth VALUES(?,?)', who2, key); }); }
  return go(where, await msession(key)); }

// ---------- גיבוי מלא למנהל: שורה לכל רשומה, כולל תמונות
async function backup(res) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="castle-online-${new Date().toISOString().slice(0, 10)}.backup"` });
  const line = async o => { if (!res.write(JSON.stringify(o) + '\n')) await new Promise(r => res.once('drain', r)); };
  await line({ castle: 1, at: Date.now() });
  for (const [t, cols] of Object.entries(TABLES)) for (const r of await db.all(`SELECT ${cols.join(',')} FROM ${t} ORDER BY rowid`)) await line([t, ...cols.map(c => r[c])]);
  for (const { id } of await db.all('SELECT id FROM images')) { const r = await db.get('SELECT data,at FROM images WHERE id=?', id); await line(['images', id, r.data.toString('base64'), r.at]); }
  await line({ end: true }); res.end();
}

// ---------- HTTP
const read = f => fs.readFileSync(path.join(DIR, 'web', f)), page = read('index.html').toString('utf8'), appjs = read('app.js'), teamjs = read('team.js'), team = read('team.html');
const hashes = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
const CSP = `default-src 'none'; script-src 'self' ${hashes}; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
function body(req, max) { return new Promise((ok, no) => { const a = []; let n = 0; req.on('data', c => { n += c.length; if (n > max) { no(new Bad(413, 'too_large')); req.pause(); } else a.push(c); }); req.on('end', () => ok(Buffer.concat(a))); req.on('error', no); }); }
const json = async (req, max = 65536) => { if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Bad(415, 'invalid_argument'); let b; try { b = JSON.parse(await body(req, max)); } catch (e) { if (e instanceof Bad) throw e; throw new Bad(400, 'invalid_argument'); } if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Bad(400, 'invalid_argument'); return b; };
const owner = u => { if (u?.role !== 'owner') throw new Bad(403, 'forbidden'); };

async function route(req, res) {
  const url = new URL(req.url, 'http://x'), m = req.method, p = url.searchParams.has('__path') ? '/' + url.searchParams.get('__path').replace(/^\/+/, '') : url.pathname;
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
    if (g) { const f = await db.get('SELECT data FROM images WHERE id=?', g[1]); if (!f) throw new Bad(404, 'not_found'); return send(200, 'image/jpeg', f.data, { 'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable' }); }
    if (p === '/api/me') { const u = await who(req); return out({ role: u?.role || null, name: u?.name || null, setup: !u && !(await users()).length }); }
    if (p === '/api/data') { const v = url.searchParams.get('rev'); if (v) { const r = await db.get("SELECT v FROM meta WHERE k='rev'"); if (String(r.v) === v) return out({ rev: r.v }); } return out(await view((await who(req))?.role)); }
    if (p === '/api/member') { const u = await whoM(req); return out({ member: u ? await profile(u) : null }); }
    if (p === '/api/member/orders') { const u = await whoM(req); if (!u) throw new Bad(401, 'not_granted'); return out({ orders: (await ordersOf(u.key)).map(x => pub(...x)) }); }
    if (p === '/api/customers') { owner(await who(req)); return out({ customers: await customers() }); }
    if (p === '/api/members') { owner(await who(req)); return out({ members: await db.all("SELECT m.key id,m.name,m.marketing,m.at,(SELECT count(*) FROM morders o WHERE o.key=m.key) n,(SELECT max(d.at) FROM morders o JOIN docs d ON d.col='orders' AND d.id=o.id WHERE o.key=m.key) last,(SELECT coalesce(sum(json_extract(d.body,'$.total')),0) FROM morders o JOIN docs d ON d.col='orders' AND d.id=o.id WHERE o.key=m.key AND json_extract(d.body,'$.status')='הושלמה') spent FROM members m ORDER BY m.at DESC LIMIT 2000") }); }
    if (p === '/api/users') { owner(await who(req)); return out({ users: await users() }); }
    if (p === '/api/backup' && m === 'GET') { owner(await who(req)); return backup(res); }
    throw new Bad(404, 'not_found');
  }
  const ob = /^\/auth\/(google|apple)\/callback$/.exec(p); if (ob && m === 'POST') return oauthBack(req, res, ob[1]);
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) throw new Bad(405, 'invalid_argument');
  // בקשות שמשנות משהו מתקבלות רק מהאתר עצמו
  let host; try { host = new URL(req.headers.origin).host; } catch {} if (host !== req.headers.host || req.headers['x-kastil'] !== '1') throw new Bad(403, 'forbidden');
  if (p === '/api/member' || p.startsWith('/api/member/')) return memberRoute(req, res, p, m, out);
  if (p === '/api/login' && m === 'POST') { const b = await json(req); await limit('l' + ip(req), 20, 9e5); await limit('n' + str(b.name, 40), 10, 9e5);
    if (!(await users()).length) { const code = process.env.SETUP_CODE || ''; if (code.length < 12 || !crypto.timingSafeEqual(Buffer.from(sha(String(b.code ?? ''))), Buffer.from(sha(code)))) throw new Bad(403, 'invalid', 'קוד ההקמה לא נכון.'); const u = await newUser(b.name, 'owner', b.pass); if (!(await db.run('INSERT INTO users SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users)', u.name, u.role, u.salt, u.hash)).changes) throw new Bad(409, 'invalid'); await session(res, u.name); return out({ role: 'owner' }); }
    const u = await check(b.name, b.pass); if (!u) throw new Bad(401, 'invalid', 'השם או הסיסמה לא נכונים.'); await unlimit('n' + u.name); await session(res, u.name); return out({ role: u.role }); }
  if (p === '/api/logout' && m === 'POST') { const t = token(req); if (t) await db.run('DELETE FROM sessions WHERE token=?', sha(t)); res.setHeader('Set-Cookie', cookie('kastil', '', 0)); return out({ ok: true }); }
  const me = await who(req), role = me?.role;
  if (p === '/api/orders' && m === 'POST') { await limit('o' + ip(req), 30, 36e5); await limit('all', 600, 36e5); return out(await newOrder(await json(req), !!role, await whoM(req))); }
  if (!role) throw new Bad(401, 'not_granted');
  let g;
  if ((g = /^\/api\/orders\/([\w-]+)$/.exec(p)) && m === 'PATCH') { const b = await json(req); return out(await db.tx(t => patchOrder(t, role, g[1], b))); }
  if ((g = /^\/api\/doc\/(stock|products|settings)\/([\w-]+)$/.exec(p)) && m === 'PUT') return out(await write(role, g[1], g[2], await json(req)));
  if (p === '/api/upload' && m === 'POST') { if (role === 'courier') throw new Bad(403, 'forbidden'); const b = await body(req, 4e6); if (b.length < 100 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) throw new Bad(415, 'unsupported_type'); const id = crypto.randomBytes(12).toString('hex') + '.jpg'; await db.run('INSERT INTO images VALUES(?,?,?)', id, b, Date.now()); return out({ id, url: '/_blob/' + id }); }
  if (p === '/api/password' && m === 'POST') { const b = await json(req); await limit('p' + me.name, 10, 9e5); if (!await check(me.name, b.old)) throw new Bad(403, 'invalid', 'הסיסמה הנוכחית לא נכונה.'); const u = await newUser(me.name, role, b.pass); await db.tx(t => t.many([['UPDATE users SET salt=?,hash=? WHERE name=?', u.salt, u.hash, me.name], ['DELETE FROM sessions WHERE name=?', me.name]])); await session(res, me.name); return out({ ok: true }); }
  owner(me);
  if (p === '/api/users' && m === 'POST') { const b = await json(req), u = await newUser(b.name, b.role, b.pass); if (!(await db.run('INSERT OR IGNORE INTO users VALUES(?,?,?,?)', u.name, u.role, u.salt, u.hash)).changes) throw new Bad(409, 'invalid', 'השם כבר קיים.'); return out({ ok: true }); }
  if (p === '/api/customers/get' && m === 'POST') { const c = await customers(str((await json(req)).key, 120)); if (!c) throw new Bad(404, 'not_found'); return out({ customer: c, names: { ...Object.fromEntries(Object.entries(catalog).map(([i, x]) => [i, x.name])), ...Object.fromEntries(Object.entries(await all(db, 'products')).map(([i, x]) => [i, x.name])) } }); }
  if (p === '/api/members/reset' && m === 'POST') { const key = ident((await json(req)).id), pass = String(crypto.randomInt(10000000, 99999999)), s = await secret(pass); if (!(await db.run('UPDATE members SET salt=?,hash=? WHERE key=?', s.salt, s.hash, key)).changes) throw new Bad(404, 'not_found'); await db.run('DELETE FROM msessions WHERE key=?', key); return out({ pass }); }
  if (p === '/api/members' && m === 'DELETE') { await wipe(ident((await json(req)).id)); return out({ ok: true }); }
  if (p === '/api/users' && m === 'DELETE') { const b = await json(req), name = str(b.name, 40); if (name === me.name) throw new Bad(400, 'invalid', 'אי אפשר למחוק את עצמך.'); await db.tx(t => t.many([['DELETE FROM sessions WHERE name=?', name], ['DELETE FROM users WHERE name=?', name]])); return out({ ok: true }); }
  throw new Bad(404, 'not_found');
}
const HEAD = { 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()', ...(SECURE ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}) };
export default async function handler(req, res) {
  for (const [k, v] of Object.entries(HEAD)) res.setHeader(k, v);
  try { await route(req, res); } catch (e) { const k = e instanceof Bad; if (!k) console.error(e);
    if (res.headersSent) return res.destroy();
    res.writeHead(k ? e.status : 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ code: k ? e.code : 'unavailable', message: k ? e.message : 'error' })); }
}
