import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import cors from '@fastify/cors';
import type { Config } from '@pixel-net-cafe/config';
import { ApiError } from '../errors.js';

export async function installSecurity(app: FastifyInstance, config: Config) {
  const hosts = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`]);
  for (const entry of config.allowedOrigins) {
    const url = new URL(entry);
    if (['localhost','127.0.0.1'].includes(url.hostname)) hosts.add(url.host);
  }
  app.addHook('onRequest', async req => {
    const host = req.headers.host?.toLowerCase() ?? '';
    const port = req.raw.socket.localPort;
    if (!hosts.has(host) && !(port && (host === 'localhost:' + port || host === '127.0.0.1:' + port)))
      throw new ApiError(403, 'FORBIDDEN', 'Host 未获授权');
    if (req.headers.origin !== undefined && !config.allowedOrigins.includes(req.headers.origin))
      throw new ApiError(403, 'FORBIDDEN', 'Origin 未获授权');
    const ws = req.ws || req.routeOptions.url === '/ws';
    if (config.token && (ws || !['GET','HEAD','OPTIONS'].includes(req.method))) {
      const bearer = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
      const supplied = bearer ?? (ws ? new URL(req.url, 'http://localhost').searchParams.get('token') : null);
      const expected = Buffer.from(config.token);
      const bytes = Buffer.from(supplied ?? '');
      if (bytes.length !== expected.length || !timingSafeEqual(bytes, expected))
        throw new ApiError(401, 'UNAUTHORIZED', '本地访问凭据无效');
    }
  });
  await app.register(cors, { origin: config.allowedOrigins, methods: ['GET','POST','PUT','PATCH','DELETE','OPTIONS'],
    allowedHeaders: ['Authorization','Content-Type','Idempotency-Key'] });
}
