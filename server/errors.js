/** An expected problem whose message is safe and useful to show to the person. */
export class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}
