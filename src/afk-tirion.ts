import * as Sentry from '@sentry/node';
import { execFile, type ExecFileException } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { repairPrompt, verifyRepair, type Recipe } from './afk-policy.ts';
import type { Log } from './telemetry.ts';

const exec = promisify(execFile);
const ollama = 'http://127.0.0.1:11434';
const llama = 'http://127.0.0.1:8783';
const allowed = new Set(['/api/chat', '/api/show', '/api/tags', '/api/version', '/api/ps']);

export async function makeTirion(root: string, log: Log, stopSignal: AbortSignal, liveRepair = false) {
  const model = liveRepair ? 'Qwen/Qwen4-35B-A3B' : 'qwen3:4b';
  const provider = liveRepair ? 'llamacpp' : 'ollama';
  let liveKey: string | undefined;
  if (liveRepair) {
    try {
      const keyPath = process.env.NIGHT_SHIFT_LLAMA_KEY_FILE ||
        readFileSync(join(import.meta.dirname, '..', 'runs', 'live-llama-key-path.txt'), 'utf8').trim();
      liveKey = readFileSync(keyPath, 'utf8').split(/\r?\n/).find(line => line.trim())?.trim();
    } catch { throw new Error('local_llama_key_unavailable'); }
    if (!liveKey) throw new Error('local_llama_key_unavailable');
  }
  let parent: Sentry.Span | null = null;
  let gpuLayers = 0;
  let issue = '';
  let usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
  const server = createServer(async (req, res) => {
    if (liveRepair) {
      const chat = req.url === '/v1/chat/completions' && req.method === 'POST';
      const models = req.url === '/v1/models' && req.method === 'GET';
      if (!chat && !models) { res.writeHead(404).end(); return; }
      if (chat && (!issue || usage.requests >= 8)) { res.writeHead(429).end(); return; }
      try {
        let body: string | undefined;
        if (chat) {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (request.model !== model) { res.writeHead(400).end(); return; }
          usage.requests++;
          body = JSON.stringify({ ...request, max_tokens: 1000, temperature: 0,
            chat_template_kwargs: { enable_thinking: false } });
        }
        const reply = await fetch(llama + req.url, {
          method: req.method, body, redirect: 'error',
          headers: { Authorization: 'Bearer ' + liveKey, 'Content-Type': 'application/json' },
          signal: AbortSignal.any([stopSignal, AbortSignal.timeout(210_000)]),
        });
        if (!reply.ok) { res.writeHead(reply.status).end(); return; }
        res.writeHead(reply.status, { 'Content-Type': reply.headers.get('content-type') ?? 'application/json' });
        if (reply.body) for await (const chunk of reply.body) res.write(chunk);
        res.end();
      } catch {
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
      }
      return;
    }
    if (!req.url || !allowed.has(req.url)) {
      res.writeHead(404).end();
      return;
    }
    const url = req.url;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      let body: { model?: string; options?: Record<string, unknown>; keep_alive?: string } | undefined;
      if (req.method === 'POST') {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as NonNullable<typeof body>;
        if (body.model && body.model !== model) throw new Error('unexpected model route');
        if (url === '/api/chat') {
          if (!issue || body.model !== model) throw new Error('unowned request');
          body.options = { ...body.options, num_ctx: 12288, num_gpu: gpuLayers, num_thread: 8, num_predict: 1000, temperature: 0, seed: 5 };
          body.keep_alive = '12s';
        }
      }
      const forward = async (span?: Sentry.Span) => {
        const reply = await fetch(ollama + url, {
          method: req.method, headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
          signal: AbortSignal.any([stopSignal, AbortSignal.timeout(210_000)]),
        });
        if (!reply.ok) span?.setAttribute('error.type', 'provider_http_failure');
        res.writeHead(reply.status, { 'Content-Type': reply.headers.get('content-type') ?? 'application/json' });
        if (url !== '/api/chat' || !reply.ok || !reply.body) {
          res.end(await reply.text());
          return;
        }
        let last = '';
        const decoder = new TextDecoder();
        for await (const chunk of reply.body) {
          const lines = (last + decoder.decode(chunk, { stream: true })).split('\n');
          last = lines.pop() ?? '';
          for (const line of lines) {
            if (!line) continue;
            const data = JSON.parse(line);
            if (data.done) {
              const { prompt_eval_count, eval_count } = data;
              if (Number.isSafeInteger(prompt_eval_count) && Number.isSafeInteger(eval_count)) {
                usage.inputTokens += prompt_eval_count;
                usage.outputTokens += eval_count;
                span?.setAttributes({ 'gen_ai.usage.input_tokens': prompt_eval_count, 'gen_ai.usage.output_tokens': eval_count });
              }
            }
          }
          res.write(chunk);
        }
        res.end();
      };
      if (url === '/api/chat') {
        if (usage.requests >= 8) {
          res.writeHead(429).end();
          return;
        }
        usage.requests++;
        await Sentry.withActiveSpan(parent, () => Sentry.startSpan({
          name: `chat ${model}`, op: 'gen_ai.chat',
          attributes: {
            'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'ollama',
            'gen_ai.request.model': model, 'gen_ai.response.model': model,
            'gen_ai.agent.name': 'Tirion repair', 'night_shift.issue': issue, 'night_shift.run_id': basename(root),
          },
        }, forward));
      } else {
        await forward();
      }
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Loopback relay unavailable');
  const home = join(root, 'tirion-local');
  const settings = join(root, 'tirion-settings.toml');
  writeFileSync(settings, `[provider_profiles.${provider}]
base_url = "http://127.0.0.1:${address.port}/${liveRepair ? 'v1' : 'api'}"
authentication = { primary = { source = "none" } }
num_ctx = 12288
[model_profiles.local]
provider_profile = "${provider}"
base_model = "${model}"
max_output_tokens = 1000
[roles]
build = "local"
`);
  const environment = Object.fromEntries(
    ['SystemRoot', 'PATH', 'LOCALAPPDATA', 'USERPROFILE', 'TEMP', 'TMP', 'APPDATA'].map(key => [key, process.env[key]]),
  );
  const executable = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'tirion', 'tirion.exe');
  return {
    async repair(id: string, source: string, recipe: Recipe) {
      if (!liveRepair) {
      const probe = await exec('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'],
        { windowsHide: true, timeout: 1_000 });
      const [used, total] = probe.stdout.trim().split(',').map(Number);
      const current = await fetch(ollama + '/api/ps', { signal: AbortSignal.timeout(3_000), redirect: 'error' });
      if (!current.ok) throw new Error('model_residency_unavailable');
      const { models } = await current.json() as { models: { name: string; size_vram: number; context_length: number }[] };
      const resident = models.find(item => item.name === model && item.context_length === 12288);
      const reservedMiB = Math.min(4_000, Math.max(0, (resident?.size_vram ?? 0) / (1024 * 1024)));
      gpuLayers = Number.isFinite(used) && Number.isFinite(total) &&
        total * 0.9 - used >= 4_000 - reservedMiB ? 20 : 0;
      }
      usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
      issue = id;
      log('repair.route', { issue: id, model, route: liveRepair ? 'local-llama-server' : gpuLayers ? 'local-gpu' : 'local-cpu' });
      const scratch = mkdtempSync(join(tmpdir(), 'nightshift-afk-fixture-'));
      writeFileSync(join(scratch, 'fixture.ts'), source);
      try {
        return await Sentry.startSpan({ name: 'execute_tool tirion_repair', op: 'gen_ai.execute_tool',
          attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'tirion_repair', 'night_shift.issue': id },
        }, async span => {
          parent = span;
          const result = await exec(executable, [
            '--prompt', repairPrompt() + `\nCurrent fixture (read_slice is still required):\n${source}`, '--deny-tool', 'shell', '--prompt-permission-mode', 'fail-on-ask',
            '--timeout', '330', '--format', 'result-json',
          ], {
            cwd: scratch, env: { ...environment, TIRION_OFFLINE: '1', TIRION_HOME: home, TIRION_SETTINGS_PATH: settings },
            timeout: 340_000, signal: stopSignal, windowsHide: true,
          }).catch((error: ExecFileException & { stdout?: string }) => {
            if (error.code === 1 && error.stdout) return { stdout: error.stdout };
            throw new Error('worker_missing_receipt');
          });
          const receipt = JSON.parse(result.stdout) as { session_id?: string; outcome?: { status?: string }; tools?: { successes?: number; errors?: number } };
          const status = receipt.outcome?.status;
          const files = readdirSync(scratch).sort().join(',');
          if ((status !== 'completed' && status !== 'incomplete') || !receipt.session_id?.match(/^sess_[a-z0-9]+$/i) ||
              !receipt.tools?.successes || files !== 'fixture.ts') {
            log('repair.receipt_rejected', { issue: id, workerStatus: status, sessionId: receipt.session_id, toolSuccesses: receipt.tools?.successes, toolErrors: receipt.tools?.errors, fileScopeOkay: files === 'fixture.ts' });
            throw new Error('worker_scope_or_receipt_rejected');
          }
          const written = readFileSync(join(scratch, 'fixture.ts'), 'utf8');
          let candidate: string;
          try {
            candidate = verifyRepair(source, written, recipe);
          } catch {
          log('repair.verifier_rejected', { issue: id, workerStatus: status, sessionId: receipt.session_id, fileChanged: source !== written });
          writeFileSync(join(root, `rejected-${id}-${receipt.session_id}.local.txt`), written);
            throw new Error('candidate_verifier_rejected');
          }
          const assertions = [
            "import assert from 'node:assert/strict';",
            "const { parsePendingCount } = await import('./fixture.ts');",
            "assert.equal(parsePendingCount(' 12 '), 12);",
            "assert.ok(Number.isNaN(parsePendingCount('')));",
            "assert.ok(Number.isNaN(parsePendingCount('invalid')));",
          ];
          await exec(process.execPath, ['--input-type=module', '-e', assertions.join('\n')], {
            cwd: scratch, env: environment, signal: stopSignal, timeout: 10_000, windowsHide: true,
          });
          log('repair.assertions_passed', { issue: id, count: 3 });
          return { candidate, sessionId: receipt.session_id, workerStatus: status, ...usage };
        });
      } finally {
        log('repair.usage', { issue: id, ...usage });
        for (const entry of readdirSync(scratch, { withFileTypes: true })) {
          if (entry.isFile() || entry.isSymbolicLink()) rmSync(join(scratch, entry.name));
        }
        if (!readdirSync(scratch).length) rmdirSync(scratch);
        parent = null;
        issue = '';
      }
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
