import { createApp } from './app.js';
import { loadConfig } from './config.js';
const cfg = loadConfig({ shopMachines: true }), ctx = createApp(cfg), stop = ctx.watch.start();
const server = ctx.app.listen(cfg.port, cfg.host, e => {
  if (e) { console.error('Could not start:', e.message); process.exit(1); }
  console.log(`Tippy Print is running on port ${cfg.port} (${cfg.publicUrl})`);
  if (ctx.setupToken) console.log(`\nFIRST-TIME SETUP\nOpen ${cfg.publicUrl} and enter this setup code: ${ctx.setupToken}\n`);
  if (!cfg.https) console.warn('Warning: PUBLIC_URL is not https. Use this only for testing on this computer.');
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stop(); server.close(() => { ctx.db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); });
