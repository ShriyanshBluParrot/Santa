// npm run reset -- --yes
// Deletes every registration from the Zoho Sheet, so the draw can start fresh.
// The header row and the Employees tab are kept. Safe while the server runs, as long as nobody is drawing.
import { loadConfig, notConnectedMessage } from '../server/config.js';
import { createZohoSheet } from '../server/zoho.js';

const config = loadConfig();
if (config.zoho.missing.length) {
  console.log(notConnectedMessage(config.zoho.missing));
  process.exit(1);
}
const zoho = createZohoSheet(config.zoho);
const { state } = await zoho.call({ action: 'read' });
const names = state.registrations.filter((row) => row[0]).map((row) => row[0]);

if (process.argv[2] !== '--yes') {
  console.log(`This would delete ${names.length} registration(s) from ${state.sheetUrl}${names.length ? `:\n  ${names.join(', ')}` : '.'}
Everyone in them could draw again. To go ahead, run:  npm run reset -- --yes`);
  process.exit(0);
}
const cleared = await zoho.clearRegistrations();
console.log(`Deleted ${cleared} row(s). The sheet is ready for the real draw.`);
