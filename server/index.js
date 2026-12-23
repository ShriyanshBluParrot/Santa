import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createApp } from './app.js';
import { ROOT, loadConfig, notConnectedMessage } from './config.js';
import { createDelivery } from './delivery.js';
import { createMailer } from './email.js';
import { parseRosterText } from './roster.js';
import { createSanta } from './santa.js';
import { createStore } from './store.js';
import { createZohoSheet } from './zoho.js';

/** Connects the parts. `sheet` is null until Zoho is connected. Used here and by api/index.js on Vercel. */
export function buildApp(config, { sheet, sendEmail, background }) {
  const seed = parseRosterText(readFileSync(path.join(ROOT, 'data', 'employees.csv'), 'utf8')).people;
  const notConnected = async () => { throw new Error(notConnectedMessage(config.zoho.missing)); };
  const store = createStore(sheet ? sheet.call : notConnected, { seedEmployees: seed });
  const delivery = createDelivery(store, sheet ? sendEmail : null);
  const app = createApp({ santa: createSanta(store, config), config, delivery, sendEmail: sheet ? sendEmail : null, background });
  return { app, store, delivery };
}

/** Runs the app as an ordinary server, for this computer or a host other than Vercel. */
export function startServer(config, { sheet, sendEmail }) {
  const { app, store, delivery } = buildApp(config, { sheet, sendEmail });

  const server = app.listen(config.port, (err) => {
    if (err) {
      console.error(err.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Is the app already running in another terminal?` : err);
      process.exit(1);
    }
    console.log(`Secret Santa is running
  Employees:  http://localhost:${server.address().port}
  Admin:      http://localhost:${server.address().port}/admin
  Email:      ${config.email.provider || 'NOT SET UP (emails wait until EMAIL_PROVIDER is set)'}`);
  });
  const stopDelivery = delivery.start();
  const stop = async () => { server.close(); await stopDelivery(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return { server, store };
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const sheet = config.zoho.missing.length ? null : createZohoSheet(config.zoho);
  const { store } = startServer(config, { sheet, sendEmail: createMailer(config) });
  if (!sheet) {
    console.log(`  Sheet:      NOT CONNECTED. ${notConnectedMessage(config.zoho.missing)}`);
  } else {
    try {
      const { employees, registrations } = await store.read();
      console.log(`  Sheet:      ${sheet.sheetUrl}\n              ${employees.length} employees, ${registrations.filter((r) => r.receiver).length} drawn so far`);
    } catch (err) {
      console.error(`  Sheet:      NOT WORKING. ${err.extra?.cause ?? err.message}`);
    }
  }
}
