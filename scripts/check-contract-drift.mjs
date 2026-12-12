#!/usr/bin/env node
// Regenerates every generated contract artifact and fails if the working tree changes. Run in CI
// and via `make contracts-check`. Generated artifacts:
//   docs/api/openapi.json                         (from packages/contracts Zod schemas)
//   packages/api-client/src/generated/schema.ts   (from openapi.json)
//   packages/workflow-schema/src/generated/*      (precompiled JSON Schema validators)
//   tests/fixtures/workflows/*.json               (from scripts/generate-workflow-fixtures.py)
//   services/engine/internal/workflow/schemadata  (copy of packages/workflow-schema/schema)
//   services/engine/internal/persistence/dbq      (sqlc bindings from migrations + queries)
import { execSync } from 'node:child_process';

const run = (cmd) => execSync(cmd, { stdio: 'inherit' });
const paths = [
  'docs/api/openapi.json',
  'packages/api-client/src/generated',
  'packages/workflow-schema/src/generated',
  'tests/fixtures/workflows',
  'services/engine/internal/workflow/schemadata',
  'services/engine/internal/persistence/dbq',
];

run('pnpm --filter @flowforge/workflow-schema build');
run('pnpm --filter @flowforge/contracts generate');
run('pnpm --filter @flowforge/api-client generate');
run('python3 scripts/generate-workflow-fixtures.py');
run('cd services/engine && go generate ./internal/workflow');
// sqlc bindings must match database/migrations + database/queries (runs in the pinned image).
run('docker run --rm -v "$PWD":/src -w /src/services/engine sqlc/sqlc:1.31.1 generate');

const diff = execSync(`git status --porcelain -- ${paths.join(' ')}`, { encoding: 'utf8' }).trim();
if (diff) {
  console.error('\nGenerated contract artifacts are out of date:\n' + diff);
  console.error('Run `make contracts-check` locally and commit the regenerated files.');
  process.exit(1);
}
console.log('contracts-check: generated artifacts are up to date');
