import { MailClient } from '../services/mail.service';
import { config } from '../config';

describe('MailClient (External Vercel Mail Service)', () => {
  const originalUrl = config.mailServiceUrl;
  const originalSecret = config.mailServiceSecret;
  const originalFetch = global.fetch;

  beforeEach(() => {
    config.mailServiceUrl = 'https://hros-mail.vercel.app';
    config.mailServiceSecret = 'test-mail-secret-123';
  });

  afterEach(() => {
    config.mailServiceUrl = originalUrl;
    config.mailServiceSecret = originalSecret;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('sends Bearer + HMAC headers and returns accepted=true on 200', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, messageId: '<msg-123@gmail.com>' }),
    });
    global.fetch = mockFetch as any;

    const result = await MailClient.send({
      to: 'user@example.com',
      subject: 'Test OTP',
      text: 'Your code is 123456',
    });

    expect(result.accepted).toBe(true);
    expect(result.messageId).toBe('<msg-123@gmail.com>');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://hros-mail.vercel.app/api/send-mail');
    expect(init.headers.Authorization).toBe('Bearer test-mail-secret-123');
    expect(init.headers['x-mail-timestamp']).toBeTruthy();
    expect(init.headers['x-mail-signature']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('does not retry on 401/400 client errors', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid secret' } }),
    });
    global.fetch = mockFetch as any;

    const result = await MailClient.send({
      to: 'user@example.com',
      subject: 'Test',
      text: 'Hello',
    });

    expect(result.accepted).toBe(false);
    expect(result.statusCode).toBe(401);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries up to 3 times on 502 server errors and resolves cleanly without throwing', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      json: async () => ({ success: false, error: { code: 'SMTP_DELIVERY_FAILED', message: 'SMTP error' } }),
    });
    global.fetch = mockFetch as any;

    const result = await MailClient.send({
      to: 'user@example.com',
      subject: 'Test',
      text: 'Hello',
    });

    expect(result.accepted).toBe(false);
    expect(result.statusCode).toBe(502);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});
