import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const directory = resolve('fixtures/spike-workspace/.codex');
const target = resolve(directory, 'hooks.json');
const collector = resolve('scripts/hook-collector.ts').replaceAll('\\', '/');
if (/["\r\n$`]/u.test(collector)) throw new Error('Workspace path is not supported for the generated hook command.');
const command = `node "${collector}"`;
const config = { description: 'AgentMeter fixture telemetry: identifiers and numeric usage only; no prompt output or network calls.',
  hooks: Object.fromEntries(['PreModelRequest', 'PostModelRequest', 'SubagentStart', 'SubagentStop'].map(event => [event,
    [{ hooks: [{ type: 'command', command, timeout: 3 }] }]])) };
await mkdir(directory, { recursive: true });
const content = JSON.stringify(config, null, 2) + '\n';
let existing: string | undefined;
try { existing = await readFile(target, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
if (existing !== undefined && existing !== content) throw new Error('Existing hooks.json differs. Review and merge it explicitly; it was not overwritten.');
if (existing === undefined) await writeFile(target, content, { flag: 'wx' });
console.log('Prepared fixture-only hooks. Review their definitions with Codex /hooks before use.');
