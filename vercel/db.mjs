// חיבור למסד הנתונים של Turso דרך HTTP, בלי חבילות. https://docs.turso.tech/sdk/http/reference
const enc = v => v === null || v === undefined ? { type: 'null' }
  : typeof v === 'number' ? (Number.isSafeInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v })
  : Buffer.isBuffer(v) ? { type: 'blob', base64: v.toString('base64') } : { type: 'text', value: String(v) };
const dec = v => v.type === 'null' ? null : v.type === 'integer' ? Number(v.value) : v.type === 'blob' ? Buffer.from(v.base64, 'base64') : v.value;
const wait = ms => new Promise(r => setTimeout(r, ms));
export class DbError extends Error { constructor(msg, code) { super(msg); this.code = code || ''; } }
const busy = e => e instanceof DbError && /BUSY|LOCKED|database is locked/i.test(e.code + ' ' + e.message);

export function connect(url, token) {
  if (!url) throw Error('חסרה כתובת מסד הנתונים: TURSO_DATABASE_URL');
  const root = url.replace(/^libsql:/, 'https:').replace(/\/+$/, '');
  if (!/^https:\/\//.test(root) && !/^http:\/\/127\.0\.0\.1:\d+$/.test(root)) throw Error('כתובת מסד הנתונים חייבת להיות מוצפנת');

  async function pipe(st, stmts, close) {
    const requests = stmts.map(([sql, ...args]) => ({ type: 'execute', stmt: { sql, args: args.map(enc) } }));
    if (close) requests.push({ type: 'close' });
    const r = await fetch((st.base || root) + '/v2/pipeline', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify({ baton: st.baton ?? null, requests }) });
    const d = await r.json().catch(() => null);
    if (!r.ok || !Array.isArray(d?.results)) { st.dead = true; throw new DbError(d?.message || d?.error || 'database http ' + r.status, d?.code); }
    st.baton = d.baton; if (d.base_url) st.base = d.base_url.replace(/\/+$/, '');
    return d.results.slice(0, stmts.length).map(x => {
      if (x.type !== 'ok') throw new DbError(x.error?.message || 'database error', x.error?.code);
      const { cols, rows, affected_row_count } = x.response.result;
      return { rows: rows.map(w => Object.fromEntries(w.map((v, i) => [cols[i].name, dec(v)]))), changes: affected_row_count };
    });
  }
  const api = many => ({ many, all: async (...s) => (await many([s]))[0].rows, get: async (...s) => (await many([s]))[0].rows[0], run: async (...s) => (await many([s]))[0] });

  const db = api(stmts => stmts.length ? pipe({}, stmts, true) : []);
  // כל הפעולות ב-f מצליחות יחד או מתבטלות יחד. f מקבלת את החיבור של הפעולה
  db.tx = async f => {
    for (let n = 0; ; n++) {
      const st = {};
      try {
        await pipe(st, [['BEGIN IMMEDIATE']]);
        const t = api(stmts => stmts.length ? pipe(st, stmts) : []), r = await f(t);
        if (t.dirty) await pipe(st, [["UPDATE meta SET v=v+1 WHERE k='rev'"]]);
        await pipe(st, [['COMMIT']], true);
        return r;
      } catch (e) {
        if (st.baton && !st.dead) await pipe(st, [['ROLLBACK']], true).catch(() => {});
        if (busy(e) && n < 8) { await wait(40 * (n + 1) + Math.random() * 80); continue; }
        throw e;
      }
    }
  };
  return db;
}

export const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS docs(col TEXT, id TEXT, body TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(col,id))',
  'CREATE INDEX IF NOT EXISTS docs_at ON docs(col,at)',
  'CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY, role TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, name TEXT NOT NULL, until INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS members(key TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, marketing INTEGER NOT NULL DEFAULT 0, consent_at INTEGER, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS msessions(token TEXT PRIMARY KEY, key TEXT NOT NULL, until INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS morders(id TEXT PRIMARY KEY, key TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS mo ON morders(key)',
  'CREATE TABLE IF NOT EXISTS mcarts(key TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rused(id TEXT NOT NULL, rule TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(id,rule))',
  'CREATE TABLE IF NOT EXISTS moauth(who TEXT PRIMARY KEY, key TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY, data BLOB NOT NULL, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS limits(k TEXT PRIMARY KEY, c INTEGER NOT NULL, until INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER NOT NULL)',
  "INSERT OR IGNORE INTO meta VALUES('rev', CAST(strftime('%s','now') AS INTEGER)*1000)",
];
// מה נכנס לגיבוי ולהעברה. כניסות פתוחות לא נשמרות
export const TABLES = { docs: ['col', 'id', 'body', 'at'], users: ['name', 'role', 'salt', 'hash'], members: ['key', 'name', 'salt', 'hash', 'marketing', 'consent_at', 'at'], morders: ['id', 'key'], mcarts: ['key', 'body', 'at'], rused: ['id', 'rule', 'key'], moauth: ['who', 'key'] };
