import nodemailer from 'nodemailer';

/** Email the server sends (invitations). Tests pass their own. */
export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/**
 * SMTP through nodemailer. `url` is like smtps://user:pass@smtp.example.com:465
 * or smtp://user:pass@smtp.example.com:587 (STARTTLS); `from` is the sender.
 */
export function smtpMailer(url: string, from: string): Mailer {
  const transport = nodemailer.createTransport(url);
  return {
    async send(mail) {
      await transport.sendMail({ from, ...mail });
    },
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(title: string, paragraphs: string[], link?: { url: string; label: string }): string {
  return `<!doctype html><html><body style="font:15px/1.5 system-ui,sans-serif;color:#1d1d22;max-width:560px;margin:24px auto;padding:0 16px">
<h2 style="margin:0 0 12px">${esc(title)}</h2>
${paragraphs.map((p) => `<p>${p}</p>`).join('\n')}
${link ? `<p><a href="${esc(link.url)}" style="display:inline-block;padding:10px 16px;background:#5b5bd6;color:#fff;border-radius:6px;text-decoration:none">${esc(link.label)}</a></p><p style="color:#666;font-size:13px">Or copy this link: ${esc(link.url)}</p>` : ''}
<p style="color:#666;font-size:13px">Sent by the apitest server. Secrets and local values never leave each person's computer.</p>
</body></html>`;
}

const roleText = (role: string) => (role === 'owner' ? 'an owner' : role === 'editor' ? 'an editor' : 'a viewer');

/** An invitation for someone who has no account yet (or whose email isn't confirmed). */
export function invitationMail(o: { to: string; inviter: string; workspace: string; role: string; url: string; expires: Date }): Mail {
  const subject = `${o.inviter} shared “${o.workspace}” with you on apitest`;
  const lines = [
    `${esc(o.inviter)} invited you to the workspace <b>${esc(o.workspace)}</b> as ${roleText(o.role)}, to work on API collections together.`,
    `Open the apitest desktop app, sign in as <b>${esc(o.to)}</b> and paste this link in <b>Shared → Paste an invitation link</b> (or when you create your account). If you sign in with Google or Microsoft as ${esc(o.to)}, the workspace simply appears.`,
    `The invitation works once and expires on ${esc(o.expires.toUTCString())}.`,
  ];
  return {
    to: o.to,
    subject,
    html: page(subject, lines, { url: o.url, label: 'View the invitation' }),
    text: `${o.inviter} invited you to the workspace "${o.workspace}" as ${roleText(o.role)}.\n\nOpen the apitest app, sign in as ${o.to} and paste this link in Shared → Paste an invitation link (or when you create your account):\n${o.url}\n\nIf you sign in with Google or Microsoft as ${o.to}, the workspace simply appears.\nThe invitation expires on ${o.expires.toUTCString()}.\n`,
  };
}

/** Someone with an account was added straight away: just let them know. */
export function addedMail(o: { to: string; inviter: string; workspace: string; role: string }): Mail {
  const subject = `${o.inviter} shared “${o.workspace}” with you on apitest`;
  const lines = [`${esc(o.inviter)} added you to the workspace <b>${esc(o.workspace)}</b> as ${roleText(o.role)}.`, 'It is in the apitest app now, under <b>Shared</b>.'];
  return {
    to: o.to,
    subject,
    html: page(subject, lines),
    text: `${o.inviter} added you to the workspace "${o.workspace}" as ${roleText(o.role)}.\nIt is in the apitest app now, under Shared.\n`,
  };
}
