import crypto from 'crypto';
import { config } from '../config';

export interface MailClientPayload {
  to: string | string[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
}

export interface MailClientResult {
  accepted: boolean;
  messageId?: string;
  error?: string;
  errorCode?: string;
  statusCode?: number;
}

const REQUEST_TIMEOUT_MS = 9000;
const MAX_ATTEMPTS = 3;

function getDomainSummary(to: string | string[]): string {
  const list = Array.isArray(to) ? to : [to];
  return Array.from(
    new Set(
      list.map((addr) => {
        const atIdx = addr.lastIndexOf('@');
        return atIdx >= 0 ? addr.slice(atIdx + 1).toLowerCase() : 'unknown';
      })
    )
  ).join(',');
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MailClient {
  static isConfigured(): boolean {
    return Boolean(config.mailServiceUrl && config.mailServiceSecret);
  }

  static async send(payload: MailClientPayload): Promise<MailClientResult> {
    const domain = getDomainSummary(payload.to);

    if (!config.mailServiceUrl || !config.mailServiceSecret) {
      if (config.env !== 'production') {
        const pseudoId = `msg-local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        console.info(
          `[MailClient] mode=simulation domain=${domain} status=200 durationMs=0 messageId=${pseudoId}`
        );
        return { accepted: true, messageId: pseudoId, statusCode: 200 };
      }

      console.error(`[MailClient] domain=${domain} status=500 errorCode=MAIL_SERVICE_NOT_CONFIGURED`);
      return {
        accepted: false,
        error: 'Mail service URL or secret is not configured.',
        errorCode: 'MAIL_SERVICE_NOT_CONFIGURED',
        statusCode: 500,
      };
    }

    const endpoint = `${config.mailServiceUrl.replace(/\/+$/, '')}/api/send-mail`;
    const bodyString = JSON.stringify({
      to: payload.to,
      subject: payload.subject,
      ...(payload.html ? { html: payload.html } : {}),
      ...(payload.text ? { text: payload.text } : {}),
      ...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
    });

    let lastResult: MailClientResult = {
      accepted: false,
      error: 'Mail service request failed.',
      errorCode: 'MAIL_SERVICE_UNREACHABLE',
    };

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const startedAt = Date.now();
      const timestamp = String(Date.now());
      const signature = crypto
        .createHmac('sha256', config.mailServiceSecret)
        .update(`${timestamp}.${bodyString}`)
        .digest('hex');

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.mailServiceSecret}`,
            'x-mail-timestamp': timestamp,
            'x-mail-signature': signature,
          },
          body: bodyString,
          signal: controller.signal,
        });

        clearTimeout(timeoutHandle);
        const durationMs = Date.now() - startedAt;
        const json: any = await response.json().catch(() => ({}));

        if (response.ok && json?.success) {
          console.info(
            `[MailClient] domain=${domain} status=${response.status} durationMs=${durationMs} attempt=${attempt} messageId=${json.messageId || 'ok'}`
          );
          return {
            accepted: true,
            messageId: json.messageId,
            statusCode: response.status,
          };
        }

        const errorCode = json?.error?.code || `HTTP_${response.status}`;
        const errorMsg = json?.error?.message || response.statusText || 'Mail delivery failed.';

        console.warn(
          `[MailClient] domain=${domain} status=${response.status} durationMs=${durationMs} attempt=${attempt} errorCode=${errorCode}`
        );

        lastResult = {
          accepted: false,
          error: errorMsg,
          errorCode,
          statusCode: response.status,
        };

        // Never retry 4xx validation or auth errors (except 429)
        if (!isRetryableStatus(response.status)) {
          return lastResult;
        }
      } catch (err: any) {
        clearTimeout(timeoutHandle);
        const durationMs = Date.now() - startedAt;
        const isTimeout = err?.name === 'AbortError';
        const errorCode = isTimeout ? 'TIMEOUT' : err?.code || 'NETWORK_ERROR';

        console.warn(
          `[MailClient] domain=${domain} status=0 durationMs=${durationMs} attempt=${attempt} errorCode=${errorCode}`
        );

        lastResult = {
          accepted: false,
          error: isTimeout ? 'Mail service request timed out.' : err?.message || 'Network error calling mail service.',
          errorCode,
        };
      }

      if (attempt < MAX_ATTEMPTS) {
        await sleep(400 * Math.pow(2, attempt - 1));
      }
    }

    return lastResult;
  }
}
