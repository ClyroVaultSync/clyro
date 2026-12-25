import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { errorResponse } from '../utils/response';

/**
 * Puts errors raised by Fastify itself into the API's own error shape. The statuses matter to the
 * extension: it retries a 5xx later as "server unreachable", so a request that can never succeed has
 * to be answered with a 4xx.
 */
export function handleError(error: FastifyError, _request: FastifyRequest, reply: FastifyReply) {
  const status = error.statusCode ?? 500;

  if (status === 413) {
    // Fastify closes the connection here, which can reset it while the caller is still sending and
    // lose this answer. Left open, the rest of the body is read and thrown away.
    reply.removeHeader('connection');
    return reply.status(413).send(errorResponse('PAYLOAD_TOO_LARGE', 'This is more data than the Local Sync Server accepts.'));
  }

  if (status >= 400 && status < 500) {
    return reply.status(status).send(errorResponse('BAD_REQUEST', 'The Local Sync Server could not read this request.'));
  }

  console.error('Unexpected error handling a request:', error);
  return reply.status(500).send(errorResponse('INTERNAL_ERROR', 'Something went wrong. Please try again.'));
}

/** Not the NOT_FOUND code: the extension reads that one as "this server has no vault yet". */
export function handleUnknownRoute(_request: FastifyRequest, reply: FastifyReply) {
  return reply.status(404).send(errorResponse('ROUTE_NOT_FOUND', 'The Local Sync Server has nothing at this address.'));
}
