import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');

/**
 * Vercel installs this repository with pnpm and `--frozen-lockfile`, so a
 * dependency declared in package.json but missing from pnpm-lock.yaml fails the
 * deploy even when every test is green. That is exactly how #154 broke the
 * build while package-lock.json was the only lockfile updated.
 */
function importerSpecifiers(source: string): Map<string, string> {
  const start = source.indexOf('\n  .:\n');
  if (start === -1) throw new Error('pnpm-lock.yaml has no root importer');

  const rest = source.slice(start + '\n  .:\n'.length);
  const end = rest.indexOf('\npackages:');
  const block = end === -1 ? rest : rest.slice(0, end);

  const specifiers = new Map<string, string>();
  const lines = block.split('\n');
  let currentName: string | null = null;

  for (const line of lines) {
    // pnpm 10 nests the specifier under the package name:
    //   '@ai-sdk/anthropic':
    //     specifier: ^3.0.1
    const name = line.match(/^ {6}'?([^':]+)'?:$/);
    if (name) {
      currentName = name[1];
      continue;
    }

    const spec = line.match(/^ {8}specifier: (.+)$/);
    if (spec && currentName) {
      specifiers.set(currentName, spec[1].trim().replace(/^'|'$/g, ''));
      currentName = null;
    }
  }

  return specifiers;
}

describe('pnpm lockfile consistency (the deploy gate)', () => {
  const declared = {
    ...pkg.dependencies,
    ...pkg.devDependencies,
  };
  const locked = importerSpecifiers(lock);

  it('declares every root dependency in the pnpm importer', () => {
    const missing = Object.keys(declared).filter((name) => !locked.has(name));

    expect(missing).toEqual([]);
  });

  it('keeps the same specifier for every root dependency', () => {
    const mismatched = Object.entries(declared)
      .filter(([name, spec]) => locked.has(name) && locked.get(name) !== spec)
      .map(
        ([name, spec]) =>
          `${name}: package.json ${spec} vs lock ${locked.get(name)}`
      );

    expect(mismatched).toEqual([]);
  });

  it('does not lock a dependency that the root no longer declares', () => {
    const extra = [...locked.keys()].filter((name) => !(name in declared));

    expect(extra).toEqual([]);
  });
});
