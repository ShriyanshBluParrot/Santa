// A stand-in for Zoho's OAuth and Sheet APIs, at the HTTP level, so tests and
// the demo run the real Zoho client code. It answers like the documented API.

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const failure = (code, message, status = 400) => json({ status: 'failure', error_code: String(code), error_message: message }, status);

export const FAKE_SETTINGS = {
  clientId: '1000.test', clientSecret: 'secret',
  sheet: 'https://workdrive.zohopublic.in/sheet/open/fakesheet0000000000000000000000000001',
  accountsUrl: 'https://accounts.zoho.in', apiUrl: 'https://sheet.zoho.in/api/v2',
};

export function createFakeZoho({ delayMs = 0, firstTab = [], limitPerMinute = Infinity, now = Date.now } = {}) {
  const book = [{ name: 'Sheet1', grid: firstTab }];
  const tokens = new Set();
  let issued = 0;
  const calls = new Map();
  const fake = {
    down: false, loseNextWrite: false, expireToken() { tokens.clear(); }, calls: [], signIns: 0, refuseSignIns: false,
    /** A tab as rows of text, without trailing empty rows. */
    tab(name) {
      const grid = book.find((t) => t.name === name)?.grid;
      if (!grid) return undefined;
      const rows = grid.map((row) => Array.from(row ?? [], (cell) => cell ?? ''));
      while (rows.length && rows.at(-1).every((cell) => !cell)) rows.pop();
      return rows.map((row) => { const r = [...row]; while (r.length && !r.at(-1)) r.pop(); return r; });
    },
    tabNames: () => book.map((t) => t.name),
    /** The live cells of a tab, for tests that edit the sheet by hand. */
    grid: (name) => book.find((t) => t.name === name)?.grid,
  };

  fake.fetch = async (url, { body, headers = {} } = {}) => {
    await new Promise((resolve) => { setTimeout(resolve, delayMs); });
    if (fake.down) throw new TypeError('fetch failed');
    const params = Object.fromEntries(new URLSearchParams(body));

    if (url === `${FAKE_SETTINGS.accountsUrl}/oauth/v2/token`) {
      const ok = params.grant_type === 'client_credentials' && params.client_id === FAKE_SETTINGS.clientId
        && params.client_secret === FAKE_SETTINGS.clientSecret && params.scope === 'ZohoSheet.dataAPI.READ,ZohoSheet.dataAPI.UPDATE';
      fake.signIns++;
      if (!ok) return json({ error: 'invalid_client' });
      if (fake.refuseSignIns) return json({ error_description: 'You have made too many requests continuously. Please try again after some time.', error: 'Access Denied', status: 'failure' });
      const token = `token-${++issued}`;
      tokens.add(token);
      return json({ access_token: token, api_domain: 'https://www.zohoapis.in', token_type: 'Bearer', expires_in: 3600 });
    }
    if (!url.startsWith(`${FAKE_SETTINGS.apiUrl}/`)) throw new Error(`unexpected URL ${url}`);
    if (!tokens.has(String(headers.authorization).replace('Zoho-oauthtoken ', ''))) return failure(2401, 'Authentication failure', 401);

    const { method } = params;
    fake.calls.push(method);
    const times = (calls.get(method) ?? []).filter((t) => now() - t < 60_000);
    calls.set(method, [...times, now()]);
    if (times.length >= limitPerMinute) return failure(2950, 'Throttle limit exceeded');

    const tab = book.find((t) => t.name === params.worksheet_name);
    const list = () => book.map((t, i) => ({ worksheet_name: t.name, worksheet_id: `${i}#` }));
    switch (method) {
      case 'worksheet.list':
        return json({ worksheet_names: list(), method, status: 'success' });
      case 'worksheet.insert':
        if (tab) return failure(2868, 'Worksheet name already exists');
        book.push({ name: params.worksheet_name, grid: [] });
        return json({ worksheet_names: list(), new_worksheet_name: params.worksheet_name, method, status: 'success' });
      case 'worksheet.content.get': {
        if (!tab) return failure(2863, 'No such worksheet');
        const [r1, c1] = [Number(params.start_row || 1), Number(params.start_column || 1)];
        const [r2, c2] = [Number(params.end_row || 65536), Number(params.end_column || 256)];
        // Like Zoho, only cells with content are listed.
        const rangeDetails = tab.grid.flatMap((row, i) => {
          const cells = (row ?? []).flatMap((content, j) =>
            content && i + 1 >= r1 && i + 1 <= r2 && j + 1 >= c1 && j + 1 <= c2 ? [{ column_index: j + 1, content }] : []);
          return cells.length ? [{ row_index: i + 1, row_details: cells }] : [];
        });
        return json({ range_details: rangeDetails, method, status: 'success' });
      }
      case 'worksheet.csvdata.set': {
        if (!tab) return failure(2863, 'No such worksheet');
        // Like Zoho: the CSV is decoded once more when that is possible.
        let csv = params.data;
        try { csv = decodeURIComponent(csv.replace(/\+/g, ' ')); } catch { /* kept as it is */ }
        parseCsv(csv).forEach((values, i) => {
          const r = Number(params.row) - 1 + i;
          tab.grid[r] ??= [];
          values.forEach((value, j) => {
            if (value === '' && params.ignore_empty === 'true') return;
            tab.grid[r][Number(params.column) - 1 + j] = value;
          });
        });
        if (fake.loseNextWrite) { fake.loseNextWrite = false; throw new TypeError('fetch failed: connection reset'); }
        return json({ method, status: 'success' });
      }
      case 'range.content.clear':
        if (!tab) return failure(2863, 'No such worksheet');
        for (let r = Number(params.start_row) - 1; r < Number(params.end_row); r++) {
          for (let c = Number(params.start_column) - 1; c < Number(params.end_column); c++) if (tab.grid[r]) tab.grid[r][c] = '';
        }
        return json({ method, status: 'success' });
      default:
        return failure(2832, `Unknown method ${method}`);
    }
  };
  return fake;
}

function parseCsv(text) {
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { rows.at(-1).push(cell); cell = ''; } else if (ch === '\n') { rows.at(-1).push(cell); cell = ''; rows.push([]); } else if (ch !== '\r') cell += ch;
  }
  rows.at(-1).push(cell);
  return rows;
}
