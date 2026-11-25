import { loadConfig } from '@pixel-net-cafe/config';
import { createServer } from './app.js';

const config = loadConfig();
const { app } = await createServer({ config, recoverOnListen: true });
try {
  const address = await app.listen({ host: config.host, port: config.port });
  console.info('Pixel Net Cafe', address);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void app.close());
} catch (err) {
  await app.close();
  throw err;
}
