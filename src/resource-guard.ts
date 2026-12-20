import { execFile } from 'node:child_process';
import { cpus } from 'node:os';
import { promisify } from 'node:util';
import type { Log } from './telemetry.ts';

const gpuQuery = promisify(execFile);
const windowMs = 60_000;
type Interval = { start: number; end: number; values: Record<string, number> };

function cpuTimes() {
  return cpus().reduce(({ idle, total }, { times }) => ({
    idle: idle + times.idle,
    total: total + Object.values(times).reduce((sum, value) => sum + value, 0),
  }), { idle: 0, total: 0 });
}

export function guardResources(log: Log, stop: (reason: string) => void) {
  let previous: { time: number; idle: number; total: number } | undefined;
  let intervals: Interval[] = [];
  let busy = false;
  let disposed = false;
  let windowReported = false;
  let lastValid = performance.now();
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const { stdout } = await gpuQuery('nvidia-smi', [
        '--query-gpu=index,memory.used,memory.total,utilization.gpu',
        '--format=csv,noheader,nounits',
      ], { timeout: 850, windowsHide: true });
      if (disposed) return;
      const time = performance.now();
      const current = { time, ...cpuTimes() };
      const prior = previous;
      previous = current;
      if (!prior || time <= prior.time || time - prior.time > 2_000 || current.total <= prior.total) {
        intervals = [];
        return;
      }
      const values: Record<string, number> = {
        cpu: 100 * (1 - (current.idle - prior.idle) / (current.total - prior.total)),
      };
      for (const row of stdout.trim().split(/\r?\n/)) {
        const [index, used, total, compute] = row.split(',').map(value => value.trim() ? Number(value) : Number.NaN);
        if (!Number.isInteger(index) || !Number.isFinite(total) || total <= 0) throw new Error('Invalid GPU row');
        values[`gpu${index}.memory`] = used / total * 100;
        values[`gpu${index}.compute`] = compute;
      }
      if (Object.values(values).some(value => !Number.isFinite(value) || value < 0 || value > 100)) throw new Error('Invalid metric');
      lastValid = time;
      if (intervals.length && Object.keys(values).join() !== Object.keys(intervals[0].values).join()) intervals = [];
      intervals.push({ start: prior.time, end: time, values });
      const cutoff = time - windowMs;
      intervals = intervals.filter(interval => interval.end > cutoff);
      if (intervals[0].start > cutoff) return;
      const averages: Record<string, number> = {};
      for (const metric of Object.keys(values)) {
        const average = intervals.reduce((sum, interval) => sum + (interval.end - Math.max(cutoff, interval.start)) * interval.values[metric], 0) / windowMs;
        averages[metric] = average;
        if (average < 90) continue;
        log('resources.breach', { metric, average, peak: Math.max(...intervals.map(interval => interval.values[metric])), action: 'stop', restart: 'resume same run ID after headroom recovers' });
        stop('sustained_resource_breach');
        break;
      }
      if (!windowReported) {
        log('resources.first_complete_window', { seconds: windowMs / 1_000, averages });
        windowReported = true;
      }
    } catch {
      previous = undefined;
      intervals = [];
    } finally {
      busy = false;
      if (!disposed && performance.now() - lastValid > 10_000) {
        log('resources.telemetry_failed', { action: 'stop', restart: 'restore nvidia-smi and resume same run ID' });
        stop('resource_telemetry_failed');
      }
    }
  }, 1_000);
  return () => {
    disposed = true;
    clearInterval(timer);
  };
}
