import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

type Finding = { kind: string; file: string; line: number; action: string };

export function scan(root: string, now = Date.now()): Finding[] {
  const findings: Finding[] = [];
  if (!lstatSync(root).isDirectory()) throw new Error('Expected a regular sample directory');

  function walk(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile() && ['.md', '.ts', '.js', '.json'].includes(extname(path))) {
        if (lstatSync(path).size <= 65_536) inspect(path);
      }
    }
  }

  function inspect(path: string) {
    const file = relative(root, path).split(sep).join('/');
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    let fenced = false;
    for (const [index, line] of lines.entries()) {
      if (extname(file) === '.md' && /^\s*(?:```|~~~)/.test(line)) {
        fenced = !fenced;
        continue;
      }
      if (fenced) continue;
      const add = (kind: string, action: string) => findings.push({ kind, action, file, line: index + 1 });
      const dated = /\b(TODO|FIXME)\s+(\d{4}-\d{2}-\d{2})\b/.exec(line);
      if (dated) {
        const date = new Date(dated[2]);
        if (now - date.getTime() > 90 * 86_400_000 && date.toISOString().slice(0, 10) === dated[2]) {
          add(dated[1].toLowerCase(), 'Confirm ownership and replace the stale marker with a tracked issue or resolved change.');
        }
      }
      if (/@outdated-dependency\b/.test(line)) {
        add('dependency', 'Check the adapter changelog and test the smallest compatible version bump.');
      }
      if (/@flaky\b/.test(line)) {
        add('flaky', 'Reproduce repeated failures, then isolate clock, seed or concurrency before changing assertions.');
      }
      if (extname(file) !== '.md') continue;
      for (const match of line.matchAll(/\[[^[\]\n]+\]\(([^\s[)#?]+)(?:[#?][^\s[)]*)?\)/g)) {
        const target = match[1];
        if (/^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(target)) continue;
        const destination = resolve(dirname(path), target);
        const inside = relative(root, destination);
        if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep) && !existsSync(destination)) {
          add('markdown-link', 'Update the link to the current guide or add the missing page.');
        }
      }
    }
  }

  walk(root);
  return findings;
}
