import nodemailer from 'nodemailer';

const escapeHtml = (text) =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const GIFT_BUDGET = '₹50–₹100, or your choice';

export function assignmentEmail({ name, receiver, receiverTeam }) {
  const subject = '🎅 Your Secret Santa Assignment Is Here!';
  const text = `Hello ${name},

The Secret Santa excitement begins!

You have been assigned to gift:

🎁 ${receiver}${receiverTeam ? ` (${receiverTeam})` : ''}

Keep this a secret! Don't reveal your assigned person's name to anyone.

Get ready to surprise your Secret Santa partner with a thoughtful gift! (Budget: ${GIFT_BUDGET}.)

Happy Secret Santa! 🎄
`;
  const html = `<!doctype html>
<html lang="en"><body style="margin:0;padding:0;background:#0d3b2c;">
<div style="display:none;max-height:0;overflow:hidden;">Open to see who you are gifting this year.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0d3b2c"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:'Trebuchet MS',Verdana,sans-serif;color:#17352b;">
<tr><td align="center" bgcolor="#c22431" style="padding:26px 24px;border-bottom:6px solid #e6b54a;color:#ffffff;font-size:26px;font-weight:bold;">Secret Santa<div style="font-size:15px;font-weight:normal;padding-top:4px;">Blu Parrot Ventures</div></td></tr>
<tr><td style="padding:30px 32px 8px;font-size:17px;line-height:1.6;">Hello ${escapeHtml(name)},<br><br>The Secret Santa excitement begins!<br><br>You have been assigned to gift:</td></tr>
<tr><td style="padding:12px 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#eef5f0" style="border:2px dashed #e6b54a;border-radius:12px;padding:24px 16px;">
<div style="font-size:30px;line-height:1.3;font-weight:bold;color:#c22431;">🎁 ${escapeHtml(receiver)}</div>
${receiverTeam ? `<div style="font-size:15px;color:#4a6358;padding-top:6px;">${escapeHtml(receiverTeam)}</div>` : ''}
</td></tr></table></td></tr>
<tr><td style="padding:12px 32px 32px;font-size:17px;line-height:1.6;"><strong>Keep this a secret!</strong> Don’t reveal your assigned person’s name to anyone.<br><br>Get ready to surprise your Secret Santa partner with a thoughtful gift!<br>Budget: ${GIFT_BUDGET}.<br><br>Happy Secret Santa! 🎄</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}

/** The one-time code that proves the address belongs to the person drawing. */
export function codeEmail(code, minutes) {
  const subject = `🎅 Your Secret Santa code: ${code}`;
  const text = `Your Secret Santa code is ${code}

Type it on the page to see who you're gifting. It works for ${minutes} minutes.

If you didn't ask for this, you can ignore this email.
`;
  const html = `<!doctype html>
<html lang="en"><body style="margin:0;padding:0;background:#0d3b2c;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#0d3b2c"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:'Trebuchet MS',Verdana,sans-serif;color:#17352b;">
<tr><td align="center" bgcolor="#c22431" style="padding:22px 24px;border-bottom:6px solid #e6b54a;color:#ffffff;font-size:24px;font-weight:bold;">Secret Santa<div style="font-size:15px;font-weight:normal;padding-top:4px;">Blu Parrot Ventures</div></td></tr>
<tr><td align="center" style="padding:28px 28px 6px;font-size:17px;line-height:1.6;">Your code is</td></tr>
<tr><td align="center" style="padding:4px 28px 10px;"><div style="display:inline-block;font-size:36px;font-weight:bold;letter-spacing:8px;color:#c22431;border:2px dashed #e6b54a;border-radius:12px;padding:12px 22px;">${code}</div></td></tr>
<tr><td align="center" style="padding:6px 28px 28px;font-size:15px;line-height:1.6;color:#4a6358;">Type it on the page to see who you’re gifting. It works for ${minutes} minutes.<br>If you didn’t ask for this, you can ignore this email.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}

/**
 * Tries an email again straight away when the failure looks temporary: a dropped
 * or slow connection, or a "try later" (4xx) reply. A permanent refusal (5xx,
 * such as a wrong password or an address that does not exist) is not retried.
 * Stops starting new attempts after `budgetMs`, so a reply never waits too long.
 */
export function withRetries(send, { tries = 3, gaps = [2_000, 5_000], budgetMs = 30_000, wait = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  return async (to, message) => {
    const started = now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await send(to, message);
      } catch (err) {
        const gap = gaps[Math.min(attempt - 1, gaps.length - 1)] ?? 0;
        if (attempt >= tries || !isTemporary(err) || now() - started + gap > budgetMs) throw err;
        console.error(`Email attempt ${attempt} failed, trying again: ${String(err.message).slice(0, 160)}`);
        await wait(gap);
      }
    }
  };
}

function isTemporary(err) {
  if (err.temporary !== undefined) return err.temporary;
  const code = Number(err.responseCode);
  return !code || code < 500;
}

/**
 * Returns `send(to, message)` for the configured provider, or null if email is
 * not set up yet. "Sent" means the provider accepted the message. Temporary
 * failures are retried a couple of times before giving up.
 */
export function createMailer({ email }) {
  if (email.provider === 'smtp') {
    const { host, port, user, pass } = email.smtp;
    const transport = nodemailer.createTransport({
      host, port, secure: port === 465, requireTLS: port !== 465, auth: { user, pass },
      pool: true, maxConnections: 3, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
    });
    const from = email.from || `Secret Santa <${user}>`;
    return withRetries((to, message) => transport.sendMail({ from, to, ...message }));
  }
  if (email.provider === 'resend') {
    return withRetries(async (to, message) => {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${email.resendKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: email.from, to: [to], ...message }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        const err = new Error(`Resend: ${detail.message ?? `HTTP ${response.status}`}`);
        err.temporary = response.status === 429 || response.status >= 500;
        throw err;
      }
    });
  }
  return null;
}
