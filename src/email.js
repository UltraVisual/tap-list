// Email sending with a graceful fallback: if SES_FROM_ADDRESS isn't set
// (i.e. SES isn't configured yet), the email body is logged to CloudWatch so
// you can manually copy-paste the link to the recipient. This lets the signup
// and reset flows work before the custom domain / SES verification is in
// place.

const { SESv2Client, SendEmailCommand } = require('@aws-sdk/client-sesv2');

const FROM = process.env.SES_FROM_ADDRESS || '';
const sesClient = FROM ? new SESv2Client({ region: process.env.AWS_REGION || 'us-east-1' }) : null;

async function sendEmail({ to, subject, text, html }) {
  if (!FROM) {
    // No SES configured — log instead so the admin can share the link manually.
    console.log('==================================================');
    console.log('[EMAIL NOT SENT — SES_FROM_ADDRESS is not configured]');
    console.log(`  To:      ${to}`);
    console.log(`  Subject: ${subject}`);
    console.log('  Body:');
    console.log(text.split('\n').map(l => '    ' + l).join('\n'));
    console.log('==================================================');
    return { delivered: false, reason: 'ses-not-configured' };
  }

  try {
    await sesClient.send(new SendEmailCommand({
      FromEmailAddress: FROM,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: text, Charset: 'UTF-8' },
            ...(html ? { Html: { Data: html, Charset: 'UTF-8' } } : {}),
          },
        },
      },
    }));
    return { delivered: true };
  } catch (err) {
    console.error('[EMAIL send failed]', err && err.message);
    return { delivered: false, reason: String(err && err.message || err) };
  }
}

function baseUrl(req) {
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/+$/, '');
  const proto = (req && (req.get('x-forwarded-proto') || req.protocol)) || 'https';
  const host = req && req.get('host');
  if (host) return `${proto}://${host}`;
  return '';
}

// Templates ---------------------------------------------------------------

function inviteEmail({ to, displayName, signupToken, req }) {
  const url = `${baseUrl(req)}/signup/${signupToken}`;
  const subject = `You're invited to Drunken Taps`;
  const text = [
    `Hi,`,
    ``,
    `You've been invited to set up a Drunken Taps display for "${displayName}".`,
    ``,
    `Follow this link to pick a password and get started:`,
    `  ${url}`,
    ``,
    `The link is valid for 7 days. If you weren't expecting this, you can ignore the email.`,
    ``,
    `— Drunken Taps`,
  ].join('\n');
  return { to, subject, text, url };
}

function resetEmail({ to, displayName, resetToken, req }) {
  const url = `${baseUrl(req)}/reset/${resetToken}`;
  const subject = `Reset your Drunken Taps password`;
  const text = [
    `Hi,`,
    ``,
    `A password reset was requested for "${displayName}" on Drunken Taps.`,
    ``,
    `Follow this link to set a new password:`,
    `  ${url}`,
    ``,
    `The link is valid for 24 hours. If you didn't request this, you can ignore the email.`,
    ``,
    `— Drunken Taps`,
  ].join('\n');
  return { to, subject, text, url };
}

module.exports = {
  sendEmail,
  baseUrl,
  inviteEmail,
  resetEmail,
};
