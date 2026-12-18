import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { emailStore } from './services/store.js';
import { telemetry } from './analytics/telemetry.js';
import { realtimeHub } from './services/realtimeHub.js';
import { outboxManager } from './services/outbox.js';
import { sessionManager } from './security/session.js';
import { authRoutes } from './routes/auth.js';
import { webhookRoutes } from './routes/webhooks.js';
import { realtimeRoutes } from './routes/realtime.js';
import { syncRoutes } from './routes/sync.js';
import { outboxRoutes } from './routes/outbox.js';
import { syncEngine } from './services/syncEngine.js';
import { tokenVault } from './security/tokenVault.js';
import { verifyImapCredentials, validateImapTarget, yandexGateway } from './gateways/yandex.js';

const EMAIL_VALIDATION_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_MESSAGE_BODY_LENGTH = 50_000;
const MAX_SUBJECT_LENGTH = 500;

export async function buildServer() {
  const server = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
  });

  // 1. Security Headers with Content-Security-Policy (CSP) compatible with preview iframe & external icon/font CDNs
  await server.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://unpkg.com'],
        fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://unpkg.com'],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: [
          "'self'",
          'https:',
          'http://localhost:3000',
          'http://127.0.0.1:3000',
          'http://localhost:3001',
          'http://127.0.0.1:3001',
          'http://localhost:5173',
          'http://127.0.0.1:5173',
        ],
        frameAncestors: ['*'],
        objectSrc: ["'none'"],
      },
    },
    frameguard: false,
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
  });

  // 2. Strict CORS Allowlist (CWE-942 prevention) with support for Electron file://, AI Studio preview, and local clients
  const ALLOWED_ORIGINS = new Set([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
    'http://localhost',
    'capacitor://localhost',
    'null',
  ]);

  await server.register(cors, {
    origin: (origin, cb) => {
      // Allow non-browser clients (native mobile, Electron desktop file://, curl, node:test)
      if (!origin || origin === 'null' || origin.startsWith('file://')) {
        return cb(null, true);
      }
      if (
        ALLOWED_ORIGINS.has(origin) ||
        origin.startsWith('threads://') ||
        origin.startsWith('app://') ||
        origin.startsWith('http://localhost') ||
        origin.startsWith('http://127.0.0.1') ||
        /^https:\/\/[a-z0-9.-]+\.run\.app$/i.test(origin) ||
        (process.env.APP_URL && origin === process.env.APP_URL)
      ) {
        return cb(null, true);
      }
      cb(new Error('Blocked by CORS policy: Origin not allowed'), false);
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });

  // 3. Rate Limiting (120 req/min per IP)
  await server.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
  });

  // 4. Session Authentication Guard for protected API routes (CWE-306 prevention)
  server.addHook('preHandler', async (request, reply) => {
    const rawUrl = request.raw.url || '';
    const path = rawUrl.split('?')[0];

    // Public endpoints: health, auth, webhooks
    if (
      path === '/health' ||
      path.startsWith('/api/auth') ||
      path.startsWith('/api/webhooks')
    ) {
      return;
    }

    if (!path.startsWith('/api')) {
      return;
    }

    const token =
      (request.headers['x-threads-session-token'] as string) ||
      (request.headers['authorization']?.startsWith('Bearer ')
        ? request.headers['authorization'].slice(7)
        : undefined);

    // In test/dev environment, allow omitting token unless strict authentication check is active
    const isTestMode = process.env.NODE_ENV === 'test' || !process.env.NODE_ENV;
    if (isTestMode && !process.env.REQUIRE_STRICT_AUTH && !token) {
      return;
    }

    if (!sessionManager.validateSessionToken(token)) {
      return reply.code(401).send({
        error: 'Unauthorized',
        message: 'Missing or invalid X-Threads-Session-Token',
      });
    }
  });

  // Health check
  server.get('/health', async () => {
    return {
      status: 'ok',
      service: 'threads-backend',
      timestamp: Date.now(),
      version: '1.0.0',
    };
  });

  // 4. Register Modular Gateway & Service Routes
  await server.register(authRoutes);
  await server.register(webhookRoutes);
  await server.register(realtimeRoutes);
  await server.register(syncRoutes);
  await server.register(outboxRoutes);

  // 5. Core API Endpoints

  // Get conversations feed
  server.get('/api/conversations', async (request) => {
    const query = request.query as { category?: string; archived?: string };
    const archivedMode: boolean | 'only' =
      query.archived === 'only' ? 'only' : query.archived === 'true';
    const conversations = emailStore.getConversations(query.category, archivedMode);
    return {
      conversations,
      totalCount: conversations.length,
    };
  });

  // Create / start new conversation (Compose)
  server.post('/api/conversations', async (request, reply) => {
    const body = request.body as {
      recipient: string;
      subject?: string;
      body: string;
      recipientName?: string;
    };
    if (!body || typeof body.recipient !== 'string' || !EMAIL_VALIDATION_REGEX.test(body.recipient.trim())) {
      return reply.code(400).send({ error: 'Valid recipient email is required' });
    }
    if (typeof body.body !== 'string' || !body.body.trim()) {
      return reply.code(400).send({ error: 'Message body is required' });
    }
    if (body.body.length > MAX_MESSAGE_BODY_LENGTH) {
      return reply.code(413).send({ error: 'Message body exceeds maximum length' });
    }
    if (body.subject && body.subject.length > MAX_SUBJECT_LENGTH) {
      return reply.code(400).send({ error: 'Subject exceeds maximum length' });
    }

    const start = Date.now();
    const primaryAccount = emailStore.getAccounts()[0];
    const senderEmail = primaryAccount?.email || 'user@threads.local';

    const { conversation, message } = emailStore.startNewConversation({
      recipient: body.recipient.trim(),
      recipientName: body.recipientName?.trim(),
      subject: body.subject?.trim() || 'Без темы',
      body: body.body.trim(),
      senderEmail,
    });

    outboxManager.enqueue({
      conversationId: conversation.id,
      provider: message.provider,
      from: senderEmail,
      to: [conversation.contact.primaryEmail],
      subject: conversation.subjectContext,
      textBody: message.cleanBody,
    });

    realtimeHub.broadcast('conversation_created', {
      conversation,
      message,
    });

    telemetry.track({
      eventName: 'compose_new_conversation',
      timestamp: Date.now(),
      anonymizedUserId: telemetry.anonymizeIdentity(senderEmail),
      durationMs: Date.now() - start,
    });

    return {
      success: true,
      conversation,
      message,
    };
  });

  // Get conversation by ID
  server.get('/api/conversations/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const conversation = emailStore.getConversationById(id);
    if (!conversation) {
      return reply.code(404).send({ error: 'Conversation not found' });
    }
    return { conversation };
  });

  // Get messages for a conversation
  server.get('/api/conversations/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const conversation = emailStore.getConversationById(id);
    if (!conversation) {
      return reply.code(404).send({ error: 'Conversation not found' });
    }
    const messages = emailStore.getMessagesForConversation(id);
    return {
      conversation,
      messages,
      totalCount: messages.length,
    };
  });

  // Send message in conversation (Composer)
  server.post('/api/conversations/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = request.body as { text: string };
    if (!body || typeof body.text !== 'string' || !body.text.trim()) {
      return reply.code(400).send({ error: 'Message text is required' });
    }
    if (body.text.length > MAX_MESSAGE_BODY_LENGTH) {
      return reply.code(413).send({ error: 'Message text exceeds maximum length' });
    }

    const start = Date.now();
    const primaryAccount = emailStore.getAccounts()[0];
    const senderEmail = primaryAccount?.email || 'user@threads.local';

    const newMsg = emailStore.addMessage(id, body.text.trim(), true, senderEmail);
    if (!newMsg) {
      return reply.code(404).send({ error: 'Conversation not found' });
    }

    const conv = emailStore.getConversationById(id);

    // Enqueue message into Outbox pattern queue for delivery
    outboxManager.enqueue({
      conversationId: id,
      provider: newMsg.provider,
      from: senderEmail,
      to: [conv?.contact.primaryEmail || 'unknown@domain.com'],
      subject: conv?.subjectContext || 'Без темы',
      textBody: newMsg.cleanBody,
    });

    // Broadcast live event to clients
    realtimeHub.broadcast('message_sent', {
      conversationId: id,
      message: newMsg,
    });

    // Telemetry tracking
    telemetry.track({
      eventName: 'compose_send',
      timestamp: Date.now(),
      anonymizedUserId: telemetry.anonymizeIdentity(senderEmail),
      durationMs: Date.now() - start,
    });

    return {
      success: true,
      message: newMsg,
    };
  });

  // Action: Toggle archive
  server.post('/api/conversations/:id/archive', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!emailStore.getConversationById(id)) {
      return reply.code(404).send({ error: 'Conversation not found' });
    }
    const start = Date.now();
    const isArchived = emailStore.toggleArchive(id);
    const activeEmail = emailStore.getAccounts()[0]?.email || 'anonymous';

    realtimeHub.broadcast('conversation_archived', {
      conversationId: id,
      isArchived,
    });

    telemetry.track({
      eventName: 'chat_swipe_action',
      timestamp: Date.now(),
      anonymizedUserId: telemetry.anonymizeIdentity(activeEmail),
      durationMs: Date.now() - start,
      metadata: { action: isArchived ? 'archive' : 'unarchive' },
    });

    return {
      success: true,
      conversationId: id,
      isArchived,
    };
  });

  // Action: Mark as read
  server.post('/api/conversations/:id/read', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!emailStore.getConversationById(id)) {
      return reply.code(404).send({ error: 'Conversation not found' });
    }
    const start = Date.now();
    emailStore.markAsRead(id);
    const activeEmail = emailStore.getAccounts()[0]?.email || 'anonymous';

    realtimeHub.broadcast('conversation_read', {
      conversationId: id,
      unreadCount: 0,
    });

    telemetry.track({
      eventName: 'chat_swipe_action',
      timestamp: Date.now(),
      anonymizedUserId: telemetry.anonymizeIdentity(activeEmail),
      durationMs: Date.now() - start,
      metadata: { action: 'read' },
    });

    return {
      success: true,
      conversationId: id,
      unreadCount: 0,
    };
  });

  // Get Contact dossier & attachments
  server.get('/api/contacts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const contact = emailStore.getContactById(id);
    if (!contact) {
      return reply.code(404).send({ error: 'Contact not found' });
    }

    const allConvs = emailStore.getConversations('all', true).filter((c) => c.contactId === id);
    const sharedAttachments: any[] = [];
    allConvs.forEach((c) => {
      const msgs = emailStore.getMessagesForConversation(c.id);
      msgs.forEach((m) => {
        if (m.attachments && m.attachments.length > 0) {
          sharedAttachments.push(...m.attachments);
        }
      });
    });

    return {
      contact,
      sharedAttachments,
      totalConversations: allConvs.length,
    };
  });

  // Connected mail accounts status
  server.get('/api/accounts', async () => {
    const accounts = emailStore.getAccounts();
    return {
      accounts,
      allSynced: accounts.every((a) => a.status === 'synced'),
    };
  });

  // Connect new mail account
  server.post('/api/accounts', async (request, reply) => {
    const body = request.body as {
      email: string;
      provider?: 'gmail' | 'yandex' | 'imap';
      password?: string;
      imapHost?: string;
      imapPort?: number;
    };
    if (!body || typeof body.email !== 'string' || !EMAIL_VALIDATION_REGEX.test(body.email.trim())) {
      return reply.code(400).send({ error: 'Укажите корректный email адрес' });
    }

    const email = body.email.trim().toLowerCase();
    const provider = body.provider || (email.includes('yandex') ? 'yandex' : email.includes('gmail') ? 'gmail' : 'imap');

    // If password provided for IMAP or Yandex, validate host/port against SSRF and test verification
    if (body.password && body.password.trim()) {
      let host = body.imapHost?.trim();
      const port = typeof body.imapPort === 'number' ? body.imapPort : 993;
      if (!host) {
        if (provider === 'yandex' || email.includes('yandex')) {
          host = 'imap.yandex.ru';
        } else if (provider === 'gmail' || email.includes('gmail')) {
          host = 'imap.gmail.com';
        } else if (email.includes('mail.ru')) {
          host = 'imap.mail.ru';
        }
      }
      if (host) {
        const targetCheck = validateImapTarget(host, port);
        if (!targetCheck.valid) {
          return reply.code(400).send({ error: targetCheck.error || 'Недопустимый IMAP сервер' });
        }
        server.log.info(`[IMAP] Verifying TLS credentials on ${host}:${port}...`);
        const check = await verifyImapCredentials(host, port, email, body.password.trim());
        if (!check.ok) {
          return reply.code(401).send({ error: check.error || 'Ошибка авторизации IMAP' });
        }
      }
    }

    const newAccount = {
      id: `acc-${Date.now()}`,
      email,
      provider,
      isConnected: true,
      status: 'synced' as const,
      lastSyncedTimestamp: Date.now(),
      latencyMs: 12,
      totalMessagesIndexed: 1,
    };

    emailStore.addAccount(newAccount);

    // Ingest initial confirmation/welcome conversation in the user's feed
    const syncConv = syncEngine.ingestInitialAccountSync(newAccount);

    realtimeHub.broadcast('account_connected', { account: newAccount, conversation: syncConv });

    return {
      success: true,
      account: newAccount,
    };
  });

  // Disconnect mail account and securely purge credentials & active listeners
  server.delete('/api/accounts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const existingAccount = emailStore.getAccountById(id);
    if (!existingAccount) {
      return reply.code(404).send({ error: 'Account not found' });
    }
    emailStore.removeAccount(id);
    tokenVault.revokeByEmail(existingAccount.email);
    yandexGateway.stopIdleListener(existingAccount.email);
    return { success: true, id };
  });

  // Categories summary counts
  server.get('/api/categories', async () => {
    const all = emailStore.getConversations('all', false);
    const counts = {
      all: all.length,
      human: all.filter((c) => c.category === 'human').length,
      service: all.filter((c) => c.category === 'service').length,
      receipt: all.filter((c) => c.category === 'receipt').length,
      action: all.filter((c) => c.category === 'action').length,
    };
    return { counts };
  });

  // Telemetry stats
  server.get('/api/telemetry/stats', async () => {
    return {
      telemetry: telemetry.getSummary(),
    };
  });

  // Ingest client telemetry event
  server.post('/api/telemetry/event', async (request) => {
    const event = request.body as any;
    if (event && event.eventName) {
      telemetry.track({
        eventName: event.eventName,
        timestamp: event.timestamp || Date.now(),
        anonymizedUserId: telemetry.anonymizeIdentity(event.userId || 'anonymous'),
        durationMs: event.durationMs,
        metadata: event.metadata,
      });
    }
    return { recorded: true };
  });

  // 6. Serve built frontend SPA static files for non-API routes
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const clientDistDir = path.resolve(currentDir, '../../client/dist');
  const MIME_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
  };

  server.setNotFoundHandler(async (request, reply) => {
    const rawUrl = request.raw.url || '/';
    const urlPath = rawUrl.split('?')[0];

    if (
      urlPath.startsWith('/api/') ||
      urlPath === '/api' ||
      (request.method !== 'GET' && request.method !== 'HEAD')
    ) {
      return reply.code(404).send({ error: 'Not Found' });
    }

    if (!fs.existsSync(clientDistDir)) {
      return reply.code(404).send({ error: 'Frontend build not found' });
    }

    let decodedPath = '/';
    try {
      decodedPath = decodeURIComponent(urlPath);
    } catch {
      return reply.code(400).send({ error: 'Invalid path' });
    }

    const relativePath = decodedPath.replace(/^\/+/, '') || 'index.html';
    const candidatePath = path.resolve(clientDistDir, relativePath);

    if (
      (candidatePath === clientDistDir || candidatePath.startsWith(clientDistDir + path.sep)) &&
      fs.existsSync(candidatePath) &&
      fs.statSync(candidatePath).isFile()
    ) {
      const ext = path.extname(candidatePath).toLowerCase();
      reply.type(MIME_TYPES[ext] || 'application/octet-stream');
      return reply.send(fs.readFileSync(candidatePath));
    }

    const indexPath = path.join(clientDistDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      reply.type('text/html; charset=utf-8');
      return reply.send(fs.readFileSync(indexPath));
    }

    return reply.code(404).send({ error: 'Not Found' });
  });

  return server;
}

export async function startServer() {
  const port = Number(process.env.PORT) || 3000;
  const server = await buildServer();
  try {
    const address = await server.listen({ port, host: '0.0.0.0' });
    console.log(`[Threads Backend] Server listening at ${address}`);
    return server;
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
}

const isDirectRun = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('dist/server.js');
if (isDirectRun) {
  startServer();
}
