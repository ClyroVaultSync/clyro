import type { FastifyInstance } from 'fastify';
import vaultRoutes from './vault';
import pairingRoutes from './pairing';
import { requirePairing } from '../plugins/auth';

export default async function routes(fastify: FastifyInstance) {
  fastify.register(pairingRoutes, { prefix: '/api/v1/pairing' });

  fastify.register(async (instance) => {
    // onRequest runs before the body is read, so an unpaired caller can't make the server hold a large one.
    instance.addHook('onRequest', requirePairing);
    instance.register(vaultRoutes, { prefix: '/api/v1/vault' });
  });
}
