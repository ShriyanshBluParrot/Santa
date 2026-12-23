import { createHash, createHmac, scryptSync, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import writeExcelFile from 'write-excel-file/node';
import { ROOT } from './config.js';
import { AppError } from './errors.js';
import { parseRosterFile, parseRosterText } from './roster.js';
import { codeEmail } from './email.js';
import { cleanEmail, localTime } from './santa.js';
import { SHEET_COLUMNS } from './store.js';
import { CODE_MINUTES, createVerifier } from './verify.js';

const SESSION_HOURS = 12;
const COOKIE = 'santa_admin';

/**
 * `background(promise)` keeps work going after the reply: Vercel's waitUntil there, nothing needed elsewhere.
 * With `sendEmail`, everyone proves their email address with a one-time code before drawing.
 */
export function createApp({ santa, config, delivery, sendEmail = null, background = () => {} }) {
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
    strictTransportSecurity: config.production,
  }));
  app.use(express.json({ limit: '300kb' }));

  // An office usually shares one public IP address, so the employee limit allows
  // the whole company to draw at the same moment. Admin sign-in is much stricter.
  const limit = (max, options = {}) => rateLimit({
    windowMs: 10 * 60_000, limit: max, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' }),
    ...options,
  });

  // ---- Employees ----------------------------------------------------------

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  // Step 1: check the details, then email a one-time code.
  const verifier = createVerifier(config.drawSecret);
  const lastCode = new Map(); // email -> when a code was last sent by this copy
  app.post('/api/code', limit(300), async (req, res) => {
    const email = await santa.checkCanDraw(req.body);
    if (!sendEmail) return res.json({ needed: false });
    if (Date.now() - (lastCode.get(email) ?? 0) < 30_000) {
      throw new AppError(429, 'code_wait', 'We just sent you a code. Please wait half a minute before asking for another.');
    }
    lastCode.set(email, Date.now());
    const { code, token } = verifier.issue(email);
    try {
      await sendEmail(email, codeEmail(code, CODE_MINUTES));
    } catch (err) {
      lastCode.delete(email);
      console.error('A code email failed:', err.message);
      throw new AppError(502, 'code_not_sent', 'We couldn’t send a code to that address. Check it, or try again in a minute.', { field: 'email' });
    }
    res.set('cache-control', 'no-store').json({ needed: true, token, minutes: CODE_MINUTES });
  });

  // Step 2: with the right code, draw.
  app.post('/api/register', limit(300), async (req, res) => {
    if (sendEmail) verifier.check(req.body?.token, req.body?.code, cleanEmail(req.body?.email));
    const result = await santa.register(req.body);
    res.set('cache-control', 'no-store').json({ ...result, emailOn: Boolean(config.email.provider) });
    // This person's email now, plus any earlier email that failed and is due another try.
    background(Promise.all([delivery.kick(result.name), delivery.kick()]));
  });

  app.post('/api/resend', limit(60), async (req, res) => {
    const name = await santa.requestResend(req.body);
    res.json({ ok: true });
    if (name) background(delivery.kick(name));
  });

  // ---- Admin --------------------------------------------------------------

  const admin = express.Router();
  app.use('/api/admin', (req, res, next) => { res.set('cache-control', 'no-store'); next(); }, admin);

  // The session cookie is an expiry time signed with a key made from the admin
  // password, so nothing is stored and a new password signs everyone out.
  const sessionKey = scryptSync(config.adminPassword, 'secret-santa-admin-session', 32);
  const sign = (expires) => createHmac('sha256', sessionKey).update(String(expires)).digest('base64url');
  const sameText = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

  admin.post('/login', limit(10, { skipSuccessfulRequests: true }), (req, res) => {
    if (!sameText(String(req.body?.password ?? ''), config.adminPassword)) {
      throw new AppError(401, 'wrong_password', 'That password is not correct.');
    }
    const maxAge = SESSION_HOURS * 3600_000;
    const expires = Date.now() + maxAge;
    res.cookie(COOKIE, `${expires}.${sign(expires)}`, cookieOptions(req, { maxAge })).json({ ok: true });
  });

  // Everything registered on this router after this point needs a valid session.
  admin.use((req, res, next) => {
    const [expires = '', signature = ''] = readCookie(req, COOKIE).split('.');
    if (!sameText(signature, sign(expires)) || Number(expires) < Date.now()) {
      throw new AppError(401, 'signed_out', 'Please sign in.');
    }
    next();
  });

  admin.post('/logout', (req, res) => res.clearCookie(COOKIE, cookieOptions(req)).json({ ok: true }));

  admin.get('/overview', async (req, res) => {
    let data;
    try {
      data = await santa.overview({ withPairs: req.query.pairs === '1', maxAgeMs: 8000 });
    } catch (err) {
      if (err.code !== 'storage_down') throw err;
      throw new AppError(503, 'storage_down', `The Zoho Sheet can’t be reached. ${err.extra.cause}`);
    }
    res.json({
      people: data.people,
      sheetUrl: data.sheetUrl,
      started: data.started,
      emailOn: Boolean(config.email.provider),
    });
    background(delivery.kick()); // retries that are due
  });

  admin.post('/employees', async (req, res) => {
    res.json(await santa.addEmployees(parseRosterText(String(req.body?.text ?? ''))));
  });

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });
  admin.post('/employees/upload', upload.single('file'), async (req, res) => {
    if (!req.file) throw new AppError(422, 'no_file', 'Choose a file to upload.');
    let roster;
    try {
      roster = await parseRosterFile(req.file.originalname, req.file.buffer);
    } catch (err) {
      throw new AppError(422, 'bad_file', `That file couldn’t be read. ${err.message}`);
    }
    res.json(await santa.addEmployees(roster));
  });

  admin.post('/employees/remove', async (req, res) => {
    const { redraw } = await santa.removeEmployee(req.body?.name);
    if (redraw) delivery.forget(redraw); // their next email starts from scratch
    res.json({ ok: true, redraw: Boolean(redraw) });
  });

  admin.post('/resend', async (req, res) => {
    await santa.adminResend(req.body?.name, req.body?.email);
    delivery.forget(req.body?.name);
    res.json({ ok: true });
    background(delivery.kick(req.body?.name));
  });

  admin.get('/export.xlsx', async (req, res) => {
    const { people } = await santa.overview({ withPairs: true });
    const drew = people.filter((p) => p.registration).sort((a, b) => a.registration.order - b.registration.order);
    const header = (titles) => titles.map((value) => ({ value, fontWeight: 'bold', textColor: '#ffffff', backgroundColor: '#0d3b2c' }));
    const text = (values) => values.map((value) => ({ type: String, value }));

    const file = await writeExcelFile([
      {
        sheet: 'Assignments',
        data: [header(SHEET_COLUMNS), ...drew.map(({ name, registration: r }) =>
          text([name, r.phone, r.email, r.receiver, r.registeredAt, r.assignmentStatus, r.emailStatus]))],
        columns: [26, 20, 34, 30, 24, 18, 22].map((width) => ({ width })),
        stickyRowsCount: 1,
      },
      {
        sheet: 'Not yet participated',
        data: [header(['Employee Name', 'Designation']), ...people.filter((p) => !p.registration).map((p) => text([p.name, p.team]))],
        columns: [{ width: 28 }, { width: 32 }],
        stickyRowsCount: 1,
      },
    ]).toBuffer();
    res.attachment(`secret-santa-${localTime().slice(0, 10)}.xlsx`).send(file);
  });

  // ---- Pages --------------------------------------------------------------

  app.use('/api', (req, res) => res.status(404).json({ error: 'not_found', message: 'Not found.' }));
  const pages = path.join(ROOT, 'public');
  app.use('/fonts', express.static(path.join(pages, 'fonts'), { maxAge: '365d', immutable: true }));
  app.use(express.static(pages, { extensions: ['html'] }));
  app.use((req, res) => res.redirect('/'));

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof AppError) {
      const { cause, ...extra } = err.extra; // technical detail stays on the server
      return res.status(err.status).json({ error: err.code, message: err.message, ...extra });
    }
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'too_big', message: 'That file is larger than 2 MB.' });
    }
    if (err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: 'bad_request', message: 'That request couldn’t be understood.' });
    }
    console.error(`${req.method} ${req.path} failed:`, err);
    return res.status(500).json({ error: 'server_error', message: 'Something went wrong on our side. Please try again in a moment.' });
  });

  return app;
}

function cookieOptions(req, extra = {}) {
  return { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/api/admin', ...extra };
}

function readCookie(req, name) {
  const found = (req.headers.cookie ?? '').split(/;\s*/).find((part) => part.startsWith(`${name}=`));
  return found?.slice(name.length + 1) ?? '';
}
