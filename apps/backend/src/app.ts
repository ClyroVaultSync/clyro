import fastify from 'fastify';
import routes from './routes';
import { handleError, handleUnknownRoute } from './plugins/errors';

/** The whole server except for listening on a port, so the tests run exactly what server.ts runs. */
export function buildApp() {
  const app = fastify();

  app.setErrorHandler(handleError);
  app.setNotFoundHandler(handleUnknownRoute);
  app.register(routes);

  return app;
}
