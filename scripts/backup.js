import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../server/config.js';
const cfg = loadConfig(); fs.mkdirSync(cfg.backupDir, { recursive: true, mode: 0o700 });
const out = path.join(cfg.backupDir, `tippy-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
const db = new Database(cfg.dbFile, { readonly: true, fileMustExist: true }); await db.backup(out); db.close(); fs.chmodSync(out, 0o600);
const t = new Database(out, { readonly: true }); console.log(t.pragma('integrity_check', { simple: true }) === 'ok' ? `Backup saved and checked: ${out}` : 'BACKUP IS DAMAGED'); t.close();
