import { AppError } from './errors.js';

export const SHEET_COLUMNS = [
  'Employee Name', 'Phone Number', 'Email Address', 'Assigned Secret Santa Person',
  'Registration Date & Time', 'Assignment Status', 'Email Delivery Status',
];
const FIELDS = ['name', 'phone', 'email', 'receiver', 'registeredAt', 'assignmentStatus', 'emailStatus'];
const toRow = (registration) => FIELDS.map((field) => registration[field]);

/**
 * The Zoho Sheet as this app's data store.
 *
 * `update(change)` is the only way to modify anything. Each change is a plain
 * function that edits a draft of the sheet's contents. The draft is saved only
 * if the sheet still matches what the draft was based on; if anything else has
 * changed it, the function runs again on the new contents. So an assignment is
 * never based on out-of-date names, even if someone edits the sheet by hand.
 *
 * Zoho takes a second or so per call, so changes that arrive while one is
 * being saved wait and are then saved together. A whole office pressing the
 * button at once needs only a few calls.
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

  /** Returns the saved state, or null if the sheet had changed in the meantime. */
  async function save(before, draft) {
    const changedRows = draft.registrations.flatMap((registration, i) => {
      const values = toRow(registration);
      const old = before.registrations[i];
      return old && JSON.stringify(toRow(old)) === JSON.stringify(values) ? [] : [{ row: i + 2, values }];
    });
    const employeesChanged = JSON.stringify(draft.employees) !== JSON.stringify(before.employees);
    if (!changedRows.length && !employeesChanged) return before;

    const reply = await callSheet({
      action: 'commit',
      version: before.version,
      registrations: changedRows,
      ...(employeesChanged && { employees: draft.employees.map((e) => [e.name, e.team]) }),
    });
    if (reply.conflict) {
      fromSheet(reply.state);
      return null;
    }
    return remember({ ...draft, version: reply.version });
  }

  async function saveTogether(jobs) {
    let failures = 0;
    if (jobs.some((job) => job.notBefore > cachedAt)) cache = null;
    let fresh = !cache;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const before = cache ?? await load();
        const draft = structuredClone(before);
        const outcomes = jobs.map((job) => {
          try {
            return { value: job.change(draft) };
          } catch (error) {
            return { error };
          }
        });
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
     * `change(draft)` must be synchronous, and must throw before editing the
     * draft rather than after. It may run more than once.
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
