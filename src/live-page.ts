import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { baseline } from './afk-fixtures.ts';

const root = join(import.meta.dirname, '..');
const origin = 'http://127.0.0.1:4173';
const page = readFileSync(join(import.meta.dirname, 'live-page.html'));
type Run = { scenario: string; exitCode?: number | null; error?: string; worker?: ChildProcess; cut?: boolean; resumed?: boolean };
const runs = new Map<string, Run>();
let active: string | undefined;

function launch(id: string, run: Run, resume = false) {
  active = id;
  delete run.exitCode;
  const scenario = run.scenario === 'recovery' ? 'repair' : run.scenario;
  const flags = resume ? ['--resume-validated'] : run.scenario === 'recovery' ? ['--hold-after-validation'] : [];
  const worker = spawn(process.execPath, ['src/afk-run.ts', id, '--live', scenario, ...flags], {
    cwd: root, windowsHide: true, stdio: 'ignore',
  });
  run.worker = worker;
  worker.on('error', () => { run.error = 'Could not start the local runner.'; });
  worker.on('close', code => {
    run.exitCode = code;
    delete run.worker;
    active = undefined;
    if (run.cut && !run.resumed) {
      appendFileSync(join(root, 'runs', id, 'events.jsonl'), JSON.stringify({
        at: new Date().toISOString(), event: 'demo.process_terminated',
      }) + '\n');
    }
  });
}

createServer((request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  const json = (status: number, body: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  if (request.headers.host !== new URL(origin).host) return json(403, { error: 'Use the local address.' });
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return response.end(page);
  }
  if (request.method === 'POST') {
    if (request.headers.origin !== origin || request.headers['x-night-shift'] !== 'live') {
      return json(403, { error: 'Launch from the local page.' });
    }
  }
  const start = request.url?.match(/^\/api\/(repair|review|recovery)$/);
  if (request.method === 'POST' && start) {
    if (active) return json(409, { error: 'A run is already active.', id: active });
    const id = 'page-' + randomUUID();
    const run: Run = { scenario: start[1] };
    if (runs.size >= 24) runs.delete(runs.keys().next().value!);
    runs.set(id, run);
    launch(id, run);
    return json(202, { id });
  }
  const [, id, action] = request.url?.match(/^\/api\/runs\/(page-[a-f0-9-]+)(?:\/(cut|resume))?$/) ?? [];
  const run = id && runs.get(id);
  if (!run || !id) return json(404, { error: 'Run unavailable.' });
  const folder = join(root, 'runs', id);
  const read = (file: string) => {
    try { return readFileSync(join(folder, file), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
  };
  try {
    const events = read('events.jsonl').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
    const receipt = read('completion.json');
    const completion = receipt ? JSON.parse(receipt) : null;
    const held = events.some(event => event.event === 'afk.awaiting_restart');
    if (request.method === 'POST' && run.scenario === 'recovery' && !completion) {
      if (action === 'cut' && held && !run.cut && run.worker?.kill('SIGKILL')) {
        run.cut = true;
        return json(202, { id });
      }
      if (action === 'resume' && run.cut && !run.resumed && !active && run.exitCode !== undefined) {
        run.resumed = true;
        launch(id, run, true);
        return json(202, { id });
      }
    }
    if (request.method !== 'GET' || action) return json(409, { error: 'This action is unavailable at the current stage.' });
    const applied = events.some(event => event.event === 'issue.applied');
    const readFixture = applied ? read('inbox/sentinel-01/fixture.ts').split('\n') : [];
    const diff = applied
      ? baseline.split('\n').flatMap((before, index) => {
        const after = readFixture[index];
        return before === after ? [] : ['- ' + before, '+ ' + after];
      }).join('\n')
      : '';
    return json(200, {
      scenario: run.scenario, exitCode: run.exitCode, error: run.error, events, completion, diff,
      canCut: held && !completion && !run.cut && Boolean(run.worker),
      canResume: Boolean(run.cut && !run.resumed && !active && !completion && run.exitCode !== undefined),
    });
  } catch {
    return json(500, { error: 'Could not read the run artifacts.' });
  }
}).listen(4173, '127.0.0.1', () => console.log(origin));
