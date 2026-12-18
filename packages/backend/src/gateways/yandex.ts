import net from 'node:net';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { declutterEmailContent, Message } from '@vibery/shared';
import { sanitizeHeader } from '../security/sanitizer.js';

export interface YandexAccountConfig {
  email: string;
  appPassword?: string;
  oauthToken?: string;
}

const MAX_IMAP_BUFFER_BYTES = 16 * 1024;
const ALLOWED_IMAP_PORTS = new Set([993]);

function isPrivateOrBlockedHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (!normalized || normalized.length > 253) return true;
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
    return true; // Disallow raw IP addresses for IMAP verification to prevent internal SSRF
  }
  if (ipVersion === 6 || normalized.includes(':')) {
    return true;
  }

  // Require valid public domain hostname format
  return !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(normalized);
}

function escapeImapQuotedString(value: string): string {
  const clean = value.replace(/[\r\n\0]/g, '');
  return clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function validateImapTarget(host: string, port: number): { valid: boolean; error?: string } {
  if (!ALLOWED_IMAP_PORTS.has(port)) {
    return { valid: false, error: 'Разрешено подключение только по защищенному IMAP TLS порту 993' };
  }
  if (isPrivateOrBlockedHost(host)) {
    return { valid: false, error: 'Недопустимый IMAP хост' };
  }
  return { valid: true };
}

export async function verifyImapCredentials(
  host: string,
  port: number,
  user: string,
  pass: string,
  timeoutMs = 6000
): Promise<{ ok: boolean; error?: string }> {
  const targetCheck = validateImapTarget(host, port);
  if (!targetCheck.valid) {
    return { ok: false, error: targetCheck.error };
  }

  const safeUser = escapeImapQuotedString(user);
  const safePass = escapeImapQuotedString(pass);

  return new Promise((resolve) => {
    let settled = false;
    let loginSent = false;
    let buffer = '';

    const finish = (result: { ok: boolean; error?: string }, sendLogout = false) => {
      if (settled) return;
      settled = true;
      try {
        if (sendLogout && !socket.destroyed) {
          socket.write('a002 LOGOUT\r\n');
          socket.end();
        } else if (!socket.destroyed) {
          socket.destroy();
        }
      } catch {}
      resolve(result);
    };

    const socket = tls.connect(
      {
        host: host.trim(),
        port,
        servername: host.trim(),
        timeout: timeoutMs,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
      },
      () => {
        // Socket connected to IMAP TLS with certificate verification enabled
      }
    );

    socket.on('data', (chunk) => {
      if (settled) return;
      buffer += chunk.toString('utf-8');
      if (Buffer.byteLength(buffer, 'utf-8') > MAX_IMAP_BUFFER_BYTES) {
        finish({ ok: false, error: 'Ответ IMAP сервера превысил допустимый размер' });
        return;
      }

      if (!loginSent && buffer.includes('* OK')) {
        loginSent = true;
        socket.write(`a001 LOGIN "${safeUser}" "${safePass}"\r\n`);
      } else if (loginSent && buffer.includes('a001 OK')) {
        finish({ ok: true }, true);
      } else if (loginSent && (buffer.includes('a001 NO') || buffer.includes('a001 BAD'))) {
        finish({ ok: false, error: 'IMAP сервер отклонил логин/пароль. Проверьте пароль приложения.' }, true);
      }
    });

    socket.on('timeout', () => {
      finish({ ok: false, error: `Таймаут соединения с ${host}:${port}` });
    });

    socket.on('error', () => {
      finish({ ok: false, error: 'Не удалось установить защищенное TLS-соединение с IMAP сервером' });
    });

    socket.on('close', () => {
      finish({ ok: false, error: 'IMAP сервер закрыл соединение до завершения проверки' });
    });
  });
}

export interface RawImapEmail {
  uid: number;
  messageId: string;
  from: { name: string; email: string };
  to: string[];
  subject: string;
  textBody: string;
  date: Date;
  flags: string[];
}

/**
 * YandexGateway manages IMAP IDLE real-time event listeners and SMTP mail dispatch
 * for Yandex.Mail accounts.
 */
export class YandexGateway extends EventEmitter {
  private activeIdleConnections: Map<string, { isAlive: boolean; lastKeepAlive: number }> = new Map();

  constructor() {
    super();
  }

  /**
   * Registers an IMAP IDLE connection for an account.
   * In production, connects via TLS socket to imap.yandex.ru:993 and issues the IDLE command.
   */
  public startIdleListener(config: YandexAccountConfig): void {
    const key = config.email.toLowerCase().trim();
    if (this.activeIdleConnections.has(key)) {
      return;
    }

    this.activeIdleConnections.set(key, {
      isAlive: true,
      lastKeepAlive: Date.now(),
    });
  }

  /**
   * Stops an active IMAP IDLE connection
   */
  public stopIdleListener(email: string): void {
    const key = email.toLowerCase().trim();
    this.activeIdleConnections.delete(key);
  }

  /**
   * Ingests an incoming raw email received from IMAP
   */
  public processIncomingImapEmail(email: RawImapEmail, conversationId: string): Message {
    const cleanResult = declutterEmailContent(email.textBody);

    const message: Message = {
      id: `msg-ya-${email.uid}`,
      conversationId,
      providerMessageId: email.messageId || `<${email.uid}@yandex.ru>`,
      provider: 'yandex',
      sender: email.from,
      recipients: email.to,
      subject: email.subject,
      timestamp: email.date.getTime(),
      isOutgoing: false,
      status: email.flags.includes('\\Seen') ? 'read' : 'delivered',
      cleanBody: cleanResult.cleanBody,
      greeting: cleanResult.isolatedGreeting,
      signature: cleanResult.signature,
      collapsedQuote: cleanResult.collapsedQuote,
      attachments: [],
    };

    // Emit real-time event for sync workers
    this.emit('new_message', { account: email.to[0], message });
    return message;
  }

  /**
   * Formats and prepares an RFC-822 message string ready for Yandex SMTP (smtp.yandex.ru:465)
   */
  public formatSmtpMessage(params: {
    from: string;
    to: string;
    subject: string;
    body: string;
    inReplyTo?: string;
    references?: string;
  }): { messageId: string; rawContent: string } {
    const cleanFrom = sanitizeHeader(params.from);
    const cleanTo = sanitizeHeader(params.to);
    const cleanSubject = sanitizeHeader(params.subject);
    const cleanInReplyTo = params.inReplyTo ? sanitizeHeader(params.inReplyTo) : undefined;
    const cleanReferences = params.references ? sanitizeHeader(params.references) : undefined;

    const messageId = `<${Date.now()}.${crypto.randomBytes(6).toString('hex')}@threads.local>`;
    const lines = [
      `From: ${cleanFrom}`,
      `To: ${cleanTo}`,
      `Subject: =?UTF-8?B?${Buffer.from(cleanSubject).toString('base64')}?=`,
      `Message-ID: ${messageId}`,
      `Date: ${new Date().toUTCString()}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=UTF-8; format=flowed`,
      `Content-Transfer-Encoding: 8bit`,
    ];

    if (cleanInReplyTo) {
      lines.push(`In-Reply-To: ${cleanInReplyTo}`);
    }
    if (cleanReferences) {
      lines.push(`References: ${cleanReferences}`);
    }

    lines.push('', params.body);

    return {
      messageId,
      rawContent: lines.join('\r\n'),
    };
  }

  /**
   * Returns list of currently active IDLE listeners
   */
  public getActiveListenerAccounts(): string[] {
    return Array.from(this.activeIdleConnections.keys());
  }
}

export const yandexGateway = new YandexGateway();
