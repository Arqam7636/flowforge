import { fileURLToPath } from 'node:url';
import { cliContext, log } from './context.js';
import { DEV_ACCOUNTS, DEV_PASSWORD, seed, SeedRefused } from './seed-lib.js';

const examplesDir =
  process.env.FLOWFORGE_EXAMPLES_DIR ??
  fileURLToPath(new URL('../../../../examples/workflows', import.meta.url));
const { app, config } = await cliContext();
try {
  const summary = await seed(app, config, examplesDir, {
    runExamples: process.env.FLOWFORGE_SEED_RUN_EXAMPLES !== 'false',
  });
  log(
    `seed: workspace ${summary.workspaceId}: ${summary.createdUsers} users created, ${summary.importedWorkflows} workflows imported, ${summary.publishedWorkflows} published, ${summary.executionsStarted} executions started`,
  );
  if (!config.demo && summary.createdUsers > 0) {
    log(
      `seed: development accounts (password "${DEV_PASSWORD}"): ${DEV_ACCOUNTS.map((a) => `${a.email} (${a.role})`).join(', ')}`,
    );
  }
} catch (err) {
  if (err instanceof SeedRefused) {
    log(`seed: ${err.message}`);
    process.exitCode = 2;
  } else {
    throw err;
  }
} finally {
  await app.close();
}
