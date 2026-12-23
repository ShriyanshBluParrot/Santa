import { createHash } from 'node:crypto';
import { REMOVED, SHEET_COLUMNS } from './store.js';

const EMPLOYEES_TAB = 'Employees';
const EMPLOYEE_HEADERS = ['Name', 'Designation'];
const OWN_TAB = 'Secret Santa'; // used when the first tab already holds something else
const SCOPE = 'ZohoSheet.dataAPI.READ,ZohoSheet.dataAPI.UPDATE';

const HINTS = {
  2401: 'Zoho did not accept the sign-in. Check ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET in .env.',
  2402: 'The connected Zoho account can only view this sheet. It needs edit access.',
  2403: 'The Zoho sign-in is missing a permission for Zoho Sheet.',
  2404: 'The connected Zoho account has no access to this sheet.',
  2862: 'Zoho can’t find the sheet. Check ZOHO_SHEET in .env.',
  2950: 'Zoho’s per-minute limit for this sheet was reached, so Zoho pauses it for 5 minutes.',
};

/** Reads the resource id out of a Zoho Sheet or WorkDrive link, or returns the id as given. */
export function sheetIdFrom(text) {
  return String(text ?? '').trim().split(/[?#]/)[0].split('/').filter(Boolean).pop() ?? '';
}

/**
 * The Zoho Sheet behind the store. It answers the store's two requests:
 *   read   -> everything in the sheet, plus a version fingerprint
 *   commit -> saves changes, but only if the sheet still has that version
 *
 * Zoho has no way to lock a sheet, so several copies of the server can't take
 * turns. They don't need to: the pairs never depend on timing (see draw.js),
 * each person has their own row, and a commit writes only the rows it changed.
 * Zoho blocks a sheet for 5 minutes if it gets too many calls in a minute,
 * so calls are spaced out to stay under its published limits.
 */
export function createZohoSheet(settings, options = {}) {
  const { clientId, clientSecret, refreshToken, sheet, accountsUrl, apiUrl } = settings;
  // A Self Client can sign in with just its ID and secret. A refresh token is used if one is given.
  const {
    fetch: send = globalThis.fetch,
    now = Date.now,
    wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    perMinute = 40, // Zoho's lowest published limit is 60 a minute
    trustMs = 5000, // how long our own last view of the sheet counts as current
    // Vercel's Runtime Cache: one sign-in serves every copy of the server for its
    // hour. Zoho refuses sign-ins for a while after too many, and on Vercel each
    // new copy would otherwise sign in again.
    sharedCache = null,
  } = options;
  const sheetId = sheetIdFrom(sheet);
  const sheetUrl = `${new URL(apiUrl).origin}/sheet/open/${sheetId}`;

  let access = null; // { token, until }
  let rejected = null; // a token Zoho has turned down, never to be taken from the cache again
  let signInError = null; // { error, retryAt }
  const cacheKey = `secret-santa-zoho-${createHash('sha256').update(`${clientId}|${sheetId}`).digest('hex').slice(0, 16)}`;
  // The cache only helps: if it fails, the app signs in by itself as usual.
  const shared = {
    get: async (name) => { try { return (await sharedCache?.get(`${cacheKey}-${name}`)) ?? null; } catch { return null; } },
    set: async (name, value, until) => {
      try { await sharedCache?.set(`${cacheKey}-${name}`, value, { ttl: Math.max(1, Math.floor((until - now()) / 1000)) }); } catch { /* see above */ }
    },
  };
  const refused = () => {
    const error = new Error('Zoho is refusing new sign-ins for a few minutes because there were too many in a row. The app tries again by itself every minute.');
    error.signIn = true;
    return error;
  };
  let refreshing = null;
  let tabs = null; // { registrations, employees }
  let known = null; // { registrations, employees, version, at }
  const recentCalls = new Map();

  async function token() {
    if (access && access.until > now()) return access.token;
    // After a refused sign-in, wait before asking again: Zoho blocks sign-ins
    // for a while after too many, and every extra try makes the block last longer.
    if (signInError && now() < signInError.retryAt) throw signInError.error;
    refreshing ??= (async () => {
      try {
        // Another copy of the server may already have signed in, or been refused.
        const cached = await shared.get('token');
        if (cached?.token && cached.until > now() && cached.token !== rejected) {
          access = cached;
          return access.token;
        }
        const blockedUntil = Number(await shared.get('blocked')) || 0;
        if (blockedUntil > now()) {
          signInError = { error: refused(), retryAt: blockedUntil };
          throw signInError.error;
        }
        const response = await send(`${accountsUrl}/oauth/v2/token`, {
          method: 'POST',
          body: new URLSearchParams(refreshToken
            ? { refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token' }
            : { client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials', scope: SCOPE }),
          signal: AbortSignal.timeout(20_000),
        });
        const data = await response.json().catch(() => ({}));
        if (!data.access_token) {
          const busy = /too many requests/i.test(data.error_description ?? '');
          const error = busy ? refused() : new Error(`Zoho sign-in failed (${data.error ?? `HTTP ${response.status}`}). Check ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET in .env.`);
          error.signIn = true;
          signInError = { error, retryAt: now() + (busy ? 60_000 : 15_000) };
          if (busy) await shared.set('blocked', signInError.retryAt, signInError.retryAt);
          throw error;
        }
        signInError = null;
        access = { token: data.access_token, until: now() + (Number(data.expires_in) || 3600) * 1000 - 120_000 };
        await shared.set('token', access, access.until);
        return access.token;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function spaceOut(method) {
    const times = recentCalls.get(method) ?? [];
    recentCalls.set(method, times);
    for (;;) {
      while (times.length && now() - times[0] >= 60_000) times.shift();
      if (times.length < perMinute) { times.push(now()); return; }
      await wait(times[0] + 60_000 - now() + 50);
    }
  }

  async function api(method, params = {}, retried = false) {
    await spaceOut(method);
    let response;
    try {
      response = await send(`${apiUrl}/${encodeURIComponent(sheetId)}`, {
        method: 'POST',
        headers: { authorization: `Zoho-oauthtoken ${await token()}` },
        body: new URLSearchParams({ method, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (err.signIn) throw err;
      throw new Error(`Zoho Sheet could not be reached (${err.message}).`);
    }
    const data = await response.json().catch(() => null);
    if (data?.status === 'success') return data;
    const code = Number(data?.error_code) || response.status;
    if ((code === 2401 || response.status === 401) && !retried) {
      rejected = access?.token ?? null;
      access = null;
      return api(method, params, true);
    }
    if (code === 2863) tabs = null; // a tab was deleted or renamed
    const error = new Error(HINTS[code] ?? `Zoho Sheet error ${code}: ${data?.error_message ?? `HTTP ${response.status}`}`);
    error.zohoCode = code;
    throw error;
  }

  /** A tab as rows of text, header included, without trailing empty rows. */
  async function readTab(name, columns) {
    const { range_details: rows = [] } = await api('worksheet.content.get', {
      worksheet_name: name, start_row: 1, start_column: 1, end_column: columns,
    });
    const grid = [];
    for (const { row_index: row, row_details: cells = [] } of rows) {
      const values = Array(columns).fill('');
      for (const { column_index: column, content } of cells) {
        if (column >= 1 && column <= columns) values[column - 1] = String(content ?? '').trim();
      }
      grid[row - 1] = values;
    }
    for (let i = 0; i < grid.length; i++) grid[i] ??= Array(columns).fill('');
    while (grid.length && grid.at(-1).every((cell) => !cell)) grid.pop();
    return grid;
  }

  // Zoho decodes the CSV a second time whenever it can, which turns "+" into a
  // space (sb+x@... became "sb x@..."). Encoding it once more makes that second
  // decode give back exactly what was written.
  const writeRows = (name, row, rows) =>
    api('worksheet.csvdata.set', { worksheet_name: name, row, column: 1, data: encodeURIComponent(toCsv(rows)), ignore_empty: false });

  async function addTab(name) {
    try {
      await api('worksheet.insert', { worksheet_name: name });
    } catch (err) {
      if (err.zohoCode !== 2868) throw err; // 2868: it already exists
    }
  }

  /** Finds the registrations tab (setting it up if needed) and the employees tab. */
  async function findTabs() {
    const names = (await api('worksheet.list')).worksheet_names.map((tab) => tab.worksheet_name);
    let registrations = names.includes(OWN_TAB) ? OWN_TAB : names[0];
    const top = await readTab(registrations, SHEET_COLUMNS.length);
    if (!top.length) {
      await writeRows(registrations, 1, [SHEET_COLUMNS]);
    } else if (top[0][0] !== SHEET_COLUMNS[0]) {
      // The first tab holds something else, such as an employee list. Leave it alone.
      registrations = OWN_TAB;
      await addTab(OWN_TAB);
      await writeRows(OWN_TAB, 1, [SHEET_COLUMNS]);
    }
    return { registrations, employees: names.includes(EMPLOYEES_TAB) ? EMPLOYEES_TAB : null };
  }

  /** With rowsOnly, the employee list we already have is kept: one call instead of two. */
  async function read({ rowsOnly = false } = {}) {
    tabs ??= await findTabs();
    const registrations = (await readTab(tabs.registrations, SHEET_COLUMNS.length)).slice(1);
    const employees = rowsOnly && known ? known.employees : tabs.employees ? (await readTab(tabs.employees, 2)).slice(1) : null;
    known = { registrations, employees, version: versionOf(registrations, employees), at: now() };
    return known;
  }

  const stateOf = ({ registrations, employees, version }) => ({ sheetUrl, registrations, employees, version });

  async function commit({ version, registrations: changes = [], employees, fresh = false }) {
    const current = !fresh && known && now() - known.at <= trustMs ? known : await read({ rowsOnly: fresh === 'rows' });
    // Setting the rows up again, or changing the employee list, needs the whole
    // sheet unchanged. Anything else only needs its own rows unchanged, so copies
    // of the server busy with other people's rows don't hold each other up.
    const stale = fresh === 'all' || employees
      ? current.version !== version
      : changes.some(({ row, was = [] }) => essentials(current.registrations[row - 2]) !== essentials(was));
    if (stale) return { ok: true, conflict: true, state: stateOf(current) };

    const rows = current.registrations.map((row) => [...row]);
    const changedAssignments = [];
    for (const { row, values } of changes) {
      const old = rows[row - 2];
      if (old?.[3] && (old[0] !== values[0] || old[3] !== values[3])) changedAssignments.push({ old, values });
      while (rows.length < row - 1) rows.push(Array(SHEET_COLUMNS.length).fill(''));
      rows[row - 2] = values.map((value) => String(value ?? ''));
    }
    // An assignment never changes, except to clear a draw of a person who was
    // taken out of the game (whose row stays, marked removed).
    const removed = new Set(rows.filter((r) => r[5] === REMOVED && !r[3]).map((r) => r[0]));
    for (const { old, values } of changedAssignments) {
      if (old[0] !== values[0] || values[3] || !removed.has(old[3])) {
        throw new Error('An existing assignment can never be changed.');
      }
    }

    known = null; // until the writes below have all succeeded
    // Only rows that changed are written, so a row that another copy of the
    // server has just filled in is never overwritten. Neighbouring rows share a call.
    for (const [first, last] of runsOf(changes.map((c) => c.row))) {
      await writeRows(tabs.registrations, first, rows.slice(first - 2, last - 1));
    }
    while (rows.length && rows.at(-1).every((cell) => !cell)) rows.pop();
    let list = current.employees;
    if (employees) {
      if (!tabs.employees) {
        await addTab(EMPLOYEES_TAB);
        tabs.employees = EMPLOYEES_TAB;
      }
      await writeRows(EMPLOYEES_TAB, 1, [EMPLOYEE_HEADERS, ...employees]);
      const before = current.employees?.length ?? 0;
      if (before > employees.length) {
        await api('range.content.clear', {
          worksheet_name: EMPLOYEES_TAB, start_row: employees.length + 2, start_column: 1, end_row: before + 1, end_column: 2,
        });
      }
      list = employees.map((row) => row.map(String));
    }
    known = { registrations: rows, employees: list, version: versionOf(rows, list), at: now() };
    return { ok: true, version: known.version, state: stateOf(known) };
  }

  return {
    sheetUrl,
    /** The store's two requests, plus "clear", which empties the registrations tab. */
    async call(request) {
      if (request.action === 'read') return { ok: true, state: stateOf(await read()) };
      if (request.action === 'commit') return commit(request);
      throw new Error(`Unknown request ${request.action}`);
    },
    /** Empties the registrations tab and returns how many people had drawn. The app sets the rows up again. */
    async clearRegistrations() {
      const { registrations } = await read();
      if (registrations.length) {
        await api('range.content.clear', {
          worksheet_name: tabs.registrations, start_row: 2, start_column: 1, end_row: registrations.length + 1, end_column: SHEET_COLUMNS.length,
        });
      }
      known = null;
      return registrations.filter((row) => row[3]).length;
    },
    tabs: async () => { tabs ??= await findTabs(); return tabs; },
  };
}

/**
 * Changes only in what the app relies on count as a new version. Zoho may show
 * a phone or a date differently from how it was written, and that alone must
 * not look like somebody else editing the sheet.
 */
function versionOf(registrations, employees) {
  return createHash('sha256').update(JSON.stringify([registrations.map(essentials), employees])).digest('base64url');
}

/** What the app relies on in a row: name, email, person drawn and email status. */
function essentials(row = []) {
  return JSON.stringify([row[0] ?? '', row[2] ?? '', row[3] ?? '', row[6] ?? '']);
}

/** Row numbers grouped into runs of neighbours: [2, 3, 4, 9] -> [[2, 4], [9, 9]]. */
function runsOf(rowNumbers) {
  const runs = [];
  for (const row of [...new Set(rowNumbers)].sort((a, b) => a - b)) {
    if (runs.length && runs.at(-1)[1] === row - 1) runs.at(-1)[1] = row;
    else runs.push([row, row]);
  }
  return runs;
}

function toCsv(rows) {
  const cell = (value) => {
    const text = String(value ?? '');
    return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return rows.map((row) => row.map(cell).join(',')).join('\n');
}
