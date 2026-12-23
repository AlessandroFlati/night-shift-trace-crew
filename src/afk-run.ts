import { fork, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  defineWorkflow, inputStep, outputStep, tool, toolStep,
} from '@future-agi/omega-core';
import { baseline, manifest } from './afk-fixtures.ts';
import { detectRecipe, verifyRepair, type Recipe } from './afk-policy.ts';
import { guardResources } from './resource-guard.ts';
import { makeTirion } from './afk-tirion.ts';
import { agentSpan, flushTracing, initTracing, toolSpan, type Log } from './telemetry.ts';

type Usage = { requests: number; inputTokens: number; outputTokens: number };
type Entry = {
  issue: string;
  arrivalAt: string;
  detectedAt: string;
  recipe?: Recipe;
  attempts: number;
  status: 'detected' | 'attempting' | 'validated' | 'applied' | 'refused' | 'failed';
  sourceSha?: string;
  candidate?: string;
  sessionId?: string;
  usage?: Usage;
  finishedAt?: string;
  reason?: string;
};

const durationMs = 21_600_000;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const now = () => new Date().toISOString();

function atomic(path: string, value: string) {
  writeFileSync(path + '.tmp', value, { encoding: 'utf8', flush: true });
  renameSync(path + '.tmp', path);
}

function environment() {
  return Object.fromEntries(['PATH', 'SystemRoot', 'LOCALAPPDATA', 'USERPROFILE', 'APPDATA', 'TEMP', 'TMP']
    .map(key => [key, process.env[key]]));
}

