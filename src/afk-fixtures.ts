import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const baseline = "export function parsePendingCount(value: string): number {\n  return value.trim() ? Number(value) : NaN;\n}\n";

const arrivals = [
  { id: 'sentinel-01', at: 1_800, output: baseline },
  { id: 'sentinel-02', at: 7_200, output: baseline },
  { id: 'sentinel-01', at: 10_800, output: baseline },
  { id: 'ambiguous-01', at: 14_400, output: baseline.replace(': NaN;', ': 0;') },
  { id: 'sentinel-03', at: 16_200, output: baseline },
] as const;

export const manifest = arrivals.map(({ id, at }) => ({ id, secondsAfterStart: at }));

export async function inject(root: string, rehearsal: boolean, selected?: string) {
  const inbox = join(root, 'inbox');
  const ledger = join(root, 'injector.jsonl');
  const start = performance.now();
  for (const [index, item] of arrivals.entries()) {
    if (selected && item.id !== selected) continue;
    const offset = selected ? 0 : rehearsal ? 2 + index * 3 : item.at;
    await delay(Math.max(0, offset * 1_000 - (performance.now() - start)));
    const target = join(inbox, item.id);
    const duplicate = existsSync(target);
    const at = new Date().toISOString();
    if (!duplicate) {
      const staging = join(inbox, `.${item.id}.staging`);
      mkdirSync(staging);
      writeFileSync(join(staging, 'fixture.ts'), item.output, { flush: true });
      writeFileSync(join(staging, 'arrival.json'), JSON.stringify({ id: item.id, at }), { flush: true });
      renameSync(staging, target);
    }
    appendFileSync(ledger, JSON.stringify({ id: item.id, at, duplicate }) + '\n');
    if (selected) break;
  }
}

if (process.argv[2] === '--inject') {
  await inject(process.argv[3], process.argv[4] === 'rehearsal', process.argv[5]);
}
