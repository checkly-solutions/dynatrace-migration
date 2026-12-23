/**
 * Step 03: Split the normalized entity list by type so downstream generators
 * can run independently. Pass-through; each generator can also read
 * normalized-entities.json directly and filter itself.
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getExportsDir } from './shared/output-config.ts';
import type { NormalizedEntity, NormalizedExportFile } from './shared/types.ts';

async function main(): Promise<void> {
  const exportsDir = await getExportsDir();
  const data = JSON.parse(
    await readFile(path.join(exportsDir, 'normalized-entities.json'), 'utf-8'),
  ) as NormalizedExportFile;

  const groups: Record<string, NormalizedEntity[]> = {
    'http-monitors': data.entities.filter((e) => e.type === 'HttpMonitor'),
    'multistep-http-monitors': data.entities.filter((e) => e.type === 'MultiStepHttpMonitor'),
    'browser-monitors': data.entities.filter((e) => e.type === 'BrowserMonitor'),
    'nam-monitors': data.entities.filter((e) => e.type === 'NamMonitor'),
  };

  for (const [name, entities] of Object.entries(groups)) {
    await writeFile(
      path.join(exportsDir, `${name}.json`),
      JSON.stringify({ count: entities.length, entities }, null, 2) + '\n',
    );
  }

  console.log('='.repeat(60));
  console.log('Entity Partitioning');
  console.log('='.repeat(60));
  for (const [name, entities] of Object.entries(groups)) {
    console.log(`  ${name.padEnd(28)} ${entities.length}`);
  }
}

const __filename = fileURLToPath(import.meta.url);
if (typeof process.argv[1] === 'string' && path.resolve(__filename) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Partition failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
