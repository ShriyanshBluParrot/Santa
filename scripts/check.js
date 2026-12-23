// npm run check -- you@company.com
// Confirms the Zoho Sheet and email settings work before you share the link.
import { loadConfig, notConnectedMessage } from '../server/config.js';
import { assignmentEmail, createMailer } from '../server/email.js';
import { createZohoSheet } from '../server/zoho.js';

const to = process.argv[2];
let failed = false;
const step = async (label, work) => {
  try { console.log(`OK    ${label}: ${await work()}`); } catch (err) { failed = true; console.log(`FAIL  ${label}: ${err.message}`); }
};

const config = loadConfig();
await step('Zoho Sheet', async () => {
  if (config.zoho.missing.length) throw new Error(notConnectedMessage(config.zoho.missing));
  const { state } = await createZohoSheet(config.zoho).call({ action: 'read' });
  const drawn = state.registrations.filter((row) => row[0]).length;
  return `${state.sheetUrl}  (${drawn} registrations, ${state.employees?.length ?? 'no'} employees${state.employees ? '' : ' yet: they are added on first start'})`;
});
await step('Email', async () => {
  const send = createMailer(config);
  if (!send) throw new Error('EMAIL_PROVIDER is not set');
  if (!to) return 'set up. To send a sample: npm run check -- you@company.com';
  await send(to, assignmentEmail({ name: 'Test', receiver: 'Sample Name', receiverTeam: 'This is only a test' }));
  return `sample sent to ${to}`;
});
process.exit(failed ? 1 : 0);
