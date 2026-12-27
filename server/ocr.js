import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Reads counter photos in the background and compares the digits with what the employee typed.
// The result only guides the manager's check: it never changes a reading.
export function ocrModule(ctx) {
  const { db } = ctx; const queue = []; let busy = false, worker = null;
  async function run() {
    if (busy) return; busy = true;
    try {
      while (queue.length) {
        const id = queue.shift(), r = db.prepare('SELECT r.*, f.token, f.mime FROM readings r JOIN files f ON f.id=r.photo_id WHERE r.id=?').get(id);
        if (!r) continue;
        let status = 'unreadable', text = null;
        if (r.mime === 'application/pdf') status = 'check by eye';
        else try {
          if (!worker) { const { createWorker } = await import('tesseract.js'); const lang = require('@tesseract.js-data/eng'); worker = await createWorker('eng', 1, { langPath: lang.langPath, gzip: true, cachePath: ctx.cfg.dataDir, cacheMethod: 'none', logger: () => {}, errorHandler: () => {} }); }
          const { data } = await worker.recognize(fs.readFileSync(path.join(ctx.cfg.uploadDir, r.token)));
          text = data.text.slice(0, 2000); status = compare(text, r.value);
        } catch (e) { console.error('ocr:', e.message || e); }
        db.prepare('UPDATE readings SET ocr_status=?, ocr_text=? WHERE id=? AND ocr_status=?').run(status, text, id, 'waiting');
      }
    } finally { busy = false; if (worker) { const w = worker; worker = null; await w.terminate().catch(() => {}); } }
  }
  const add = id => { if (ctx.cfg.ocr === false) return; queue.push(id); setTimeout(() => run().catch(e => console.error('ocr:', e.message)), 500).unref?.(); };
  for (const r of db.prepare("SELECT id FROM readings WHERE ocr_status='waiting'").all()) add(r.id);
  return add;
}
export function compare(text, value) {
  const found = new Set((text.match(/\d[\d ,.]*/g) || []).flatMap(s => { const t = s.trim(); return [Number(t.replace(/[ ,]/g, '')), Number(t.replace(/\D/g, '')), ...t.split(' ').map(x => Number(x.replace(/,/g, '')))]; }).filter(n => !Number.isNaN(n)));
  if (!found.size) return 'unreadable';
  return found.has(value) ? 'match' : 'no match';
}
