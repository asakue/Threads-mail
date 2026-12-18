import { FastifyPluginAsync } from 'fastify';
import { gmailGateway } from '../gateways/gmail.js';
import { yandexGateway } from '../gateways/yandex.js';
import { tokenVault } from '../security/tokenVault.js';
import { sessionManager } from '../security/session.js';
import { emailStore } from '../services/store.js';

export const authRoutes: FastifyPluginAsync = async (server) => {
  const authRateLimit = {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '1 minute',
      },
    },
  };

  // Issue or retrieve active session token for the client UI
  server.get('/api/auth/session', {
    config: {
      rateLimit: {
        max: 30,
        timeWindow: '1 minute',
      },
    },
  }, async () => {
    const token = sessionManager.issueSessionToken();
    return {
      token,
      expiresIn: 86400,
    };
  });

  // Generate Google OAuth2 consent URL
  server.get('/api/auth/google/url', authRateLimit, async () => {
    const { url, state } = gmailGateway.generateAuthUrl();
    return { url, state };
  });

  // Google OAuth2 code exchange callback with mandatory CSRF state verification
  server.post('/api/auth/google/callback', authRateLimit, async (request, reply) => {
    const body = request.body as { code?: string; state?: string; userId?: string; email?: string };
    if (!body || !body.code || typeof body.code !== 'string') {
      return reply.code(400).send({ error: 'Authorization code is required' });
    }

    // Mandatory CSRF verification: OAuth state parameter must be present and valid
    if (!body.state || typeof body.state !== 'string' || !gmailGateway.verifyState(body.state)) {
      server.log.warn('[OAuth CSRF] Missing, invalid, or expired OAuth state parameter');
      return reply.code(400).send({ error: 'Invalid or expired OAuth state parameter' });
    }

    try {
      const tokens = await gmailGateway.exchangeCode(body.code);
      const userId = (typeof body.userId === 'string' && body.userId.trim()) ? body.userId.trim() : 'default-user';
      const rawEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const accountEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)
        ? rawEmail
        : 'gmail-user@threads.local';

      // Store refresh token securely in AES-256-GCM TokenVault
      tokenVault.storeToken(userId, 'gmail', accountEmail, tokens.refreshToken);

      emailStore.addAccount({
        id: `acc-gmail-${Date.now()}`,
        email: accountEmail,
        provider: 'gmail',
        isConnected: true,
        status: 'synced',
        lastSyncedTimestamp: Date.now(),
        latencyMs: 14,
        totalMessagesIndexed: 0,
      });

      return {
        success: true,
        provider: 'gmail',
        accountEmail,
        expiresIn: tokens.expiresInSeconds,
      };
    } catch (err: any) {
      server.log.error(err, '[OAuth] Token exchange failed');
      return reply.code(500).send({ error: 'Token exchange failed' });
    }
  });

  // Connect Yandex account via App Password or OAuth
  server.post('/api/auth/yandex/connect', authRateLimit, async (request, reply) => {
    const body = request.body as { email?: string; appPassword?: string; userId?: string };
    if (!body || typeof body.email !== 'string' || typeof body.appPassword !== 'string' || !body.email.trim() || !body.appPassword.trim()) {
      return reply.code(400).send({ error: 'Email and App Password are required' });
    }

    const cleanEmail = body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return reply.code(400).send({ error: 'Valid email address is required' });
    }

    const userId = (typeof body.userId === 'string' && body.userId.trim()) ? body.userId.trim() : 'default-user';

    // Store in TokenVault with AEAD
    tokenVault.storeToken(userId, 'yandex', cleanEmail, body.appPassword);

    emailStore.addAccount({
      id: `acc-yandex-${Date.now()}`,
      email: cleanEmail,
      provider: 'yandex',
      isConnected: true,
      status: 'synced',
      lastSyncedTimestamp: Date.now(),
      latencyMs: 9,
      totalMessagesIndexed: 0,
    });

    // Activate IMAP IDLE listener
    yandexGateway.startIdleListener({
      email: cleanEmail,
      appPassword: body.appPassword,
    });

    return {
      success: true,
      provider: 'yandex',
      accountEmail: cleanEmail,
      idleActive: true,
    };
  });
};
