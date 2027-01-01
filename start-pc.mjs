// הפעלה במחשב של החנות, לתקופת ניסיון
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
const port = +process.env.PORT || 3000;
const busy = await new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
const open = u => { if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', u], { stdio: 'ignore' }).on('error', () => {}); };
if (busy) { console.log('\n  The store is already running (or port ' + port + ' is in use).\n'); open(`http://localhost:${port}/`); }
else {
  process.env.DATA_DIR ||= path.join(process.env.LOCALAPPDATA || os.homedir(), 'KastilOnline');
  process.env.INSECURE_HTTP = '1';
  process.env.SETUP_CODE ||= String(crypto.randomInt(10000000, 99999999));
  const { DatabaseSync } = await import('node:sqlite'), fs = await import('node:fs');
  let first = true; const f = path.join(process.env.DATA_DIR, 'shop.db');
  if (fs.existsSync(f)) { const d = new DatabaseSync(f); try { first = !d.prepare('SELECT count(*) n FROM users').get().n; } catch {} d.close(); }
  const log = console.log; console.log = () => {}; await import('./server.mjs'); console.log = log;
  const ips = Object.values(os.networkInterfaces()).flat().filter(x => x.family === 'IPv4' && !x.internal && /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(x.address)).map(x => x.address);
  log('\n  ==============================================');
  log('   KASTIL ONLINE IS RUNNING');
  log('  ==============================================\n');
  log('   This computer:    http://localhost:' + port);
  for (const i of ips) log('   Phones on Wi-Fi:  http://' + i + ':' + port);
  if (first) log('\n   SETUP CODE:       ' + process.env.SETUP_CODE);
  log('\n   Your data:        ' + process.env.DATA_DIR);
  log('\n   Keep this window open. Closing it stops the store.\n');
  setTimeout(() => open(`http://localhost:${port}/${first ? 'login' : ''}`), 800);
}
