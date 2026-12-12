import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { afterAll, describe, expect, inject, it } from 'vitest';
import * as schema from '../../src/db/schema.js';

/**
 * Migrations are the schema authority. This test fails when the hand-written Drizzle mirror
 * disagrees with a freshly migrated database on tables, columns, types or nullability.
 */
const pool = new pg.Pool({ connectionString: inject('databaseUrl') });
afterAll(() => pool.end());

const normalize = (t: string) =>
  ({
    'timestamp with time zone': 'timestamptz',
    'character varying': 'text',
  })[t] ?? t;

const drizzleType = (sqlType: string) =>
  ({ 'timestamp with time zone': 'timestamptz', integer: 'integer', bigint: 'bigint' })[sqlType] ??
  sqlType;

describe('Drizzle schema vs migrations', () => {
  const tables = (Object.values(schema) as unknown[]).filter(
    (v): v is PgTable =>
      typeof v === 'object' && v !== null && Symbol.for('drizzle:IsDrizzleTable') in v,
  );

  it('mirrors every migrated table', async () => {
    const res = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'goose_db_version'`,
    );
    const dbTables = res.rows.map((r) => r.table_name).sort();
    expect(tables.map((t) => getTableConfig(t).name).sort()).toEqual(dbTables);
  });

  it.each(tables.map((t) => [getTableConfig(t).name, t] as const))(
    '%s columns match',
    async (name, table) => {
      const res = await pool.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        udt_name: string;
      }>(
        `SELECT column_name, data_type, is_nullable, udt_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
        [name],
      );
      const db = Object.fromEntries(
        res.rows.map((r) => [
          r.column_name,
          {
            type: normalize(r.data_type === 'USER-DEFINED' ? r.udt_name : r.data_type),
            nullable: r.is_nullable === 'YES',
          },
        ]),
      );
      const mirror = Object.fromEntries(
        getTableConfig(table).columns.map((c) => [
          c.name,
          { type: drizzleType(normalize(c.getSQLType())), nullable: !c.notNull },
        ]),
      );
      expect(mirror).toEqual(db);
    },
  );
});