async function main() {
  const [id, mode, option, ...extra] = process.argv.slice(2);
  const live = mode === '--live';
  const rehearsal = mode === '--rehearsal' || live;
  const liveAction = live && option === 'repair' && extra.length === 1 ? extra[0] : undefined;
  const resumeLive = liveAction === '--resume-validated';
  const pause = (mode === '--rehearsal' && option === '--hold-after-validation') || liveAction === '--hold-after-validation';
  const selected = live ? (option === 'repair' ? 'sentinel-01' : option === 'review' ? 'ambiguous-01' : undefined) : undefined;
  const allowedIds = new Set(selected ? [selected] : manifest.map(item => item.id));
  if (!id || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) || (extra.length && !resumeLive && liveAction !== '--hold-after-validation') ||
      (mode !== undefined && !rehearsal) || (live ? !selected : option !== undefined && !pause)) {
    console.error('Usage: node src/afk-run.ts <id> [--live repair|review | --rehearsal [--hold-after-validation]]');
    process.exitCode = 1;
    return;
  }
  const root = join(import.meta.dirname, '..', 'runs', id);
  const inbox = join(root, 'inbox');
  const stateDir = join(root, 'state');
  const journal = join(root, 'events.jsonl');
  const already = existsSync(root);
  if (already && ((live && !resumeLive) || !rehearsal || existsSync(join(root, 'completion.json')))) throw new Error('Run ID already used');
  if (resumeLive) {
    const saved = JSON.parse(readFileSync(join(stateDir, 'sentinel-01.json'), 'utf8')) as Entry;
    const prior = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
    if (!prior.live || !prior.hold || saved.issue !== 'sentinel-01' || saved.status !== 'validated') throw new Error('invalid_resume_checkpoint');
    try {
      process.kill(prior.pid, 0);
      throw new Error('checkpoint_owner_active');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    writeFileSync(join(root, 'resume.claim'), now(), { flag: 'wx' });
  }
  mkdirSync(inbox, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const log: Log = (event, fields) => {
    const at = now();
    appendFileSync(journal, JSON.stringify({ at, event, ...fields }) + '\n');
    if (live && (event.startsWith('issue.') || event.startsWith('repair.') || event === 'afk.started')) {
      console.log([at, event, fields?.issue, fields?.reason, fields?.route].filter(Boolean).join(' '));
    }
  };
  const state = new Map<string, Entry>();
  const controller = new AbortController();
  const startedAt = now();
  const started = performance.now();
  let injector: ChildProcess | undefined;
  let injectorExit: number | null | undefined;
  let relay: Awaited<ReturnType<typeof makeTirion>> | undefined;
  let polls = 0;
  let unchangedPolls = 0;
  let terminal = 'failed';
  let stopReason: string | undefined;
  let flushFailures = 0;
  const tracing = !rehearsal && Boolean(process.env.SENTRY_DSN);
  const stop = (reason: string) => {
    stopReason ??= reason;
    controller.abort();
  };
  const stopGuard = guardResources(log, stop);
  const deadline = setTimeout(() => stop('hard_deadline'), rehearsal ? 550_000 : durationMs + 420_000);
  const save = (entry: Entry) => {
    atomic(join(stateDir, `${entry.issue}.json`), JSON.stringify(entry, null, 2));
    state.set(entry.issue, entry);
    log('issue.' + entry.status, { issue: entry.issue, recipe: entry.recipe, attempts: entry.attempts, reason: entry.reason, sessionId: entry.sessionId });
  };
  for (const id of allowedIds) {
    const path = join(stateDir, id + '.json');
    if (existsSync(path)) state.set(id, JSON.parse(readFileSync(path, 'utf8')) as Entry);
  }
  try {
    if (tracing) initTracing(process.env.SENTRY_DSN!);
    if (!resumeLive) relay = await makeTirion(root, log, controller.signal, live && selected === 'sentinel-01');
    if (!already) atomic(join(root, 'manifest.json'), JSON.stringify({ rehearsal, live, hold: pause, pid: process.pid, startedAt, revision: process.env.AFK_REVISION ?? 'local-rehearsal', schedule: selected ? [{ id: selected, secondsAfterStart: 0 }] : manifest,
      thresholds: { maxAttempts: 5, maxAttemptsPerIssue: 2, eligible: ['s7773-sentinel'] }, tracing }, null, 2));
    log(already ? 'afk.resumed' : 'afk.started', { rehearsal, tracing, revision: process.env.AFK_REVISION ?? 'local-rehearsal' });
    if (!already) {
      injector = fork(join(import.meta.dirname, 'afk-fixtures.ts'), ['--inject', root, rehearsal ? 'rehearsal' : 'full', ...(selected ? [selected] : [])],
        { env: environment(), windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      injector.once('exit', code => {
        injectorExit = code;
        if (code !== 0 && !controller.signal.aborted) stop('injector_failed');
      });
      injector.once('error', () => stop('injector_failed'));
    }

    async function processIssue(issue: string, path: string) {
      const current = readFileSync(path, 'utf8');
      let entry = state.get(issue);
      if (!entry) {
        const arrival = JSON.parse(readFileSync(join(inbox, issue, 'arrival.json'), 'utf8')) as { id: string; at: string };
        if (arrival.id !== issue || !Number.isFinite(Date.parse(arrival.at))) throw new Error('invalid_arrival_receipt');
        const recipe = toolSpan('detect_fixture_issue', log, () => detectRecipe(current));
        entry = { issue, recipe, sourceSha: digest(current), arrivalAt: arrival.at, detectedAt: now(), attempts: 0,
          status: recipe ? 'detected' : 'refused', reason: recipe ? undefined : 'outside_exact_recipe_allowlist' };
        save(entry);
      }
      if (entry.status === 'applied' || entry.status === 'refused' || entry.status === 'failed') return false;
      if (!entry.recipe) throw new Error('missing_recipe');
      const recipe = entry.recipe;
      if (entry.status !== 'validated') {
        if (digest(current) !== entry.sourceSha) throw new Error('fixture_changed_after_detection');
        if (entry.attempts >= 2 || [...state.values()].reduce((sum, item) => sum + item.attempts, 0) >= 5) {
          save({ ...entry, status: 'failed', reason: 'finite_repair_budget_exhausted', finishedAt: now() });
          return true;
        }
        entry = { ...entry, status: 'attempting', attempts: entry.attempts + 1 };
        save(entry);
        const tools = new ToolRegistry();
        tools.register(tool({
          name: 'delegate_to_tirion', description: 'Delegate the approved isolated fixture to Tirion.',
          inputSchema: {},
          execute: async () => relay!.repair(issue, current, recipe),
        }));
        const workflow = defineWorkflow({
          id: 'afk-fixture-repair', name: 'AFK fixture repair',
          steps: [inputStep(), toolStep('repair', 'delegate_to_tirion'), outputStep('candidate', { inputFrom: 'nodes.repair.content' })],
        }).workflow;
        const runner = new AgentWorkflowRunner({
          runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
          onEvent(event) { log(event.kind, { issue, step: event.kind === 'workflow.checkpointed' ? event.checkpoint?.superstep : undefined }); },
        });
        const result = await agentSpan('Tirion repair', id, () => runner.run(workflow, { input: { issue, recipe } }));
        if (controller.signal.aborted) return true;
        if (result.status !== 'succeeded') {
          if (entry.attempts >= 2) save({ ...entry, status: 'failed', reason: 'tirion_or_validation_failed', finishedAt: now() });
          else save({ ...entry, status: 'detected', reason: 'retry_after_rejected_candidate' });
          return true;
        }
        const out = result.output as { candidate: string; sessionId: string } & Usage;
        const candidate = toolSpan('verify_fixture_candidate', log, () => verifyRepair(current, out.candidate, recipe));
        entry = { ...entry, status: 'validated', candidate, sessionId: out.sessionId, reason: undefined,
          usage: { requests: out.requests, inputTokens: out.inputTokens, outputTokens: out.outputTokens } };
        save(entry);
        if (pause) {
          log('afk.awaiting_restart', { issue });
          if (live) {
            await delay(240_000, undefined, { signal: controller.signal });
            stop('checkpoint_hold_expired');
          } else await delay(240_000, undefined, { signal: controller.signal });
        }
      }
      if (controller.signal.aborted) return true;
      const observed = readFileSync(path, 'utf8');
      if (observed !== entry.candidate) {
        if (digest(observed) !== entry.sourceSha || !entry.candidate) throw new Error('candidate_precondition_failed');
        atomic(path, entry.candidate);
      }
      save({ ...entry, status: 'applied', finishedAt: now() });
      if (tracing && !await flushTracing().catch(() => false)) flushFailures++;
      return true;
    }

    let nextReceipt = 0;
    const limit = rehearsal ? 520_000 : durationMs;
    while (!controller.signal.aborted && performance.now() - started < limit) {
      polls++;
      let changed = false;
      for (const directory of readdirSync(inbox, { withFileTypes: true })) {
        if (controller.signal.aborted) break;
        if (!directory.isDirectory() || !allowedIds.has(directory.name)) continue;
        if (await processIssue(directory.name, join(inbox, directory.name, 'fixture.ts'))) changed = true;
      }
      if (!changed) unchangedPolls++;
      if (performance.now() - started >= nextReceipt) {
        log('afk.status', { polls, unchangedPolls, applied: [...state.values()].filter(item => item.status === 'applied').length });
        nextReceipt += rehearsal ? 15_000 : 1_800_000;
      }
      if (rehearsal && state.size === allowedIds.size &&
          [...state.values()].every(item => ['applied', 'refused', 'failed'].includes(item.status))) break;
      if (performance.now() - started < limit) await delay(rehearsal ? 500 : 15_000, undefined, { signal: controller.signal });
    }
    if (!controller.signal.aborted) {
      const elapsedMs = performance.now() - started;
      if (selected) {
        const expected = selected === 'ambiguous-01' ? 'refused' : 'applied';
        terminal = state.get(selected)?.status === expected ? 'live_complete' : 'live_failed';
      } else {
        terminal = rehearsal ? 'rehearsal_complete' : elapsedMs >= durationMs && injectorExit === 0 ? 'completed' : 'incomplete';
      }
    }
  } catch (error) {
    stopReason ??= error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'runner_failed';
  } finally {
    clearTimeout(deadline);
    stopGuard();
    injector?.kill();
    relay?.close();
    if (tracing && !await flushTracing().catch(() => false)) flushFailures++;
    const finishedAt = now();
    const elapsedMs = performance.now() - started;
    const attempts = [...state.values()].reduce((sum, item) => sum + item.attempts, 0);
    const injectionPath = join(root, 'injector.jsonl');
    const arrivals = existsSync(injectionPath)
      ? readFileSync(injectionPath, 'utf8').trim().split('\n').filter(Boolean)
        .map(line => JSON.parse(line) as { id: string; at: string; duplicate: boolean })
      : [];
    const duplicates = arrivals.filter(entry => entry.duplicate).length;
    const summary = { id, startedAt, finishedAt, elapsedMs, status: terminal, stopReason, live,
      rehearsal, tracing, flushFailures, injectorExit, polls, unchangedPolls, attempts, arrivals, duplicates,
      issues: [...state.values()].map(({ candidate, ...entry }) => entry) };
    const rows = summary.issues.map(entry => {
      const detection = ((Date.parse(entry.detectedAt) - Date.parse(entry.arrivalAt)) / 1_000).toFixed(2);
      const tokens = entry.usage ? `${entry.usage.inputTokens}/${entry.usage.outputTokens}` : 'None recorded';
      return `| ${entry.issue} | ${entry.arrivalAt} | ${detection} s | ${entry.recipe ?? 'Out of policy'} | ${entry.status} | ${entry.attempts} | ${tokens} | ${entry.reason ?? '—'} |`;
    });
    atomic(join(root, 'morning-report.md'), ['# AFK morning handover', '',
      `Status: **${terminal}**. UTC start ${startedAt}, finish ${finishedAt}.`,
      `Elapsed: ${(elapsedMs / 1_000).toFixed(3)} seconds. ${unchangedPolls} no-change polls, ${attempts} attempted repairs.`, '',
      `Arrivals: ${arrivals.length} scheduled events, including ${duplicates} duplicate arrivals.`, '',
      'Fixture arrivals were scheduled before launch. Changes apply only to the disposable checkout. SonarCloud has not analysed this local worktree.', '',
      '| Issue | Injected UTC | Detection delay | Recipe | Outcome | Attempts | Input/output tokens | Follow-up |',
      '|---|---|---|---|---|---:|---|---|', ...rows, '',
      'See the injector ledger, worker events, state receipts and completion JSON for the underlying evidence.', '',
    ].join('\n'));
    atomic(join(root, 'completion.json'), JSON.stringify(summary, null, 2));
    log('afk.' + terminal, { elapsedMs, stopReason, attempts });
    if (live) {
      console.log(stopReason ? `Run status: ${terminal} (${stopReason})` : `Run status: ${terminal}`);
      for (const entry of state.values()) {
        console.log(`${entry.issue}: ${entry.status} (${entry.attempts} attempts)`);
        if (entry.status !== 'applied' || !entry.candidate) continue;
        const after = entry.candidate.split('\n');
        baseline.split('\n').forEach((line, index) => {
          if (line !== after[index]) console.log(`- ${line}\n+ ${after[index]}`);
        });
      }
      console.log(`Run artifacts: runs/${id}/`);
    }
    process.exitCode = ['completed', 'rehearsal_complete', 'live_complete'].includes(terminal) ? 0 : 1;
  }
}

main().catch(() => {
  console.error('AFK runner refused startup. Check run ID and local worktree.');
  process.exitCode = 1;
});
