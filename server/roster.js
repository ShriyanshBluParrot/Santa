import { readSheet } from 'read-excel-file/node';

export const cleanText = (value) => String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
export const nameKey = (value) => cleanText(value).toLowerCase();

const NAME_HEADERS = ['name', 'full name', 'employee', 'employee name', 'employees'];
const TEAM_HEADERS = ['designation', 'team', 'department', 'team name', 'dept', 'role'];

/** Accepts names one per line, CSV, or cells pasted from a spreadsheet. */
export function parseRosterText(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const separator = lines.some((line) => line.includes('\t')) ? '\t' : ',';
  return parseRosterRows(lines.map((line) => splitLine(line, separator)));
}

export async function parseRosterFile(filename, buffer) {
  if (/\.xlsx$/i.test(filename)) return parseRosterRows(await readSheet(buffer));
  if (/\.(csv|tsv|txt)$/i.test(filename)) return parseRosterText(buffer.toString('utf8'));
  throw new Error('Please upload a .xlsx, .csv or .txt file.');
}

/**
 * Finds name and team columns from a header row if there is one. Without a
 * header, a leading serial number is ignored and the next two cells are used.
 */
function parseRosterRows(rows) {
  let nameAt = -1;
  let teamAt = -1;
  const people = [];
  const seen = new Set();
  const repeated = [];

  for (const row of rows) {
    // Zoho Sheet runs any cell that starts with "=" as a formula; no name or team does.
    const cells = row.map((cell) => cleanText(cell).replace(/^=+\s*/, ''));
    if (cells.every((cell) => !cell)) continue;

    if (nameAt === -1 && people.length === 0) {
      const lower = cells.map((cell) => cell.toLowerCase());
      const found = lower.findIndex((cell) => NAME_HEADERS.includes(cell));
      if (found !== -1) {
        nameAt = found;
        teamAt = lower.findIndex((cell) => TEAM_HEADERS.includes(cell));
        continue;
      }
    }

    let name;
    let team;
    if (nameAt !== -1) {
      name = cells[nameAt];
      team = teamAt === -1 ? '' : cells[teamAt];
    } else {
      [name, team] = /^\d+[.)]?$/.test(cells[0]) ? cells.slice(1) : cells;
    }
    if (!name) continue;
    if (name.length > 80) throw new Error(`"${name.slice(0, 40)}…" is too long to be a name.`);

    const key = nameKey(name);
    if (seen.has(key)) repeated.push(name);
    else {
      seen.add(key);
      people.push({ name, team: (team ?? '').slice(0, 80) });
    }
  }
  return { people, repeated };
}

function splitLine(line, separator) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === separator) { cells.push(cell); cell = ''; }
    else cell += ch;
  }
  cells.push(cell);
  return cells;
}
