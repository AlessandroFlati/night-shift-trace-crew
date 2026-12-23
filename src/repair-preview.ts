import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  defineWorkflow, inputStep, outputStep, tool, toolStep,
} from '@future-agi/omega-core';
import { repairFixture } from './tirion-repair-worker.ts';

const project = 'AlessandroFlati_night-shift-trace-crew';
const fixture = 'sample/remediation-fixture.ts';
const rule = 'typescript:S7773';
const exec = promisify(execFile);

type Issue = { key: string; component: string; rule: string; status: string; severity: string; type: string };

async function findEligibleIssue(pullRequest: string): Promise<Issue> {
  const url = new URL('https://sonarcloud.io/api/issues/search');
  url.search = new URLSearchParams({ componentKeys: project, pullRequest, resolved: 'false' }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!response.ok) throw new Error('SonarQube issue lookup failed');
  const body = await response.json() as { total: number; issues: Issue[] };
  const [issue] = body.issues;
  if (body.total !== 1 || !issue || !/^[\w-]+$/.test(issue.key) ||
      issue.component !== `${project}:${fixture}` || issue.rule !== rule ||
      issue.status !== 'OPEN' || issue.severity !== 'MINOR' || issue.type !== 'CODE_SMELL') {
    throw new Error('Expected exactly one open SonarQube fixture issue eligible for repair');
  }
  return issue;
}

async function verifyCandidate(file: string) {
  const test = [
    "import assert from 'node:assert/strict';",
    'const { parsePendingCount } = await import(process.argv[1]);',
    "assert.equal(parsePendingCount(' 12 '), 12);",
    "assert.ok(Number.isNaN(parsePendingCount('')));",
    "assert.ok(Number.isNaN(parsePendingCount('invalid')));",
  ].join('\n');
  await exec(process.execPath, ['--input-type=module', '-e', test, './candidate.ts'], {
    cwd: file, timeout: 10_000, windowsHide: true,
  });
}

async function main() {
  const [pr, ...extra] = process.argv.slice(2);
  if (!pr || !/^[1-9]\d{0,6}$/.test(pr) || extra.length) {
    throw new Error('Usage: node src/repair-preview.ts <Sonar pull-request number>');
  }
  const repo = join(import.meta.dirname, '..');
  const runs = join(repo, 'runs');
  mkdirSync(runs, { recursive: true });
  const run = mkdtempSync(join(runs, `repair-preview-pr-${pr}-`));
  const log = (event: string, fields = {}) => {
    appendFileSync(join(run, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
  };
  let eligible: Issue | undefined;
  let repair: Awaited<ReturnType<typeof repairFixture>> | undefined;
  const tools = new ToolRegistry();
  tools.register(tool({
    name: 'read_sonar_issue', description: 'Read the one allowlisted issue on the sample pull request.',
    inputSchema: {},
    execute: async () => {
      eligible = await findEligibleIssue(pr);
      log('sonar.issue.accepted', { issue: eligible.key, rule, severity: eligible.severity });
      return { issue: eligible.key };
    },
  }));
  tools.register(tool({
    name: 'delegate_to_tirion', description: 'Ask local Tirion to patch a temporary fixture copy.',
    inputSchema: { issue: 'string' },
    execute: async ({ issue }) => {
      if (!eligible || issue !== eligible.key) throw new Error('Missing matching Sonar issue');
      log('tirion.started', { issue });
      repair = await repairFixture(readFileSync(join(repo, fixture), 'utf8'));
      if (!/^sess_[a-z0-9]+$/i.test(repair.sessionId)) throw new Error('Invalid Tirion session ID');
      log('tirion.candidate.accepted', { issue, session: repair.sessionId, workerStatus: repair.workerStatus });
      return { issue };
    },
  }));
  tools.register(tool({
    name: 'validate_candidate', description: 'Run fixture assertions and write the review receipt.',
    inputSchema: { issue: 'string' },
    execute: async ({ issue }) => {
      if (!eligible || issue !== eligible.key || !repair) throw new Error('Missing matching Tirion candidate');
      const staging = mkdtempSync(join(run, 'validation-'));
      writeFileSync(join(staging, 'candidate.ts'), repair.candidate, { flag: 'wx' });
      await verifyCandidate(staging);
      writeFileSync(join(run, 'candidate.ts'), repair.candidate, { flag: 'wx' });
      const receipt = { issue, rule, tirionSession: repair.sessionId, workerStatus: repair.workerStatus, assertionsPassed: 3, state: 'ready_for_human_review', sonarReanalysis: 'pending' };
      writeFileSync(join(run, 'receipt.json'), JSON.stringify(receipt, null, 2), { flag: 'wx' });
      log('candidate.verified', receipt);
      return receipt;
    },
  }));
  const workflow = defineWorkflow({
    id: 'sonar-repair-preview',
    name: 'Sonar-guided repair preview',
    steps: [
      inputStep(),
      toolStep('inspect', 'read_sonar_issue'),
      toolStep('repair', 'delegate_to_tirion', { arguments: { issue: '{{nodes.inspect.content.issue}}' } }),
      toolStep('verify', 'validate_candidate', { arguments: { issue: '{{nodes.repair.content.issue}}' } }),
      outputStep('final', { inputFrom: 'nodes.verify.content' }),
    ],
  }).workflow;
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
    onEvent(event) {
      log(event.kind, event.kind === 'workflow.checkpointed' ? { step: event.checkpoint?.superstep } : {});
    },
  });
  if ((await runner.run(workflow, { input: { pr } })).status !== 'succeeded') {
    throw new Error('Repair preview stopped. See the run events for the last completed step.');
  }
  console.log(`Three fixture checks passed. Candidate awaits human review and SonarQube reanalysis in runs/${run.split(/[\\/]/).at(-1)}.`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Repair preview failed');
  process.exitCode = 1;
});
