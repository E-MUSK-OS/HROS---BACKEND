import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function run() {
  const baseUrl = (process.env.MAIL_SERVICE_URL || '').trim().replace(/\/$/, '');
  const secret = (process.env.MAIL_SERVICE_SECRET || '').trim();
  const to = process.argv[2] || '';

  if (!baseUrl || !secret) {
    console.error('Set MAIL_SERVICE_URL and MAIL_SERVICE_SECRET in backend/.env first.');
    process.exit(1);
  }

  console.log(`Testing mail service at ${baseUrl}...`);

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/api/health`);
  console.log('1) GET /api/health ->', healthRes.status, await healthRes.json());

  // 2. Wrong secret (expect 401)
  const unauthRes = await fetch(`${baseUrl}/api/send-mail`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer wrong-secret',
    },
    body: JSON.stringify({ to: 'test@example.com', subject: 'Test', text: 'Test' }),
  });
  console.log('2) Wrong secret ->', unauthRes.status, await unauthRes.json());

  // 3. Invalid payload (expect 400)
  const badBody = JSON.stringify({ to: 'not-an-email', subject: '' });
  const tsBad = String(Date.now());
  const sigBad = crypto.createHmac('sha256', secret).update(`${tsBad}.${badBody}`).digest('hex');
  const badRes = await fetch(`${baseUrl}/api/send-mail`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${secret}`,
      'x-mail-timestamp': tsBad,
      'x-mail-signature': sigBad,
    },
    body: badBody,
  });
  console.log('3) Invalid payload ->', badRes.status, await badRes.json());

  // 4. Valid send (if recipient email argument provided)
  if (to) {
    const okBody = JSON.stringify({
      to,
      subject: '[HROS] Live Mail Service Verification',
      text: 'This is a live test email from HROS backend -> Vercel mail-service.',
      html: '<p>This is a live test email from <strong>HROS backend &rarr; Vercel mail-service</strong>.</p>',
    });
    const tsOk = String(Date.now());
    const sigOk = crypto.createHmac('sha256', secret).update(`${tsOk}.${okBody}`).digest('hex');
    const okRes = await fetch(`${baseUrl}/api/send-mail`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
        'x-mail-timestamp': tsOk,
        'x-mail-signature': sigOk,
      },
      body: okBody,
    });
    console.log('4) Valid send ->', okRes.status, await okRes.json());
  } else {
    console.log('4) Skipped live send (pass recipient email as arg: npm run test:mail -- you@example.com)');
  }
}

run().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
