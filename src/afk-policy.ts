import { baseline } from './afk-fixtures.ts';

export type Recipe = 's7773-sentinel';

export function detectRecipe(source: string): Recipe | undefined {
  return source.replace(/\r\n/g, '\n') === baseline ? 's7773-sentinel' : undefined;
}

export function verifyRepair(source: string, candidate: string, recipe: Recipe): string {
  const lf = candidate.replace(/\r\n/g, '\n');
  const expected = baseline.replace(': NaN;', ': Number.NaN;');
  if (detectRecipe(source) !== recipe || (lf !== expected && lf + '\n' !== expected)) {
    throw new Error('Candidate differs from the allowed repair');
  }
  return expected;
}

export function repairPrompt(): string {
  return 'Apply Sonar rule S7773 to fixture.ts. Preserve NaN behavior for blank and invalid input, and keep normal number parsing. Use the built-in Number namespace\'s static property for the NaN sentinel, never zero or null. First call read_slice on fixture.ts. Then use write_file to edit only fixture.ts, leaving everything else unchanged. No shell.';
}
