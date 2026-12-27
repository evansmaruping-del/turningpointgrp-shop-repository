// Loads the parts that Windows or an antivirus could block, so a problem shows up in the installer.
try {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:'); db.prepare('SELECT 1').get(); db.close();
  await import('../server/app.js');
} catch (e) { console.log(`${process.platform} ${process.arch}: ${e.code ?? ''} ${e.message}`); process.exit(1); }
