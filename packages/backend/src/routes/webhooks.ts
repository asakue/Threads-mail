import crypto from 'node:crypto';
import { FastifyPluginAsync } from 'fastify';
import { gmailGateway, GmailWebhookEvent } from '../gateways/gmail.js';
import { telemetry } from '../analytics/telemetry.js';

function constantTimeSecretEquals(provided: string, expected: string): boolean {
  const hashA = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export const webhookRoutes: FastifyPluginAsync = async (server) => {
  // Google Cloud Pub/Sub webhook endpoint
  server.post('/api/webhooks/gmail', async (request, reply) => {
    const configuredSecret = process.env.THREADS_WEBHOOK_SECRET || process.env.GMAIL_WEBHOOK_SECRET;
    const providedSecret = typeof request.headers['x-webhook-secret'] === 'string'
      ? request.headers['x-webhook-secret']
      : undefined;

    if (configuredSecret) {
      if (!providedSecret || !constantTimeSecretEquals(providedSecret, configuredSecret)) {
        server.log.warn('[Webhook] Unauthorized webhook access attempt');
        return reply.code(401).send({ error: 'Unauthorized: invalid or missing webhook secret' });
      }
    }

    const event = request.body as GmailWebhookEvent;
    if (!event || !event.message) {
      return reply.code(400).send({ error: 'Invalid Pub/Sub event' });
    }

    try {
      const decoded = gmailGateway.parsePubSubPush(event);
      const anonymizedId = telemetry.anonymizeIdentity(decoded.emailAddress);
      server.log.info(`[Webhook] Gmail PubSub notification received for account=${anonymizedId}, historyId=${decoded.historyId}`);

      // Acknowledge receipt to Google Pub/Sub with 200
      return reply.code(200).send({
        status: 'acknowledged',
        historyId: decoded.historyId,
      });
    } catch (err: any) {
      server.log.error('[Webhook] Failed to parse PubSub event');
      // 400 will cause Google PubSub to retry with exponential backoff
      return reply.code(400).send({ error: 'Invalid Pub/Sub payload' });
    }
  });
};
