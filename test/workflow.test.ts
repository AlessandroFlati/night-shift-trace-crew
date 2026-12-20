import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { scan } from '../src/scanner.ts';

const root = join(import.meta.dirname, '..');

test('sample covers dated markers, dependencies, flaky tests and docs', () => {
  const findings = scan(join(root, 'sample'));
  assert.deepEqual(findings.map(finding => finding.kind).sort(), [
    'dependency', 'fixme', 'flaky', 'markdown-link', 'todo',
  ]);
  assert.ok(findings.every(finding => !finding.file.includes('\\') && finding.line > 0));
});

test('kills a real process during Reporter and resumes without rerunning Scanner', { timeout: 40_000 }, async () => {
  const id = 'test-' + randomUUID();
  const path = join(root, 'runs', id);
  const agentCalls: string[] = [];
  const envelopes: string[] = [];
  const output = 'Private synthetic summary for trace privacy test.';
  let releaseReporter!: () => void;
  const reporterStarted = new Promise<void>(resolve => { releaseReporter = resolve; });
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.url === '/api/chat') {
      const { messages } = JSON.parse(body);
      const reporter = messages.some((message: { content: string }) => message.content.includes('morning briefing'));
      agentCalls.push(reporter ? 'Reporter' : 'Scanner');
      if (agentCalls.length === 2) {
        releaseReporter();
        return;
      }
      if (agentCalls.length === 3) {
        response.writeHead(503).end('Synthetic provider outage');
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        message: { content: JSON.stringify({ summary: output }) }, model: 'qwen3:4b',
        prompt_eval_count: 21, eval_count: 12, done_reason: 'stop',
      }));
      return;
    }
    envelopes.push(body);
    response.end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const children: ChildProcess[] = [];
  function start() {
    const child = spawn(process.execPath, ['src/main.ts', id], {
      cwd: root,
      env: {
        ...process.env, OLLAMA_MODEL: 'qwen3:4b', OLLAMA_PORT: String(port),
        SENTRY_DSN: `http://test@127.0.0.1:${port}/1`,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(child);
    return child;
  }
  try {
    const first = start();
    const firstExit = once(first, 'exit');
    await Promise.race([reporterStarted, firstExit.then(() => assert.fail('Exited before Reporter'))]);
    first.kill('SIGKILL');
    assert.deepEqual(await firstExit, [null, 'SIGKILL']);
    const checkpoint = JSON.parse(readFileSync(join(path, 'checkpoint.json'), 'utf8'));
    assert.deepEqual(checkpoint.checkpoint.nextNodeIds, ['brief']);
    const resumed = start();
    assert.deepEqual(await once(resumed, 'exit'), [0, null]);
    assert.deepEqual(agentCalls, ['Scanner', 'Reporter', 'Reporter', 'Reporter']);
    const events = readFileSync(join(path, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.filter(event => event.event === 'tool.start' && event.tool === 'scan_repository').length, 1);
    assert.ok(events.some(event => event.event === 'run.resumed' && event.next[0] === 'brief'));
    assert.match(readFileSync(join(path, 'morning-report.md'), 'utf8'), /preview\.ts:3/);
    assert.deepEqual(await once(start(), 'exit'), [0, null]);
    assert.equal(agentCalls.length, 4);
    const wire = envelopes.join('\n');
    assert.match(wire, /gen_ai\.invoke_agent/);
    assert.match(wire, /gen_ai\.chat/);
    assert.match(wire, /gen_ai\.execute_tool/);
    assert.match(wire, /"gen_ai\.usage\.input_tokens":\{"value":21/);
    assert.match(wire, /"gen_ai\.usage\.output_tokens":\{"value":12/);
    assert.match(wire, /ollama_call_failed/);
    assert.ok(!wire.includes('Synthetic provider outage'));
    assert.ok(!wire.includes(output));
    assert.ok(!wire.includes('morning briefing'));
    assert.ok(!wire.includes('preview.ts'));
  } finally {
    for (const child of children) child.kill();
    server.closeAllConnections();
    server.close();
    rmSync(path, { recursive: true, force: true });
  }
});
