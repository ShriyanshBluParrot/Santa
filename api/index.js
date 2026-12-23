// Vercel runs this file for every /api/... request (see vercel.json). The pages
// in public/ are served by Vercel directly. Settings come from the project's
// Environment Variables, the same names as in .env.example.
import { getCache, waitUntil } from '@vercel/functions';
import { loadConfig } from '../server/config.js';
import { createMailer } from '../server/email.js';
import { buildApp } from '../server/index.js';
import { createZohoSheet } from '../server/zoho.js';

let handler;
try {
  const config = loadConfig();
  // The Runtime Cache lets every copy share one Zoho sign-in (see zoho.js).
  const sheet = config.zoho.missing.length ? null : createZohoSheet(config.zoho, { sharedCache: getCache() });
  // waitUntil lets the email go out after the person already sees their name.
  handler = buildApp(config, { sheet, sendEmail: createMailer(config), background: (work) => waitUntil(work) }).app;
} catch (err) {
  console.error(err.message);
  handler = (req, res) => {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'not_set_up', message: 'The app isn’t set up yet. Please tell the organiser.', detail: err.message }));
  };
}

export default handler;
