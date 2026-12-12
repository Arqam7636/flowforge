import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpenApi } from './build.js';

const target = process.argv[2];
if (!target) {
  console.error('usage: node dist/openapi/write.js <output.json>');
  process.exit(2);
}
writeFileSync(resolve(target), JSON.stringify(buildOpenApi('1.0.0'), null, 2) + '\n');
console.error(`wrote ${target}`);
