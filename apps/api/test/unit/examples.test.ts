import { WorkflowExport } from '@flowforge/contracts';
import { validateWorkflow } from '@flowforge/workflow-schema';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = join(import.meta.dirname, '../../../../examples/workflows');
const files = readdirSync(dir).filter((f) => f.endsWith('.json'));

describe('example workflows', () => {
  it('ships the five documented demonstrations', () => expect(files).toHaveLength(5));

  it.each(files)('%s is a valid export document and a valid workflow', (file) => {
    const doc = WorkflowExport.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    const result = validateWorkflow(doc.definition);
    expect(result.errors).toEqual([]);
    for (const node of doc.definition.nodes)
      expect(doc.presentation.nodes?.[node.id], `${file}:${node.id} position`).toBeDefined();
    expect(JSON.stringify(doc.definition)).not.toMatch(/https?:\/\/(?!fixtures:8085)/);
  });
});
