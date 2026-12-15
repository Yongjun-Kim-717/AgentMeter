import { readFile, writeFile } from 'node:fs/promises';
import { assessControls } from '../packages/codex-adapter/src/control-evidence.ts';
const report = JSON.parse(await readFile('data/control-check.json', 'utf8'));
const assessment = assessControls(report.threads, report.controls);
await writeFile('data/control-assessment.json', JSON.stringify(assessment, null, 2) + '\n');
console.log(JSON.stringify(assessment, null, 2));
