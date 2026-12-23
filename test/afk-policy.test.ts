import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { baseline, inject, manifest } from '../src/afk-fixtures.ts';
import { detectRecipe, repairPrompt, verifyRepair } from '../src/afk-policy.ts';

test('repair policy accepts one exact synthetic fixture and verifies the sole allowed edit', () => {
  const repaired = baseline.replace(': NaN;', ': Number.NaN;');
  assert.equal(detectRecipe(baseline), 's7773-sentinel');
  assert.equal(detectRecipe(baseline.replace(/\n/g, '\r\n')), 's7773-sentinel');
  assert.equal(detectRecipe(repaired), undefined);
  assert.equal(detectRecipe(baseline.replace(': NaN;', ': 0;')), undefined);
  assert.equal(verifyRepair(baseline, repaired.slice(0, -1), 's7773-sentinel'), repaired);
  assert.throws(() => verifyRepair(baseline, repaired + 'extra', 's7773-sentinel'));
  assert.throws(() => verifyRepair(baseline, baseline, 's7773-sentinel'));
  assert.ok(!repairPrompt().includes('Number.NaN'));
});

test('frozen schedule leaves time for validation and includes a duplicate', () => {
  assert.equal(manifest.length, 5);
  assert.equal(new Set(manifest.map(item => item.id)).size, 4);
  assert.ok(manifest.every((item, index) => item.secondsAfterStart > (manifest[index - 1]?.secondsAfterStart ?? 0)));
  assert.ok(manifest.at(-1)!.secondsAfterStart < 21_600 - 1_800);
});

test('live injection writes exactly one selected arrival, even for a repeated schedule ID', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'night-shift-live-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const inbox = join(root, 'inbox');
  await mkdir(inbox);
  await inject(root, true, 'sentinel-01');
  assert.deepEqual(await readdir(inbox), ['sentinel-01']);
  const ledger = (await readFile(join(root, 'injector.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(ledger.length, 1);
  assert.equal(JSON.parse(ledger[0]).duplicate, false);
  assert.equal(await readFile(join(inbox, 'sentinel-01', 'fixture.ts'), 'utf8'), baseline);
});
