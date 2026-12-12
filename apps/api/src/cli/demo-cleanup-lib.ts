import type pg from 'pg';

export interface CleanupResult {
  users: number;
  workspaces: number;
}

/**
 * Deletes expired public-demo guests and their demo workspaces (cascading their workflows and
 * executions). A user qualifies only if they are older than the TTL, own at least one is_demo
 * workspace, and have no membership in any non-demo workspace other than a viewer seat in the
 * shared showcase. Non-demo workspaces are never deleted. Idempotent and safe to run concurrently
 * (rows are locked with SKIP LOCKED and processed in bounded batches).
 */
export async function runDemoCleanup(
  pool: pg.Pool,
  ttlHours: number,
  showcaseSlug: string,
  batchSize = 500,
): Promise<CleanupResult> {
  const total: CleanupResult = { users: 0, workspaces: 0 };
  for (;;) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const doomed = await client.query<{ id: string }>(
        `SELECT u.id FROM users u
          WHERE u.created_at < now() - make_interval(hours => $1)
            AND EXISTS (SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
                         WHERE m.user_id = u.id AND w.is_demo)
            AND NOT EXISTS (SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
                             WHERE m.user_id = u.id AND NOT w.is_demo AND NOT (w.slug = $2 AND m.role = 'viewer'))
          ORDER BY u.created_at
          LIMIT $3
          FOR UPDATE OF u SKIP LOCKED`,
        [ttlHours, showcaseSlug, batchSize],
      );
      const ids = doomed.rows.map((r) => r.id);
      if (ids.length === 0) {
        await client.query('COMMIT');
        return total;
      }
      const ws = await client.query(
        `DELETE FROM workspaces w
          WHERE w.is_demo
            AND EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = w.id AND m.user_id = ANY($1::uuid[]))
            AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = w.id AND NOT (m.user_id = ANY($1::uuid[])))`,
        [ids],
      );
      const users = await client.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [ids]);
      await client.query('COMMIT');
      total.users += users.rowCount ?? 0;
      total.workspaces += ws.rowCount ?? 0;
      if (ids.length < batchSize) return total;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
