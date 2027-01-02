// אותן בדיקות על השרת הישן ועל גרסת Vercel. שימוש: node tools/test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
const HERE = import.meta.dirname, OLD = path.join(HERE, '../../server.mjs'), CODE = 'setup-code-123456';
let bad = 0, n = 0; const wait = ms => new Promise(r => setTimeout(r, ms));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), OID = 'http://127.0.0.1:3221';
const idp = http.createServer((q, s) => s.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] }))).listen(3221, '127.0.0.1');
const jwt = c => { const e = o => Buffer.from(JSON.stringify(o)).toString('base64url'), h = e({ alg: 'RS256', kid: 'k1' }) + '.' + e(c); return h + '.' + crypto.sign('RSA-SHA256', Buffer.from(h), keys.privateKey).toString('base64url'); };

async function run(label, base, isNew) {
  const ok = (name, c, info) => { n++; if (!c) { bad++; console.log(`  FAIL [${label}] ${name}`, info === undefined ? '' : JSON.stringify(info).slice(0, 300)); } };
  let addr = 0; const user = () => { const jar = {}, me = `10.0.${++addr >> 8}.${addr & 255}`;
    const f = async (m, u, b, h = {}) => { const raw = Buffer.isBuffer(b); const r = await fetch(base + u, { method: m, redirect: 'manual', headers: { Origin: base, 'X-Kastil': '1', 'cf-connecting-ip': me, 'x-vercel-forwarded-for': me, Cookie: Object.entries(jar).map(x => x.join('=')).join('; '), ...(b !== undefined ? { 'Content-Type': raw ? 'image/jpeg' : 'application/json' } : {}), ...h }, body: b === undefined ? undefined : raw || typeof b === 'string' ? b : JSON.stringify(b) });
      for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (v) jar[k] = v; else delete jar[k]; }
      const t = Buffer.from(await r.arrayBuffer()); let d; try { d = JSON.parse(t); } catch {} return { s: r.status, d, t, h: r.headers }; };
    f.jar = jar; return f; };
  const id = () => crypto.randomBytes(10).toString('hex');
  const any = user(), own = user(), wh = user(), co = user();
  const P = { super: 'dep' }; void P;
  const prod = (o = {}) => ({ name: 'חלב', ar: 'حليب', dep: 'super', cat: 'חלב', unit: '1 ליטר', price: 7, dn: 0, dp: 0, img: '', more: [], ...o });
  const order = (items, o = {}) => ({ id: id(), name: 'דנה', phone: '0501234567', way: 'איסוף מהחנות', items, terms: true, ...o });

  // הקמה וכניסה
  ok('home', (await any('GET', '/')).s === 200); ok('csp', /script-src 'self' 'sha256-/.test((await any('GET', '/')).h.get('content-security-policy')));
  ok('setup flag', (await any('GET', '/api/me')).d.setup === true);
  ok('wrong setup code', (await own('POST', '/api/login', { name: 'בעלים', pass: 'owner-pass-1', code: 'x' })).s === 403);
  ok('setup', (await own('POST', '/api/login', { name: 'בעלים', pass: 'owner-pass-1', code: CODE })).d?.role === 'owner');
  ok('setup closed', (await any('POST', '/api/login', { name: 'אחר', pass: 'owner-pass-2', code: CODE })).s === 401);
  ok('me', (await own('GET', '/api/me')).d.role === 'owner');
  for (const [u, r, p] of [[wh, 'warehouse', 'מחסן'], [co, 'courier', 'שליח']]) { ok('add ' + r, (await own('POST', '/api/users', { name: p, role: r, pass: 'staff-pass-1' })).s === 200); ok('login ' + r, (await u('POST', '/api/login', { name: p, pass: 'staff-pass-1' })).d?.role === r); }
  ok('dup user', (await own('POST', '/api/users', { name: 'מחסן', role: 'courier', pass: 'staff-pass-1' })).s === 409);
  ok('no origin', (await own('POST', '/api/logout', {}, { Origin: 'https://evil.example' })).s === 403); ok('no header', (await own('POST', '/api/logout', {}, { 'X-Kastil': '' })).s === 403);
  for (const u of ['/api/users', '/api/customers', '/api/members']) { ok('anon ' + u, (await any('GET', u)).s === 403); ok('wh ' + u, (await wh('GET', u)).s === 403); }

  // מוצרים ומלאי
  ok('product', (await own('PUT', '/api/doc/products/milk', prod({ sku: '111' }))).s === 200);
  ok('deal', (await wh('PUT', '/api/doc/products/cola', prod({ name: 'קולה', price: 10, dn: 3, dp: 25 }))).s === 200);
  ok('kg', (await own('PUT', '/api/doc/products/tomato', prod({ name: 'עגבניות', price: 6, kg: true }))).s === 200);
  ok('sku clash', (await own('PUT', '/api/doc/products/other', prod({ sku: '111' }))).s === 409);
  ok('bad price', (await own('PUT', '/api/doc/products/free', prod({ price: 0 }))).s === 400);
  ok('anon product', (await any('PUT', '/api/doc/products/x', prod())).s === 401); ok('courier product', (await co('PUT', '/api/doc/products/x', prod())).s === 403);
  ok('stock', (await wh('PUT', '/api/doc/stock/milk', { qty: 10, min: 2, cost: 5, memo: '' })).s === 200);
  ok('warehouse settings', (await wh('PUT', '/api/doc/settings/shop', { hideAll: true })).s === 403);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(3001)]), up = await own('POST', '/api/upload', jpg);
  ok('upload', up.s === 200, up.d); const im = await any('GET', up.d.url); ok('image same', im.s === 200 && im.t.equals(jpg)); ok('not jpg', (await own('POST', '/api/upload', Buffer.alloc(300))).s === 415); ok('anon upload', (await any('POST', '/api/upload', jpg)).s === 401); ok('missing image', (await any('GET', '/_blob/nope.jpg')).s === 404);

  // הזמנות
  ok('account needed', (await any('POST', '/api/orders', order([{ id: 'milk', n: 1 }]))).s === 401);
  const a = user(), b = user(), ja = await a('POST', '/api/member/join', { login: '050-1234567', name: 'דנה', pass: 'member-pass', marketing: true });
  ok('join', ja.d?.id === '0501234567' && ja.d.marketing === true, ja.d); ok('join twice', (await b('POST', '/api/member/join', { login: '+972501234567', name: 'x', pass: 'member-pass' })).s === 409);
  ok('join b', (await b('POST', '/api/member/join', { login: 'B@x.com', name: 'בני', pass: 'member-pass' })).d?.id === 'b@x.com');
  const o1 = order([{ id: 'milk', n: 2, note: 'קר' }, { id: 'cola', n: 4 }], { total: 49 }), r1 = await a('POST', '/api/orders', o1);
  ok('order total', r1.d?.total === 49, r1.d); ok('same order again', (await a('POST', '/api/orders', o1)).d?.total === 49);
  ok('wrong total', (await a('POST', '/api/orders', order([{ id: 'milk', n: 2 }], { total: 1 }))).s === 409);
  ok('unknown product', (await a('POST', '/api/orders', order([{ id: 'nothing', n: 1 }]))).s === 409); ok('half unit', (await a('POST', '/api/orders', order([{ id: 'milk', n: 1.5 }]))).s === 400); ok('twice in cart', (await a('POST', '/api/orders', order([{ id: 'milk', n: 1 }, { id: 'milk', n: 1 }]))).s === 400); ok('empty', (await a('POST', '/api/orders', order([]))).s === 400); ok('no address', (await a('POST', '/api/orders', order([{ id: 'milk', n: 1 }], { way: 'משלוח' }))).s === 400);
  ok('my orders', (await a('GET', '/api/member/orders')).d?.orders.length === 1); ok('not others', (await b('GET', '/api/member/orders')).d?.orders.length === 0);
  ok('b cannot claim', (await b('POST', '/api/orders', o1)).s === 200 && (await b('GET', '/api/member/orders')).d.orders.length === 0);
  const pubd = (await any('GET', '/api/data')).d; ok('public data has no orders', !pubd.orders && !pubd.stock && !!pubd.products.milk); ok('rev short', Object.keys((await any('GET', '/api/data?rev=' + pubd.rev)).d).join() === 'rev');
  ok('track', (await any('POST', '/api/member/track', { ids: [o1.id, 'x'] })).d.orders[0]?.phone === undefined && (await any('POST', '/api/member/track', { ids: [o1.id] })).d.orders.length === 1);

  // סטטוס, מלאי ותפקידים
  const st = async () => (await own('GET', '/api/data')).d, patch = (u, i, s, o) => u('PATCH', '/api/orders/' + i, { status: s, ...o });
  ok('courier cannot', (await patch(co, o1.id, 'מוכנה')).s === 403); ok('anon cannot', (await patch(any, o1.id, 'מוכנה')).s === 401);
  ok('ready', (await patch(wh, o1.id, 'מוכנה')).s === 200); ok('stock down', (await st()).stock.milk.qty === 8); ok('rev moves', (await st()).rev !== pubd.rev);
  ok('done', (await patch(own, o1.id, 'הושלמה', { paid: 'מזומן' })).s === 200); let d = await st(); ok('stock once', d.stock.milk.qty === 8 && d.orders[o1.id].paid === 'מזומן' && d.orders[o1.id].doneAt > 0);
  ok('cancel back', (await patch(own, o1.id, 'בוטלה')).s === 200 && (await st()).stock.milk.qty === 10); ok('missing order', (await patch(own, 'nothing-here-1', 'מוכנה')).s === 404);
  const o2 = order([{ id: 'tomato', n: 1.5 }], { way: 'משלוח', addr: 'רחוב 1' }); ok('kg order', (await a('POST', '/api/orders', o2)).d?.total === 9); ok('needs weight', (await patch(wh, o2.id, 'מוכנה')).s === 400);
  ok('weighed', (await patch(wh, o2.id, 'מוכנה', { weights: { tomato: 1.613 } })).s === 200 && (await st()).orders[o2.id].total === 9.68, (await st()).orders[o2.id]);
  ok('courier sees', Object.keys((await co('GET', '/api/data')).d.orders).join() === o2.id); ok('courier moves', (await patch(co, o2.id, 'בדרך')).s === 200 && (await patch(co, o2.id, 'הושלמה')).s === 200);
  await wh('PUT', '/api/doc/stock/cola', { qty: 0, min: 1 }); ok('sold out', (await a('POST', '/api/orders', order([{ id: 'cola', n: 1 }]))).s === 409); ok('out list', (await any('GET', '/api/data')).d.settings.stock.out.join() === 'cola'); await wh('PUT', '/api/doc/stock/cola', { qty: 100, min: 1 });

  // מתנות: כל 2 קניות, הנחה של 5
  ok('club rules', (await own('PUT', '/api/doc/settings/club', { must: true, rules: [{ at: 2, min: 0, kind: 'ils', value: 5 }, { at: 2, min: 5, kind: 'gift', text: 'משקה', ar: '' }] })).s === 200); ok('bad rule', (await own('PUT', '/api/doc/settings/club', { rules: [{ at: 0, kind: 'gift', text: 'x' }] })).s === 400);
  const buy = async u => { const o = order([{ id: 'milk', n: 1 }]); await u('POST', '/api/orders', o); await patch(own, o.id, 'הושלמה'); return o; };
  await buy(b); await buy(b); let me = (await b('GET', '/api/member')).d.member; ok('reward ready', me.rewards.length === 2 && me.rewards.every(x => x.ready === 1 && x.count === 2), me.rewards);
  const many = await Promise.all([1, 2, 3, 4, 5, 6].map(() => { const o = order([{ id: 'milk', n: 1 }]); return b('POST', '/api/orders', o).then(r => ({ ...r.d, oid: o.id, s: r.s })); }));
  ok('six at once all accepted', many.every(x => x.s === 200), many); ok('reward used once', many.filter(x => x.discount === 5 && x.gifts.join() === 'משקה' && x.total === 2).length === 1 && many.filter(x => x.total === 7).length === 5, many);
  const won = many.find(x => x.discount); await patch(own, won.oid, 'בוטלה'); ok('reward returned', (await b('GET', '/api/member')).d.member.rewards.every(x => x.ready === 1)); await patch(own, won.oid, 'חדשה'); ok('reward used again', (await b('GET', '/api/member')).d.member.rewards.every(x => x.ready === 0));
  const before = (await st()).stock.milk.qty, rest = many.filter(x => !x.discount), rr = await Promise.all(rest.map(x => patch(own, x.oid, 'מוכנה'))); ok('stock exact when together', rr.every(x => x.s === 200) && (await st()).stock.milk.qty === before - 5, [before, (await st()).stock.milk.qty]);

  // ביטול לקוח, סל, לקוחות
  const o3 = order([{ id: 'milk', n: 1 }]); await a('POST', '/api/orders', o3); const no = o3.id.slice(-6).toUpperCase(); ok('cancel wrong phone', (await any('POST', '/api/member/cancel', { no, phone: '0509999999' })).s === 404); ok('cancel by number', (await any('POST', '/api/member/cancel', { no, phone: '0501234567', reason: 'טעות' })).d?.done === true); d = await st(); ok('cancel saved', d.orders[o3.id].status === 'בוטלה' && d.orders[o3.id].byCustomer && d.orders[o3.id].reason === 'טעות');
  const o4 = order([{ id: 'milk', n: 1 }]); await a('POST', '/api/orders', o4); await patch(wh, o4.id, 'בטיפול'); ok('cancel request', (await a('POST', '/api/member/cancel', { id: o4.id })).d?.done === false && !!(await st()).orders[o4.id].cancelReq);
  ok('cart', (await a('POST', '/api/member/cart', { cart: { milk: 3, bad: -1 } })).s === 200 && JSON.stringify((await a('GET', '/api/member')).d.member.cart) === '{"milk":3}');
  const cs = (await own('GET', '/api/customers')).d.customers; ok('customers', cs.length >= 1 && cs.some(c => c.key === '0501234567' && c.members.length >= 1 && c.orders === undefined), cs); const one = (await own('POST', '/api/customers/get', { key: '0501234567' })).d; ok('customer', one.customer.orders.length >= 5 && one.names.milk === 'חלב' && one.customer.members[0].rewards.length === 2);
  ok('members', (await own('GET', '/api/members')).d.members.length === 2);
  ok('wrong pass', (await user()('POST', '/api/member/login', { login: '0501234567', pass: 'nope-nope' })).s === 401); const a2 = user(); ok('login', (await a2('POST', '/api/member/login', { login: '0501234567', pass: 'member-pass' })).d?.name === 'דנה'); const rs = (await own('POST', '/api/members/reset', { id: '0501234567' })).d.pass; ok('reset', (await a2('GET', '/api/member')).d.member === null && (await a2('POST', '/api/member/login', { login: '0501234567', pass: rs })).s === 200);
  ok('marketing off', (await a2('PATCH', '/api/member', { marketing: false })).s === 200 && (await a2('GET', '/api/member')).d.member.marketing === false); ok('delete wrong pass', (await a2('DELETE', '/api/member', { pass: 'x' })).s === 403); ok('delete', (await a2('DELETE', '/api/member', { pass: rs })).s === 200 && (await a2('GET', '/api/member')).d.member === null); ok('orders stay', !!(await st()).orders[o1.id]);

  // Google מדומה
  await own('PUT', '/api/doc/settings/login', { google: 'abc.apps.googleusercontent.com', apple: '' }); const g = user(), go = await g('GET', '/auth/google/start?back=cart'), q = new URL(go.h.get('location')).searchParams; ok('google start', go.s === 302 && q.get('redirect_uri') === base + '/auth/google/callback');
  const claims = { iss: OID, aud: q.get('client_id'), sub: '77', exp: Date.now() / 1000 + 600, nonce: q.get('nonce'), email: 'g@x.com', email_verified: true, name: 'גל' }, form = c => new URLSearchParams({ state: q.get('state'), id_token: jwt(c) }).toString(), H = { 'Content-Type': 'application/x-www-form-urlencoded' }, jar = { ...g.jar };
  ok('google wrong nonce', (await g('POST', '/auth/google/callback', form({ ...claims, nonce: 'x' }), H)).h.get('location') === '/#login-failed'); Object.assign(g.jar, jar); ok('google in', (await g('POST', '/auth/google/callback', form(claims), H)).h.get('location') === '/#cart' && (await g('GET', '/api/member')).d.member?.name === 'גל'); ok('google delete', (await g('DELETE', '/api/member', {})).s === 200);

  // סיסמה, הגבלות
  ok('old pass', (await wh('POST', '/api/password', { old: 'nope', pass: 'staff-pass-2' })).s === 403); ok('new pass', (await wh('POST', '/api/password', { old: 'staff-pass-1', pass: 'staff-pass-2' })).s === 200 && (await wh('GET', '/api/me')).d.role === 'warehouse');
  const x = user(); let last; for (let i = 0; i < 11; i++) last = await x('POST', '/api/login', { name: 'מישהו', pass: 'bad' }); ok('login limit', last.s === 429, last.s);
  ok('remove user', (await own('DELETE', '/api/users', { name: 'שליח' })).s === 200 && (await co('GET', '/api/me')).d.role === null); ok('not myself', (await own('DELETE', '/api/users', { name: 'בעלים' })).s === 400);
  ok('big body', (await own('PUT', '/api/doc/products/big', prod({ name: 'x'.repeat(70000) })).catch(() => ({ s: 413 }))).s === 413);

  if (isNew) { // רק בגרסה החדשה: גיבוי ושחזור מלאים
    ok('backup anon', (await any('GET', '/api/backup')).s === 403); ok('backup wh', (await wh('GET', '/api/backup')).s === 403);
    const bk = await own('GET', '/api/backup'), f = path.join(os.tmpdir(), 'castle-test.backup'); fs.writeFileSync(f, bk.t);
    const { localDb } = await import('./local-db.mjs'), { connect } = await import('../db.mjs'), { load, fromBackup } = await import('./transfer.mjs');
    const t = path.join(os.tmpdir(), 'castle-restore-' + id() + '.db'), l = await localDb(t), db2 = connect(l.url), c = await load(db2, fromBackup(f));
    const d2 = await st(); ok('restore orders', Object.entries(d2.orders).length === (await db2.get("SELECT count(*) n FROM docs WHERE col='orders'")).n && c.users === 2); ok('restore image', (await db2.get('SELECT data FROM images')).data.equals(jpg)); ok('restore twice refused', await load(db2, []).then(() => false, () => true));
    l.close(); for (const e of ['', '-wal', '-shm']) fs.rmSync(t + e, { force: true }); fs.rmSync(f);
  }
  ok('logout', (await own('POST', '/api/logout', {})).s === 200 && (await own('GET', '/api/me')).d.role === null);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'castle-old-')), env = { ...process.env, INSECURE_HTTP: '1', SETUP_CODE: CODE, OIDC_TEST: OID };
const procs = []; const up = (args, e) => { const p = spawn(process.execPath, args, { env: { ...env, ...e }, stdio: ['ignore', 'pipe', 'pipe'] }); p.stderr.on('data', x => console.log('  server:', String(x).slice(0, 400))); procs.push(p); return p; };
if (fs.existsSync(OLD)) up([OLD], { PORT: '3222', DATA_DIR: tmp, TRUST_PROXY: '1' });
up([path.join(HERE, 'local.mjs')], { PORT: '3223', VERCEL: '1' }); up([path.join(HERE, 'local.mjs')], { PORT: '3224', VERCEL: '1', REWRITE: '1' });
await wait(2500);
try { if (fs.existsSync(OLD)) { await run('old', 'http://localhost:3222'); console.log('old server done'); } await run('vercel', 'http://localhost:3223', true); console.log('vercel version done'); await run('vercel rewritten', 'http://localhost:3224', true); console.log('vercel rewritten done'); }
catch (e) { bad++; console.log('CRASH', e); }
for (const p of procs) p.kill(); idp.close(); idp.closeAllConnections(); await wait(300); fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `${bad} of ${n} FAILED` : `all ${n} passed`); process.exit(bad ? 1 : 0);
