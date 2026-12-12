import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

export const MIGRATIONS_DIR = join(import.meta.dirname, '../../../../database/migrations');

/** Applies the `-- +goose Up` section of every migration, in order (what goose would run). */
export async function applyMigrations(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    for (const file of readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const text = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      const up = text.split(/^-- \+goose Down/m)[0]!;
      await client.query(up);
    }
  } finally {
    await client.end();
  }
}
