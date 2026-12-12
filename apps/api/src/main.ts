import { createServer } from 'node:http';
import { createApp } from './app.factory.js';
import { ConfigError, loadConfig } from './config/config.js';
import { DatabaseService } from './db/database.service.js';
import { MetricsService } from './observability/metrics.service.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`flowforge-api: ${err.message}`);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }
  const app = await createApp(config);
  await app.listen({ port: config.PORT, host: config.HOST });

  // Metrics live on a separate internal port so they are never exposed through the public proxy.
  if (config.METRICS_PORT > 0) {
    const metrics = app.get(MetricsService);
    const pool = app.get(DatabaseService).pool;
    const server = createServer((req, res) => {
      if (req.url !== '/metrics') {
        res.writeHead(404).end();
        return;
      }
      metrics.dbPool.set({ state: 'total' }, pool.totalCount);
      metrics.dbPool.set({ state: 'idle' }, pool.idleCount);
      metrics.dbPool.set({ state: 'waiting' }, pool.waitingCount);
      void metrics.registry.metrics().then((body) => {
        res.writeHead(200, { 'content-type': metrics.registry.contentType }).end(body);
      });
    });
    server.listen(config.METRICS_PORT, config.HOST);
    app.getHttpServer().on('close', () => server.close());
  }
}

void main();
