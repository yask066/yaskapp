export type RenderedEmail = {
  subject: string;
  text: string;
  html: string;
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return char;
    }
  });
}

export function renderPasswordResetEmail(input: {
  displayName: string;
  resetUrl: string;
  expiresInMinutes: number;
}): RenderedEmail {
  const safeName = escapeHtml(input.displayName);
  const safeUrl = escapeHtml(input.resetUrl);
  const minutes = input.expiresInMinutes;
  const subject = 'Reset your Yaskapp password';

  const text = [
    `Hi ${input.displayName},`,
    '',
    'We received a request to reset your Yaskapp password.',
    `Open the link below within ${minutes} minutes to set a new password:`,
    '',
    input.resetUrl,
    '',
    'If you did not request a password reset, you can safely ignore this email. Your password will remain unchanged.'
  ].join('\n');

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background-color:#eff3f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#10142d;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:32px;border:1px solid #dfe5ee;">
      <tr>
        <td>
          <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#10142d;">Reset your password</h1>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">Hi ${safeName},</p>
          <p style="margin:0 0 24px;font-size:15px;line-height:1.6;">
            We received a request to reset your Yaskapp password. This link is valid for <strong>${minutes} minutes</strong> and can only be used once.
          </p>
          <p style="margin:0 0 24px;">
            <a href="${safeUrl}" style="display:inline-block;padding:12px 24px;background-color:#566a9d;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;font-size:15px;">Reset password</a>
          </p>
          <p style="margin:0 0 8px;font-size:13px;line-height:1.5;color:#526074;">
            If the button does not work, copy and paste this link into your browser:
          </p>
          <p style="margin:0 0 24px;font-size:13px;line-height:1.5;word-break:break-all;color:#566a9d;">${safeUrl}</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#526074;">
            If you did not request a password reset, you can safely ignore this email. Your password will not be changed.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject, text, html };
}

export function renderPasswordChangedEmail(input: { displayName: string }): RenderedEmail {
  const safeName = escapeHtml(input.displayName);
  const subject = 'Your Yaskapp password was changed';

  const text = [
    `Hi ${input.displayName},`,
    '',
    'Your Yaskapp password was just changed, and all active sessions on other devices have been signed out.',
    '',
    'If you did not make this change, request a new password reset immediately and secure your email account.'
  ].join('\n');

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background-color:#eff3f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#10142d;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:32px;border:1px solid #dfe5ee;">
      <tr>
        <td>
          <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#10142d;">Password changed</h1>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">Hi ${safeName},</p>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">
            Your Yaskapp password was just changed, and all active sessions on other devices have been signed out.
          </p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#526074;">
            If you did not make this change, reset your password immediately and review access to your email account.
          </p>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject, text, html };
}
