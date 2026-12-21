import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyListenOptions, type RawServerBase } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { ConnectorUpload, ConnectorPoll } from '../../packages/contracts/v1.js';
import { Rejection, type ConnectorScope, type Store } from '../../packages/core/store.js';

import { connectorSocketName, maxConnectorBytes, observationPath, privateConnectorDirectory, workClaimPath }
  from '../connector/boundary.js';
export { connectorSocketName, maxConnectorBytes, observationPath, privateConnectorDirectory, workClaimPath }
  from '../connector/boundary.js';

type Credential = { token: string; scope: ConnectorScope };
const bearerToken = /^[A-Za-z0-9._~+/-]+=*$/;

type ConnectorStore = Pick<Store, 'acceptObservation' | 'checkConnector'>;
type LoopbackIdentity = { cert: Buffer; key: Buffer };

export async function listenConnector(directory: string, store: ConnectorStore, credential: Credential) {
  await privateConnectorDirectory(directory);
  return listen({ path: join(directory, connectorSocketName) }, store, credential);
}

// Local HTTPS proof only. The caller cannot configure another address.
export async function listenLoopbackConnector(port: number, tls: LoopbackIdentity,
  store: ConnectorStore, credential: Credential) {
  await store.checkConnector(credential.scope);
  return listen({ host: '127.0.0.1', port }, store, credential, tls);
}

// Only the explicit R3 entrypoint uses this backend listener. The platform edge owns TLS.
export async function listenEdgeConnector(port: number, store: ConnectorStore, credential: Credential) {
  await store.checkConnector(credential.scope);
  return listen({ host: '::', port }, store, credential);
}

async function listen(binding: FastifyListenOptions, store: ConnectorStore, credential: Credential,
  tls?: LoopbackIdentity) {
  const options = { logger: false, bodyLimit: maxConnectorBytes };
  const app = tls
    ? connectorRoutes(Fastify({ ...options, https: { cert: tls.cert, key: tls.key } }), store, credential)
    : connectorRoutes(Fastify(options), store, credential);
  try {
    await app.listen(binding);
  } catch (error) {
    await app.close();
    throw error;
  }
  return { address: app.server.address(), close: () => app.close() };
}

function connectorRoutes<Raw extends RawServerBase>(app: FastifyInstance<Raw>,
  store: ConnectorStore, credential: Credential) {
  if (!bearerToken.test(credential.token)) throw new Error('Invalid connector credential configuration');
  const token = Buffer.from(credential.token);
  const scope = Object.freeze({ ...credential.scope });
  app.addHook('onRequest', async (req, reply) => {
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(req.headers.authorization ?? '');
    const supplied = Buffer.from(match?.[1] ?? '');
    if (supplied.length !== token.length || !timingSafeEqual(supplied, token))
      return reply.header('www-authenticate', 'Bearer').code(401).send({ error: 'connector_auth' });
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof Rejection) return reply.code(error.status).send({ error: error.code });
    if (error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500)
      return reply.code(error.statusCode).send({ error: 'invalid_connector_request' });
    return reply.code(500).send({ error: 'connector_operation_failed' });
  });
  app.post(observationPath, async (request) => {
    if (!Value.Check(ConnectorUpload, request.body)) throw new Rejection(422, 'invalid_connector_upload');
    return store.acceptObservation(scope, request.body);
  });
  app.post(workClaimPath, async (request) => {
    if (!Value.Check(ConnectorPoll, request.body)) throw new Rejection(422, 'invalid_connector_poll');
    await store.checkConnector(scope);
    return { v: '1.0', work: null };
  });
  return app;
}
