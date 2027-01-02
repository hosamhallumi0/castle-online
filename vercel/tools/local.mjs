// מריץ את גרסת Vercel במחשב הזה בלבד, עם מסד נתונים זמני. שימוש: node tools/local.mjs [תיקיית נתונים להעתקה]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { localDb } from './local-db.mjs';
import { connect } from '../db.mjs';
import { fromComputer, load } from './transfer.mjs';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'castle-')), l = await localDb(path.join(tmp, 'test.db'));
process.env.TURSO_DATABASE_URL = l.url; process.env.INSECURE_HTTP = '1';
await load(connect(l.url), process.argv[2] ? await fromComputer(process.argv[2]) : []);
const { default: handler } = await import('../app.mjs'), pub = path.join(import.meta.dirname, '../public/robots.txt');
const PORT = +process.env.PORT || 3000;
http.createServer((q, s) => { // כמו ב-Vercel: קובץ קבוע קודם, ואז הכתובת נשלחת לפונקציה
  if (q.url === '/robots.txt') { s.setHeader('Content-Type', 'text/plain'); return s.end(fs.readFileSync(pub)); }
  if (process.env.REWRITE === '1') { const u = new URL(q.url, 'http://x'), p = u.pathname; u.pathname = '/api/index'; u.searchParams.set('__path', p); q.url = u.pathname + u.search; }
  handler(q, s); }).listen(PORT, '127.0.0.1', () => console.log('local test: http://localhost:' + PORT));
