import { assignmentEmail } from './email.js';
import { nameKey } from './roster.js';

const RETRY_MINUTES = [1, 5, 15, 60];
const PARALLEL_EMAILS = 2; // gentle on the mail provider's sending limits

/**
 * Emails everyone whose row says "Pending", then records the outcome in the sheet.
 *
 * The sheet is the to-do list, so nothing is forgotten if the server restarts,
 * and a failed email never affects the assignment. Attempts are counted in
 * memory. Run a single copy of the server, or an email could be sent twice.
 */
export function createDelivery(store, sendEmail) {
  const progress = new Map(); // "name|address" -> { attempts, nextAt, status }
  let running = null;
  let again = false;

  const keyOf = (r) => `${nameKey(r.name)}|${r.email}`;

  async function run() {
    do {
      again = false;
      const state = store.peek() ?? await store.read();
      const teams = new Map(state.employees.map((e) => [nameKey(e.name), e.team]));
      const due = state.registrations.filter((r) =>
        r.name && r.emailStatus.startsWith('Pending') && (progress.get(keyOf(r))?.nextAt ?? 0) <= Date.now());
      const lanes = Array.from({ length: PARALLEL_EMAILS }, async () => {
        while (due.length) {
          const registration = due.shift();
          await deliver(registration, teams.get(nameKey(registration.receiver)) ?? '');
        }
      });
      await Promise.all(lanes);
    } while (again);
  }

  async function deliver(registration, receiverTeam) {
    const key = keyOf(registration);
    const job = progress.get(key) ?? { attempts: 0, nextAt: 0, status: null };
    progress.set(key, job);
    job.nextAt = Infinity; // being handled

    // If an earlier attempt was sent but its outcome could not be saved, skip straight to saving it.
    if (!job.status) {
      job.attempts++;
      try {
        await sendEmail(registration.email, assignmentEmail({ ...registration, receiverTeam }));
        job.status = 'Sent';
      } catch (err) {
        const reason = String(err.message).replace(/\s+/g, ' ').slice(0, 160);
        console.error(`Email attempt ${job.attempts} failed: ${reason}`);
        job.status = job.attempts > RETRY_MINUTES.length ? `Failed: ${reason}` : `Pending: will retry (${reason})`;
      }
    }

    const saved = await store.update((draft) => {
      // Ignored if the address was corrected while the message was on its way.
      const row = draft.registrations.find((r) => keyOf(r) === key);
      if (row) row.emailStatus = job.status;
    }).then(() => true, () => false);

    if (!saved) job.nextAt = Date.now() + 30_000;
    else if (job.status.startsWith('Pending')) {
      job.nextAt = Date.now() + RETRY_MINUTES[job.attempts - 1] * 60_000;
      job.status = null;
    } else progress.delete(key); // so a later resend starts from scratch
  }

  return {
    /** Starts processing now. Safe to call at any time; never throws. */
    kick() {
      if (!sendEmail) return Promise.resolve();
      if (running) { again = true; return running; }
      running = run()
        .catch((err) => console.error('Emails could not be processed, will retry:', err.message))
        .finally(() => { running = null; });
      return running;
    },
    /** A resend request should go out now rather than wait for the next retry. */
    forget(name) {
      for (const [key, job] of progress) if (key.startsWith(`${nameKey(name)}|`) && job.nextAt !== Infinity) progress.delete(key);
    },
    start(everyMs = 30_000) {
      this.kick();
      const timer = setInterval(() => this.kick(), everyMs);
      return async () => { clearInterval(timer); await running; };
    },
  };
}
