// npm run reset -- --yes
// Deletes every registration from the Zoho Sheet, so the draw can start fresh.
// The header row and the Employees tab are kept. Safe while the server runs, as long as nobody is drawing.
import { loadConfig, notConnectedMessage } from '../server/config.js';
import { createStore } from '../server/store.js';
import { createZohoSheet } from '../server/zoho.js';

const config = loadConfig();
if (config.zoho.missing.length) {
  console.log(notConnectedMessage(config.zoho.missing));
  process.exit(1);
}
const zoho = createZohoSheet(config.zoho);
const { state } = await zoho.call({ action: 'read' });
const names = state.registrations.filter((row) => row[3]).map((row) => row[0]);

if (process.argv[2] !== '--yes') {
  console.log(`This would delete ${names.length} registration(s) from ${state.sheetUrl}${names.length ? `:\n  ${names.join(', ')}` : '.'}
Everyone in them could draw again. To go ahead, run:  npm run reset -- --yes`);
  process.exit(0);
}
const cleared = await zoho.clearRegistrations();
// Set the "not drawn yet" rows up again, one per employee.
await createStore(zoho.call).read();
console.log(`Deleted ${cleared} draw(s). The sheet is ready for the real draw.
The pairs come from DRAW_SECRET, so the same list gives the same pairs again. For new
pairs, change DRAW_SECRET (in .env, and on Vercel) before anyone draws.`);
