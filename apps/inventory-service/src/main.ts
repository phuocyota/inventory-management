import 'reflect-metadata';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { createLogger } from './infrastructure/logger.js';
import { startWorker } from './worker.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);

  if (config.ROLE === 'worker') {
    const db = createDatabase(config.DATABASE_URL, Math.min(config.DB_POOL_MAX, 5), (err) => logger.warn({ err }, 'postgres idle client error'));
    const worker = startWorker(config, db, logger);
    const stop = async () => {
      worker.stop();
      await db.destroy();
      process.exit(0);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return;
  }

  const created = await createApp(config, { logger });
  await created.app.listen(config.PORT, config.HOST);
  logger.info({ port: config.PORT, host: config.HOST }, 'inventory-service api listening');
  const stop = async () => {
    logger.info('shutting down');
    await created.close();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
