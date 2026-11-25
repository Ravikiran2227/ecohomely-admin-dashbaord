/**
 * Conditional requests (ETag / If-None-Match). plan.md §3.9 layer L3.
 *
 * Implemented as an `onSend` hook rather than inside handlers, for two reasons:
 *
 *  1. It runs AFTER serialisation, so the ETag is a hash of the bytes actually
 *     sent rather than of an object that may serialise differently.
 *  2. A 304 carries no body. Returning one from a typed handler fights the
 *     response schema — the first attempt did exactly that and produced a 500,
 *     because the serialiser validated a payload that should not exist.
 *
 * Only responses that opted in by setting Cache-Control are considered, so a
 * handler has to ask for this behaviour.
 */

import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export function installHttpCache(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    // Only successful, cacheable, string-bodied responses.
    if (reply.statusCode !== 200) return payload;
    if (typeof payload !== 'string') return payload;
    if (!reply.getHeader('cache-control')) return payload;

    // Weak validator: semantic equality, not byte identity across instances.
    const etag = `W/"${createHash('sha1').update(payload).digest('base64url')}"`;
    reply.header('ETag', etag);

    const ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch === etag) {
      reply.code(304);
      // A 304 must not advertise a body. Leaving these set makes clients that
      // honour Content-Length wait for bytes that never arrive.
      reply.removeHeader('content-type');
      reply.removeHeader('content-length');
      return '';
    }

    return payload;
  });
}
