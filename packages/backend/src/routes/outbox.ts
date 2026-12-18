import { FastifyPluginAsync } from 'fastify';
import { outboxManager } from '../services/outbox.js';

const ALLOWED_STATUSES = new Set(['queued', 'sending', 'sent', 'failed']);

export const outboxRoutes: FastifyPluginAsync = async (server) => {
  // Get all tasks in outbox queue (redacted metadata only)
  server.get('/api/outbox/queue', async (request, reply) => {
    const rawStatus = (request.query as { status?: string })?.status;
    if (rawStatus !== undefined && !ALLOWED_STATUSES.has(rawStatus)) {
      return reply.code(400).send({ error: 'Invalid status filter' });
    }
    const tasks = outboxManager.listTasks(rawStatus as any);
    return {
      tasks,
      totalCount: tasks.length,
    };
  });
};
