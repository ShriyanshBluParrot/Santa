// npm run demo
// The whole app with a pretend Zoho Sheet in memory. No emails are sent and nothing is kept.
import { startServer } from '../server/index.js';
import { createZohoSheet } from '../server/zoho.js';
import { FAKE_SETTINGS, createFakeZoho } from '../test/fake-zoho.js';

const password = 'demo-password';
const config = {
  production: false, port: Number(process.env.PORT || 3000), trustProxy: 0, defaultCountry: 'IN',
  adminPassword: password, drawSecret: 'demo-draw-secret-not-for-real-use', email: { provider: 'demo' }, zoho: { missing: [] },
};
startServer(config, {
  sheet: createZohoSheet(FAKE_SETTINGS, { fetch: createFakeZoho({ delayMs: 400 }).fetch }),
  sendEmail: async (to, message) => console.log(`(demo) would email ${to}: ${message.subject}`),
});
console.log(`DEMO: nothing is saved or emailed. Admin password: ${password}`);
