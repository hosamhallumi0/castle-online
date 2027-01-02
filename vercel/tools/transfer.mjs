// מעביר את נתוני החנות מהמחשב, או מקובץ גיבוי, אל מסד Turso ריק. הנתונים במחשב לא משתנים.
// node tools/transfer.mjs                 מהחנות שבמחשב
// node tools/transfer.mjs file.backup     מקובץ גיבוי
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { connect, SCHEMA, TABLES } from '../db.mjs';

export function fromComputer(dir) {
  return import('node:sqlite').then(({ DatabaseSync }) => {
    const d = new DatabaseSync(path.join(dir, 'shop.db'), { readOnly: true }), rows = [];
    for (const [t, cols] of Object.entries(TABLES)) for (const r of d.prepare(`SELECT ${cols.join(',')} FROM ${t} ORDER BY rowid`).all()) rows.push([t, ...cols.map(c => r[c])]);
    d.close(); const img = path.join(dir, 'images');
    for (const f of fs.existsSync(img) ? fs.readdirSync(img) : []) if (/^[\w-]+\.jpg$/.test(f)) rows.push(['images', f, fs.readFileSync(path.join(img, f)), Date.now()]);
    return rows; });
}
export function fromBackup(file) {
  const l = fs.readFileSync(file, 'utf8').trim().split('\n').map(x => JSON.parse(x));
  if (l[0]?.castle !== 1 || !l.at(-1)?.end) throw Error('קובץ הגיבוי לא שלם.');
  return l.slice(1, -1).map(r => r[0] === 'images' ? ['images', r[1], Buffer.from(r[2], 'base64'), r[3]] : r);
}
export async function load(db, rows) {
  await db.many(SCHEMA.map(s => [s]));
  if (await db.get("SELECT 1 x FROM meta WHERE k='loaded'")) throw Error('במסד כבר יש נתונים. לא שינינו כלום.');
  const sql = t => `INSERT OR REPLACE INTO ${t}(${t === 'images' ? 'id,data,at' : TABLES[t].join(',')}) VALUES(${(t === 'images' ? [1, 1, 1] : TABLES[t]).map(() => '?').join(',')})`;
  for (const r of rows) if (r[0] !== 'images' && !Object.hasOwn(TABLES, r[0])) throw Error('טבלה לא מוכרת');
  const small = rows.filter(r => r[0] !== 'images'), big = rows.filter(r => r[0] === 'images');
  for (let i = 0; i < small.length; i += 50) await db.tx(t => t.many(small.slice(i, i + 50).map(r => [sql(r[0]), ...r.slice(1)])));
  for (const r of big) await db.run(sql('images'), ...r.slice(1));
  const n = {}; for (const r of rows) n[r[0]] = (n[r[0]] || 0) + 1;
  for (const [t, c] of Object.entries(n)) { const x = (await db.get(`SELECT count(*) n FROM ${t}`)).n; if (x !== c) throw Error(`${t}: הועברו ${x} מתוך ${c}`); }
  await db.run("INSERT INTO meta VALUES('loaded',?)", Date.now());
  return n;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  let url = process.env.TURSO_DATABASE_URL, token = process.env.TURSO_AUTH_TOKEN;
  if (!url || !token) {
    let hide = false; const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true }), w = rl._writeToOutput.bind(rl);
    rl._writeToOutput = s => { if (!hide || /[\r\n]/.test(s)) w(hide ? '\n' : s); };
    const ask = (t, secret) => new Promise(r => { rl.question(t, v => { hide = false; r(v.trim()); }); hide = !!secret; });
    console.log('\n  CASTLE ONLINE - MOVE DATA TO TURSO\n'); url = await ask('  Database URL (libsql://...): '); token = await ask('  Token (hidden while you paste): ', true); rl.close();
  }
  try {
    const src = process.argv[2], rows = src ? fromBackup(src) : await fromComputer(path.join(process.env.LOCALAPPDATA, 'KastilOnline'));
    const n = await load(connect(url, token), rows);
    console.log('\n  Done. ' + Object.entries(n).map(([t, c]) => `${t}: ${c}`).join(', ') + '\n');
  } catch (e) { console.log('\n  Not finished: ' + e.message + '\n'); process.exitCode = 1; }
}
