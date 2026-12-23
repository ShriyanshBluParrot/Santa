import { AppError } from './errors.js';

export const SHEET_COLUMNS = [
  'Employee Name', 'Phone Number', 'Email Address', 'Assigned Secret Santa Person',
  'Registration Date & Time', 'Assignment Status', 'Email Delivery Status',
];
export const NOT_DRAWN = 'Not drawn yet';
/** A row the organiser took out after drawing started. It stays in the sheet so nobody else's pair changes. */
export const REMOVED = 'Removed from the game';
const FIELDS = ['name', 'phone', 'email', 'receiver', 'registeredAt', 'assignmentStatus', 'emailStatus'];
const toRow = (registration) => FIELDS.map((field) => registration?.[field] ?? '');
const notDrawn = (name) => ({ name, phone: '', email: '', receiver: '', registeredAt: '', assignmentStatus: NOT_DRAWN, emailStatus: '' });
const hasStarted = (state) => state.registrations.some((r) => r.receiver.trim());

/**
 * The Zoho Sheet as this app's data store.
 *
 * The registrations tab has one row per employee, set up in advance. Each draw
 * fills in only that person's row, and only rows that changed are written, so
 * several copies of the server (as Vercel runs) never overwrite each other's
 * draws. Until the first draw the rows follow the employee list; after it, the
 * list of people taking part is fixed.
 *
 * `update(change)` is the only way to modify anything. Each change is a plain
 * function that edits a draft of the sheet's contents. The draft is saved only
 * if the rows it changes still hold what the draft was based on; if not, the
 * function runs again on the new contents.
 *
 * Zoho takes a second or so per call, so changes that arrive while one is
 * being saved wait and are then saved together.
 */
export function createStore(callSheet, { seedEmployees = [] } = {}) {
  let cache = null; // the last contents we know of: { version, sheetUrl, employees, registrations }
  let cachedAt = 0;
  let waiting = [];
  let working = false;

  function remember(state) {
    cache = state;
    cachedAt = Date.now();
    return state;
  }

  function fromSheet({ version, sheetUrl, employees, registrations }) {
    return remember({
      version,
      sheetUrl,
      employees: employees && employees.filter((row) => row[0].trim()).map(([name, team]) => ({ name, team })),
      registrations: registrations.map((row) => Object.fromEntries(FIELDS.map((field, i) => [field, row[i]]))),
    });
  }

  async function load() {
    const state = fromSheet((await callSheet({ action: 'read' })).state);
    if (state.employees) return state;
    // First run: put the starting employee list into its own tab.
    const reply = await save(state, { ...state, employees: seedEmployees });
    return reply ?? load();
  }

  /** Until somebody has drawn, there is one "not drawn yet" row per employee, in the list's order. */
  function followList(draft) {
    if (!draft.employees || hasStarted(draft)) return;
    const rows = draft.employees.map((e) => notDrawn(e.name));
    if (JSON.stringify(rows.map(toRow)) !== JSON.stringify(draft.registrations.map(toRow))) draft.registrations = rows;
  }

  /** Returns the saved state, or null if the sheet had changed in the meantime. */
  async function save(before, draft) {
    const changedRows = [];
    for (let i = 0; i < Math.max(draft.registrations.length, before.registrations.length); i++) {
      const values = toRow(draft.registrations[i]);
      const was = toRow(before.registrations[i]);
      if (JSON.stringify(values) !== JSON.stringify(was)) changedRows.push({ row: i + 2, values, was });
    }
    const employeesChanged = JSON.stringify(draft.employees) !== JSON.stringify(before.employees);
    if (!changedRows.length && !employeesChanged) return before;

    const renamed = draft.registrations.some((r, i) => r.name !== before.registrations[i]?.name)
      || draft.registrations.length !== before.registrations.length;
    const newDraw = draft.registrations.some((r, i) => r.receiver && !before.registrations[i]?.receiver);
    const reply = await callSheet({
      action: 'commit',
      version: before.version,
      // Setting the rows up again, or a new draw, must be checked against what the
      // sheet holds right now: another copy of the server may have just changed it.
      fresh: renamed ? 'all' : newDraw ? 'rows' : false,
      registrations: changedRows,
      ...(employeesChanged && { employees: draft.employees.map((e) => [e.name, e.team]) }),
    });
    if (reply.conflict) {
      fromSheet(reply.state);
      return null;
    }
    // The sheet as it is now: our changes plus anything another copy saved meanwhile.
    return fromSheet(reply.state);
  }

  async function saveTogether(jobs) {
    let failures = 0;
    if (jobs.some((job) => job.notBefore > cachedAt)) cache = null;
    let fresh = !cache;
    let uncertain = false; // the last save failed, so it may or may not have reached the sheet
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const before = cache ?? await load();
        const draft = structuredClone(before);
        followList(draft);
        const outcomes = jobs.map((job) => {
          try {
            return { value: job.change(draft, { uncertain }) };
          } catch (error) {
            return { error };
          }
        });
        followList(draft); // a change to the list moves the rows in the same save
        // Before refusing somebody, make sure it isn't because our copy is old.
        if (!fresh && outcomes.some((outcome) => outcome.error)) {
          await load();
          fresh = true;
          continue;
        }
        const saved = await save(before, draft);
        fresh = true;
        if (saved) return outcomes;
      } catch (error) {
        // The save may or may not have reached the sheet, so look again.
        cache = null;
        fresh = true;
        uncertain = true;
        if (++failures > 2) throw error;
        await new Promise((resolve) => { setTimeout(resolve, 400 * failures); });
      }
    }
    throw new Error('The sheet kept changing while saving.');
  }

  async function work() {
    if (working) return;
    working = true;
    while (waiting.length) {
      const jobs = waiting;
      waiting = [];
      try {
        const outcomes = await saveTogether(jobs);
        jobs.forEach((job, i) => (outcomes[i].error ? job.reject(outcomes[i].error) : job.resolve(outcomes[i].value)));
      } catch (error) {
        console.error('Zoho Sheet could not be updated:', error.message);
        for (const job of jobs) job.reject(storageProblem(error));
      }
    }
    working = false;
  }

  function enqueue(change, notBefore = 0) {
    return new Promise((resolve, reject) => {
      waiting.push({ change, notBefore, resolve, reject });
      work();
    });
  }

  return {
    /**
     * `change(draft, { uncertain })` must be synchronous, and must throw before
     * editing the draft rather than after. It may run more than once; uncertain
     * says the previous run's save failed and may still have reached the sheet.
     */
    update: (change) => enqueue(change),
    /** The current contents, at most `maxAgeMs` old. */
    async read(maxAgeMs = 0) {
      const notBefore = Date.now() - maxAgeMs;
      if (cache && cachedAt >= notBefore) return cache;
      return enqueue((draft) => draft, notBefore);
    },
    /** What we already know, without contacting Zoho. Null before the first read. */
    peek: () => cache,
  };
}

function storageProblem(error) {
  return new AppError(503, 'storage_down', 'We couldn’t save that just now. Please wait a moment and press the button again.', {
    cause: error.message,
  });
}
