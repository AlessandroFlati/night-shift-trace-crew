import { execFile, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function repairFixture(source: string): Promise<{ candidate: string; sessionId: string; workerStatus: string }> {
  const command = process.env.TIRION_EXE;
  const settings = process.env.TIRION_SETTINGS_PATH;
  if (!command || !settings || !isAbsolute(command) || !isAbsolute(settings)) {
    throw new Error('Provide absolute TIRION_EXE and TIRION_SETTINGS_PATH');
  }
  const original = source.replace(/\r\n/g, '\n');
  const expected = original.replace(': NaN;', ': Number.NaN;');
  if (original === expected) throw new Error('Fixture has no eligible edit');
  const isolated = mkdtempSync(join(tmpdir(), 'night-shift-fixture-'));
  const target = join(isolated, 'fixture.ts');
  const env = Object.fromEntries(
    ['SystemRoot', 'PATH', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'APPDATA', 'TIRION_HOME']
      .map(key => [key, process.env[key]]),
  );
  try {
    writeFileSync(target, original, { flag: 'wx' });
    const args = [
      '--prompt', `Apply Sonar S7773 to fixture.ts only. Call read_slice first, then write_file the content below. The current content SHA-256 is ${createHash('sha256').update(original).digest('hex')}. Make the file edit before replying.\n\n${expected}`,
      '--deny-tool', 'shell', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '210', '--format', 'result-json',
    ];
    const execution = await exec(command, args, {
      cwd: isolated, env: { ...env, TIRION_SETTINGS_PATH: settings, TIRION_OFFLINE: '1' },
      timeout: 225_000, windowsHide: true,
    }).catch((error: ExecFileException & { stdout?: string }) => {
      if (error.code !== 1 || !error.stdout) throw new Error('Tirion worker failed without a receipt');
      return { stdout: error.stdout };
    });
    const result = JSON.parse(execution.stdout) as {
      session_id?: string; outcome?: { status?: string }; tools?: { successes?: number };
    };
    const written = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
    const candidate = written + (expected.endsWith('\n') && !written.endsWith('\n') ? '\n' : '');
    const workerStatus = result.outcome?.status;
    if ((workerStatus !== 'completed' && workerStatus !== 'incomplete') ||
        !result.session_id || !result.tools?.successes || candidate !== expected) {
      console.error('Tirion candidate rejected', result.outcome?.status, result.session_id, candidate === original ? 'unchanged' : 'different');
      throw new Error('Tirion did not produce the exact approved fixture patch');
    }
    return { candidate, sessionId: result.session_id, workerStatus };
  } finally {
    rmSync(target, { force: true });
    rmdirSync(isolated);
  }
}
