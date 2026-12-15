import { readFile } from 'node:fs/promises';
import { buildRequestLedger } from '../packages/codex-adapter/src/request-ledger.ts';
const path = process.argv[2] ?? 'data/usage-hooks.jsonl';
const events = (await readFile(path, 'utf8')).split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
console.log(JSON.stringify(buildRequestLedger(events), null, 2));
