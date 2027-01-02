// מסד נתונים מקומי שמדבר באותה שפה כמו Turso, לבדיקות במחשב בלבד. מאזין רק למחשב הזה
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
const val = a => a.type === 'null' ? null : a.type === 'integer' ? Number(a.value) : a.type === 'float' ? a.value : a.type === 'blob' ? Buffer.from(a.base64, 'base64') : a.value;
// כמו בשרת האמיתי: מספרים שלמים כטקסט, וקבצים ב-base64 בלי ריפוד
const out = v => v === null ? { type: 'null' } : typeof v === 'number' ? (Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v }) : v instanceof Uint8Array ? { type: 'blob', base64: Buffer.from(v).toString('base64').replace(/=+$/, '') } : { type: 'text', value: v };

export function localDb(file) {
  const open = () => { const d = new DatabaseSync(file); d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0'); return d; };
  const live = new Map();
  const drop = b => { const s = live.get(b); if (s) { clearTimeout(s.t); live.delete(b); s.d.close(); } };
  const server = http.createServer(async (req, res) => {
    const a = []; for await (const c of req) a.push(c);
    const say = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.method !== 'POST' || req.url !== '/v2/pipeline') return say(404, { message: 'not found' });
    const { baton, requests } = JSON.parse(Buffer.concat(a));
    let d; if (baton) { const s = live.get(baton); if (!s) return say(400, { message: 'stream expired', code: 'STREAM_EXPIRED' }); clearTimeout(s.t); live.delete(baton); d = s.d; } else d = open();
    let closed = false;
    const results = requests.map(r => {
      if (r.type === 'close') { closed = true; return { type: 'ok', response: { type: 'close' } }; }
      try {
        const st = d.prepare(r.stmt.sql), args = (r.stmt.args || []).map(val), cols = st.columns().map(c => ({ name: c.name, decltype: c.type }));
        let rows = [], n = 0;
        if (cols.length) { st.setReturnArrays(true); rows = st.all(...args).map(w => w.map(out)); } else n = Number(st.run(...args).changes);
        return { type: 'ok', response: { type: 'execute', result: { cols, rows, affected_row_count: n, last_insert_rowid: null } } };
      } catch (e) { return { type: 'error', error: { message: e.message, code: /locked/.test(e.message) ? 'SQLITE_BUSY' : 'SQLITE_ERROR' } }; }
    });
    let next = null; if (closed) d.close(); else { next = crypto.randomUUID(); live.set(next, { d, t: setTimeout(() => drop(next), 5000) }); }
    say(200, { baton: next, base_url: null, results });
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok({ url: 'http://127.0.0.1:' + server.address().port, close: () => { for (const b of [...live.keys()]) drop(b); server.close(); server.closeAllConnections(); } })));
}
