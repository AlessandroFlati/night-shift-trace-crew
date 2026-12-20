import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  agentStep, defineWorkflow, inputStep, outputStep, tool, toolStep,
} from '@future-agi/omega-core';
import { scan } from './scanner.ts';
import { guardResources } from './resource-guard.ts';
import { flushTracing, initTracing, localModel, toolSpan, type Log } from './telemetry.ts';

type Checkpoint = NonNullable<Parameters<AgentWorkflowRunner['resume']>[2]>['checkpoint'];
type Finding = ReturnType<typeof scan>[number];

function atomicWrite(path: string, value: string) {
  writeFileSync(path + '.tmp', value, { encoding: 'utf8', flush: true });
  renameSync(path + '.tmp', path);
}

function renderReport(id: string, findings: Finding[], summary: string) {
  const rows = findings.map(({ kind, file, line, action }) => {
    const safeFile = file.replace(/[^\w./ -]/g, '?');
    const priority = /flaky|dependency/i.test(kind) ? 'P2' : 'P3';
    return `- **${priority} · ${kind}** — \`${safeFile}:${line}\`. ${action}`;
  });
  const safeSummary = summary.replace(/[<>\[\]`]/g, '');
  return [
    '# Morning report', '', `Run ${id} · ${new Date().toISOString()}`, '',
    '## Reporter summary', '', safeSummary, '',
    '## Findings and proposed changes', '', ...rows, ...(rows.length ? [] : ['No findings.']), '',
    '## Review before applying', '',
    '- Confirm the issue still reproduces and review each proposed edit.',
    '- Check test stability and dependency compatibility before merging changes.',
    '- Verify changed documentation links and commands on a clean checkout.', '',
  ].join('\n');
}

async function run(id: string, root: string, log: Log) {
  const reportPath = join(root, 'morning-report.md');
  if (existsSync(reportPath)) {
    log('run.already_complete', { runId: id });
    return;
  }
  const checkpointPath = join(root, 'checkpoint.json');
  const findingsPath = join(root, 'findings.json');
  const saved = existsSync(checkpointPath)
    ? JSON.parse(readFileSync(checkpointPath, 'utf8')) as { checkpoint: Checkpoint }
    : undefined;
  const model = localModel(process.env.OLLAMA_MODEL || 'qwen3:4b', Number(process.env.OLLAMA_PORT || 11434), id, log);
  const agents = [
    { id: 'scanner', name: 'Scanner', instructions: 'In the summary field, prioritize the given categories in two sentences under 60 words. Report observations and avoid guessing causes.', model: model.id, tools: [], maxOutputTokens: 240 },
    { id: 'reporter', name: 'Reporter', instructions: 'In the summary field, write a morning briefing under 60 words. Use the counts and triage. Suggest checks. Omit preamble, shell commands and claims of completed edits.', model: model.id, tools: [], maxOutputTokens: 240 },
  ];
  const tools = new ToolRegistry();
  tools.register(tool({
    name: 'scan_repository',
    description: 'Scan the bundled synthetic repository and record findings.',
    inputSchema: {},
    execute: () => toolSpan('scan_repository', log, () => {
      const findings = scan(join(import.meta.dirname, '..', 'sample'));
      atomicWrite(findingsPath, JSON.stringify(findings, null, 2));
      const counts: Record<string, number> = {};
      for (const finding of findings) counts[finding.kind] = (counts[finding.kind] ?? 0) + 1;
      return { digest: JSON.stringify(counts) };
    }),
  }));
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  const retry = { maxAttempts: 2, backoffMs: 1_000 };
  const workflow = defineWorkflow({
    id: 'night-shift-v1',
    name: 'Night Shift Trace Crew',
    steps: [
      inputStep(),
      toolStep('inspect', 'scan_repository'),
      agentStep('triage', agents[0], { input: 'Triage category counts: {{nodes.inspect.content.digest}}', retry }),
      agentStep('brief', agents[1], { input: 'Category counts: {{nodes.inspect.content.digest}}\nScanner triage: {{nodes.triage.content}}', retry }),
      outputStep('final', { inputFrom: 'nodes.brief.content' }),
    ],
  }).workflow;
  const runner = new AgentWorkflowRunner({
    runtime, agents,
    onEvent(event) {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
        const resumable = event.checkpoint.phase === 'after_superstep' && event.checkpoint.nextNodeIds.length > 0;
        if (resumable) atomicWrite(checkpointPath, JSON.stringify({ checkpoint: event.checkpoint }));
        log(resumable ? 'checkpoint.saved' : 'checkpoint.observed', {
          phase: event.checkpoint.phase,
          step: event.checkpoint.superstep,
          next: event.checkpoint.nextNodeIds,
        });
      } else {
        log(event.kind);
      }
    },
  });
  const input = { runId: id };
  log(saved ? 'run.resumed' : 'run.started', { runId: id, next: saved?.checkpoint?.nextNodeIds });
  const result = saved?.checkpoint
    ? await runner.resume(workflow, { input }, { checkpoint: saved.checkpoint })
    : await runner.run(workflow, { input });
  if (result.status !== 'succeeded') {
    log('run.failed', { runId: id, status: result.status });
    throw new Error(`Workflow ${result.status}`);
  }
  if (typeof result.output !== 'string') throw new Error('Expected a report summary');
  const findings = JSON.parse(readFileSync(findingsPath, 'utf8')) as Finding[];
  toolSpan('write_report', log, () => atomicWrite(reportPath, renderReport(id, findings, result.output as string)));
  log('run.completed', { runId: id, findings: findings.length });
}

async function main() {
  const [id, mode, ...extra] = process.argv.slice(2);
  if (!id || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) || (mode !== undefined && mode !== '--overnight') || extra.length) {
    throw new Error('Usage: npm start -- <run-id> [--overnight]');
  }
  const root = join(import.meta.dirname, '..', 'runs', id);
  mkdirSync(root, { recursive: true });
  const lock = new DatabaseSync(join(root, 'owner.sqlite'));
  const log: Log = (event, fields) => {
    appendFileSync(join(root, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
  };
  let stopGuard: (() => void) | undefined;
  try {
    lock.exec('BEGIN IMMEDIATE');
    if (process.env.SENTRY_DSN) initTracing(process.env.SENTRY_DSN);
    if (mode === '--overnight') {
      if (existsSync(join(root, 'morning-report.md'))) return;
      stopGuard = guardResources(log, reason => {
        log('overnight.stopped', { reason });
        // Each checkpoint is flushed before Omega advances to the next step.
        process.exit(1);
      });
      log('overnight.started', { intervalSeconds: 3_600, cycles: 7 });
      for (let hour = 0; hour <= 6; hour++) {
        const cycle = join(root, `hour-${hour}`);
        mkdirSync(cycle, { recursive: true });
        const cycleId = `${id}-${hour}`;
        const cycleLog: Log = (event, fields) => log(event, { ...fields, cycle: hour });
        const report = join(cycle, 'morning-report.md');
        if (existsSync(report)) continue;
        if (hour && !existsSync(join(cycle, 'checkpoint.json'))) {
          await delay(3_600_000);
          const previous = join(root, `hour-${hour - 1}`);
          const findings = toolSpan('check_for_changes', cycleLog, () => JSON.stringify(scan(join(import.meta.dirname, '..', 'sample')), null, 2));
          if (findings === readFileSync(join(previous, 'findings.json'), 'utf8')) {
            atomicWrite(join(cycle, 'findings.json'), findings);
            atomicWrite(report, readFileSync(join(previous, 'morning-report.md'), 'utf8'));
            cycleLog('run.unchanged', { runId: cycleId, modelCalls: 0 });
            if (process.env.SENTRY_DSN) cycleLog('sentry.flush', { drained: await flushTracing() });
            continue;
          }
        }
        await run(cycleId, cycle, cycleLog);
        if (process.env.SENTRY_DSN) log('sentry.flush', { drained: await flushTracing(), cycle: hour });
      }
      const report = readFileSync(join(root, 'hour-6', 'morning-report.md'), 'utf8');
      atomicWrite(join(root, 'morning-report.md'), report + `\n## Overnight monitoring\n\nSeven passes completed by ${new Date().toISOString()}. See events.jsonl for scan times and unchanged passes.\n`);
      log('overnight.completed');
    } else {
      await run(id, root, log);
    }
  } finally {
    stopGuard?.();
    if (process.env.SENTRY_DSN) log('sentry.flush', { drained: await flushTracing() });
    lock.close();
  }
}

main().catch(error => {
  // Keep the terminal useful without logging provider bodies or filesystem paths.
  console.error(error instanceof Error && /^Usage:/.test(error.message) ? error.message : 'Run failed. Check events.jsonl in the run directory.');
  process.exitCode = 1;
});
