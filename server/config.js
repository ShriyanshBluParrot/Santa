import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENV_FILE = path.join(ROOT, '.env');

if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const ZOHO_KEYS = ['ZOHO_SHEET', 'ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET'];

export function loadConfig(env = process.env) {
  const text = (key, fallback = '') => (env[key] ?? '').trim() || fallback;

  const config = {
    production: env.NODE_ENV === 'production' || Boolean(env.VERCEL),
    port: Number(text('PORT', '3000')),
    trustProxy: Number(text('TRUST_PROXY', env.VERCEL ? '1' : '0')),
    adminPassword: text('ADMIN_PASSWORD'),
    drawSecret: text('DRAW_SECRET'),
    // "Giver > Receiver; Giver > Receiver", full names as on the list
    fixedPairs: text('FIXED_PAIRS').split(/[;\n]/).map((pair) => pair.trim()).filter(Boolean).map((pair) => pair.split('>').map((name) => name.trim())),
    defaultCountry: text('DEFAULT_COUNTRY', 'IN'),
    // Only work addresses can draw. Several domains: "a.com, b.com". "*" allows any.
    emailDomains: text('EMAIL_DOMAINS', 'bluparrot.in').toLowerCase().split(',').map((d) => d.trim().replace(/^@/, '')).filter((d) => d && d !== '*'),
    email: {
      provider: text('EMAIL_PROVIDER').toLowerCase(),
      from: text('EMAIL_FROM'),
      smtp: {
        host: text('SMTP_HOST'),
        port: Number(text('SMTP_PORT', '465')),
        user: text('SMTP_USER'),
        pass: text('SMTP_PASS'),
      },
      resendKey: text('RESEND_API_KEY'),
    },
    zoho: {
      sheet: text('ZOHO_SHEET'),
      clientId: text('ZOHO_CLIENT_ID'),
      clientSecret: text('ZOHO_CLIENT_SECRET'),
      refreshToken: text('ZOHO_REFRESH_TOKEN'),
      accountsUrl: text('ZOHO_ACCOUNTS_URL', 'https://accounts.zoho.in'),
      apiUrl: text('ZOHO_SHEET_API_URL', 'https://sheet.zoho.in/api/v2'),
      missing: ZOHO_KEYS.filter((key) => !text(key)),
    },
  };

  // Problems that would make the app unsafe stop it. A missing Zoho connection
  // does not: the server starts and the admin page says what to do.
  const problems = [];
  if (config.adminPassword.length < 10) {
    problems.push('ADMIN_PASSWORD must be set and at least 10 characters long.');
  }
  if (config.fixedPairs.some((pair) => pair.length !== 2 || !pair[0] || !pair[1])) {
    problems.push('FIXED_PAIRS must look like "Giver Name > Receiver Name; Another > Someone".');
  }
  if (config.drawSecret.length < 16) {
    problems.push('DRAW_SECRET must be set: 16+ random characters. It decides the pairs, so never change it once people have started drawing.');
  }
  const { email } = config;
  const required = {
    '': [],
    smtp: [['SMTP_HOST', email.smtp.host], ['SMTP_USER', email.smtp.user], ['SMTP_PASS', email.smtp.pass]],
    resend: [['RESEND_API_KEY', email.resendKey], ['EMAIL_FROM', email.from]],
  }[email.provider];
  if (!required) {
    problems.push(`EMAIL_PROVIDER must be smtp or resend (got "${email.provider}").`);
  } else {
    for (const [key, value] of required) {
      if (!value) problems.push(`EMAIL_PROVIDER=${email.provider} also needs ${key}.`);
    }
  }
  if (problems.length) {
    throw new Error(`Configuration problem:\n  - ${problems.join('\n  - ')}\nSee .env.example.${env.VERCEL ? ' On Vercel, add them in Project Settings > Environment Variables, then redeploy.' : ''}`);
  }
  return config;
}

export function notConnectedMessage(missing) {
  return `The Zoho Sheet is not connected yet (missing ${missing.join(', ')} in .env). See README.md, "Connect the Zoho Sheet".`;
}
