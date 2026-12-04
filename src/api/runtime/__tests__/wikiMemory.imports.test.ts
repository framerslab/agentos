import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

function importedModules(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  return source.statements.flatMap((statement) => {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly && ts.isStringLiteral(statement.moduleSpecifier)) {
      return [statement.moduleSpecifier.text];
    }
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      return [statement.moduleSpecifier.text];
    }
    return [];
  });
}

function resolveSource(from: string, specifier: string): string | undefined {
  const path = resolve(dirname(from), specifier);
  const extension = extname(path);
  if (extension === '.js') {
    return [`${path.slice(0, -3)}.ts`, `${path.slice(0, -3)}.tsx`, path].find(existsSync);
  }
  return [`${path}.ts`, `${path}.tsx`, resolve(path, 'index.ts'), ...(extension ? [path] : [])].find(existsSync);
}

it('keeps file-system modules out of the wiki resolver’s static import graph', () => {
  const queue = [fileURLToPath(new URL('../wikiMemory.ts', import.meta.url))];
  const visited = new Set<string>();
  const unexpected: string[] = [];

  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const module of importedModules(file)) {
      if (/^(?:node:)?fs(?:\/promises)?$/.test(module) || /\/(?:wikiFolder|WikiMemoryStore)(?:\.js)?$/.test(module)) {
        unexpected.push(`${module} in ${file}`);
      }
      if (!module.startsWith('.')) continue;
      const imported = resolveSource(file, module);
      if (imported === undefined) unexpected.push(`unresolved ${module} in ${file}`);
      else queue.push(imported);
    }
  }

  expect(unexpected).toEqual([]);
});
