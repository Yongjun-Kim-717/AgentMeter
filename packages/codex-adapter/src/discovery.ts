import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SUPPORTED_CODEX_VERSION = '0.171.0';

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

/** Resolve a native executable; never pass caller-controlled text through a shell. */
export function findCodex(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENTMETER_CODEX_BIN;
  if (override) {
    if (!isAbsolute(override) || !executable(override)
      || (process.platform === 'win32' && !override.toLowerCase().endsWith('.exe'))) {
      throw new Error('AGENTMETER_CODEX_BIN must be an absolute path to a native Codex executable.');
    }
    return override;
  }
  if (process.platform === 'win32') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const triple = arch === 'arm64' ? 'aarch64' : 'x86_64';
    const local = fileURLToPath(new URL(`../../../node_modules/@openai/codex-win32-${arch}/vendor/${triple}-pc-windows-msvc/bin/codex.exe`, import.meta.url));
    if (executable(local)) return local;
  }
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const direct = join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    if (executable(direct)) return direct;
    if (process.platform === 'win32') {
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const triple = arch === 'arm64' ? 'aarch64' : 'x86_64';
      const root = join(dir, 'node_modules', '@openai', 'codex');
      const native = join(root, 'node_modules', '@openai', `codex-win32-${arch}`,
        'vendor', `${triple}-pc-windows-msvc`, 'codex', 'codex.exe');
      if (executable(native)) return native;
      const legacy = join(root, 'vendor', `${triple}-pc-windows-msvc`, 'codex', 'codex.exe');
      if (executable(legacy)) return legacy;
    }
  }
  throw new Error('Codex executable not found. Install Codex CLI or set AGENTMETER_CODEX_BIN.');
}

export function codexVersion(binary: string): string {
  const output = execFileSync(binary, ['--version'], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const match = /codex-cli\s+(\S+)/u.exec(output);
  if (!match?.[1]) throw new Error('Unrecognized Codex version response.');
  return match[1];
}

export function requireSupportedVersion(binary: string): string {
  const version = codexVersion(binary);
  if (version !== SUPPORTED_CODEX_VERSION) {
    throw new Error(`Codex ${version} is not verified; expected ${SUPPORTED_CODEX_VERSION}. Regenerate schemas and rerun compatibility checks.`);
  }
  return version;
}
