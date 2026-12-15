import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { findCodex, requireSupportedVersion } from '../packages/codex-adapter/src/discovery.ts';

const binary = findCodex();
const version = requireSupportedVersion(binary);
const output = resolve('data', `protocol-${version}`);
await mkdir(output, { recursive: true });
execFileSync(binary, ['app-server', 'generate-ts', '--experimental', '--out', output], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
const files: Record<string, string> = {};
async function visit(dir: string, prefix = ''): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) await visit(join(dir, entry.name), relative + '/');
    else if (entry.name.endsWith('.ts')) files[relative] = createHash('sha256').update(await readFile(join(dir, entry.name))).digest('hex');
  }
}
await visit(output);
await writeFile('data/protocol-manifest.json', JSON.stringify({ codexVersion: version, experimental: true, files }, null, 2) + '\n');
console.log(`Generated ${Object.keys(files).length} protocol types for Codex ${version}. SHA-256 manifest: data/protocol-manifest.json`);
