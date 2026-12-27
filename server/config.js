import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export function loadConfig(over = {}) {
  const envFile = path.join(root, '.env'); if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const e = process.env, port = Number(e.PORT || 3000), dataDir = path.resolve(over.dataDir || e.DATA_DIR || path.join(root, 'data'));
  const publicUrl = (e.PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, '');
  return {
    port, host: e.HOST || '0.0.0.0', dataDir, dbFile: path.join(dataDir, 'tippy.db'), uploadDir: path.join(dataDir, 'uploads'), backupDir: path.resolve(e.BACKUP_DIR && !over.dataDir ? e.BACKUP_DIR : path.join(dataDir, 'backups')),
    backupCopyDir: e.BACKUP_COPY_DIR && !over.dataDir ? path.resolve(e.BACKUP_COPY_DIR) : null,
    publicUrl, https: publicUrl.startsWith('https://'), trustProxy: e.TRUST_PROXY ? Number(e.TRUST_PROXY) : false, auditKey: over.dataDir ? undefined : e.AUDIT_KEY, setupToken: e.SETUP_CODE,
    smtp: e.SMTP_HOST ? { host: e.SMTP_HOST, port: Number(e.SMTP_PORT || 587), secure: e.SMTP_PORT === '465', requireTLS: e.SMTP_PORT !== '465', auth: e.SMTP_USER ? { user: e.SMTP_USER, pass: e.SMTP_PASS } : undefined } : null, mailFrom: e.MAIL_FROM || e.SMTP_USER,
    whatsapp: e.WHATSAPP_TOKEN && e.WHATSAPP_PHONE_ID && e.WHATSAPP_TEMPLATE ? { token: e.WHATSAPP_TOKEN, phoneId: e.WHATSAPP_PHONE_ID, template: e.WHATSAPP_TEMPLATE, lang: e.WHATSAPP_LANG || 'en', version: e.WHATSAPP_API_VERSION || 'v21.0' } : null,
    ...over,
  };
}
