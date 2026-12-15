import { release } from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import { findCodex, codexVersion, SUPPORTED_CODEX_VERSION } from '../packages/codex-adapter/src/discovery.ts';

const binary = findCodex();
const version = codexVersion(binary);
const [major, minor] = process.versions.node.split('.').map(Number);
const nodeSupported = major === 24 && (minor ?? 0) >= 15;
const report = {
  schemaVersion: 1, checkedAt: new Date().toISOString(), node: process.version,
  platform: process.platform, architecture: process.arch, osRelease: release(),
  codexVersion: version, expectedCodexVersion: SUPPORTED_CODEX_VERSION,
  nodeSupported, compatible: version === SUPPORTED_CODEX_VERSION && nodeSupported, modelExecution: 'not-run',
};
await mkdir('data', { recursive: true });
await writeFile('data/environment.json', JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
if (!report.compatible) process.exitCode = 1;
