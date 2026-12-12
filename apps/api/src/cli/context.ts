import { NestFactory } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import { AppModule } from '../app.module.js';
import { ConfigError, loadConfig, type AppConfig } from '../config/config.js';

/** Boots the DI container without an HTTP server, for one-shot maintenance commands. */
export async function cliContext(): Promise<{ app: INestApplicationContext; config: AppConfig }> {
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(78);
    }
    throw err;
  }
  const app = await NestFactory.createApplicationContext(AppModule.forRoot(config), {
    logger: ['error', 'warn'],
  });
  return { app, config };
}

export function log(message: string): void {
  process.stderr.write(`${message}\n`);
}
