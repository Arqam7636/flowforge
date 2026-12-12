import { DatabaseService } from '../db/database.service.js';
import { cliContext, log } from './context.js';
import { runDemoCleanup } from './demo-cleanup-lib.js';

const { app, config } = await cliContext();
try {
  if (!config.demo) {
    log('demo-cleanup: FLOWFORGE_ENV is not "demo"; nothing to do.');
  } else {
    const result = await runDemoCleanup(
      app.get(DatabaseService).pool,
      config.DEMO_ACCOUNT_TTL_HOURS,
      config.DEMO_SHOWCASE_WORKSPACE_SLUG,
    );
    log(
      `demo-cleanup: removed ${result.users} guest accounts and ${result.workspaces} demo workspaces`,
    );
  }
} finally {
  await app.close();
}
