import { mkdir, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { projectHook } from '../packages/codex-adapter/src/hook-record.ts';

// Hooks must finish quickly and return no model-visible context.
try {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 1024 * 1024) throw new Error('Input too large.');
    chunks.push(bytes);
  }
  const record = projectHook(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const directory = fileURLToPath(new URL('../data/hook-spool/', import.meta.url));
  await mkdir(directory, { recursive: true });
  const id = randomUUID();
  const temporary = join(directory, `${id}.tmp`);
  await writeFile(temporary, JSON.stringify({ ...record, eventId: id }) + '\n', { flag: 'wx' });
  await rename(temporary, join(directory, `${id}.json`));
} catch {
  // No raw input or error detail can enter the model context or diagnostic logs.
  process.stderr.write('AgentMeter hook recording failed.\n');
  process.exitCode = 1;
}
