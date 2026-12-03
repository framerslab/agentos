import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const rawDrivers = /^(?:pg|better-sqlite3|sql\.js|@prisma\/client)(?:\/|$)/;
const fileWrites = /^(?:(?:writeFile|appendFile)(?:Sync)?|createWriteStream)$/;
const filesystemModules = /^(?:node:)?fs(?:\/promises)?$/;

// Remove the exception when the path moves onto the adapter.
const driverExceptions = new Set([
  'src/cognition/rag/migration/adapters/PostgresSourceAdapter.ts',
  'src/cognition/rag/migration/adapters/PostgresTargetAdapter.ts',
  'src/cognition/rag/migration/adapters/QdrantSourceAdapter.ts',
  'src/cognition/rag/migration/adapters/QdrantTargetAdapter.ts',
  'src/cognition/rag/migration/adapters/SqliteSourceAdapter.ts',
  'src/cognition/rag/migration/adapters/SqliteTargetAdapter.ts',
  'src/cognition/rag/migration/adapters/sidecarScopeIdForms.ts',
  'src/cognition/rag/setup/PostgresSetup.ts',
  'src/cognition/rag/vector_stores/PostgresVectorStore.ts',
]);

const fileWriteExceptions = new Set([
  // Persistent files still tracked by the storage audit.
  'src/api/runtime/usageLedger.ts',
  'src/cognition/memory/core/working/MarkdownWorkingMemory.ts',
  'src/cognition/memory/ingest/SessionSummarizer.ts',
  'src/cognition/rag/vector-search/HnswIndexSidecar.ts',
  'src/cognition/rag/vector_stores/HnswlibVectorStore.ts',
  'src/cognition/rag/vector_stores/InMemoryVectorStore.ts',
  'src/cognition/substrate/memory/wiki/WikiMemoryStore.ts',
  'src/core/llm/auth/FileTokenStore.ts',
  'src/io/channels/meetings/durableJson.ts',
  // Exported files, sandbox operations, and temporary files used by external tools.
  'src/cognition/emergent/SkillExporter.ts',
  'src/cognition/emergent/broker/dry-run.ts',
  'src/cognition/emergent/executor/guest-surface.ts',
  'src/cognition/memory/io/JsonExporter.ts',
  'src/cognition/memory/io/MarkdownExporter.ts',
  'src/cognition/memory/io/ingestion/DoclingLoader.ts',
  'src/cognition/rag/multimodal/MultimodalMemoryBridge.ts',
  'src/core/llm/providers/implementations/GeminiCLIBridge.ts',
  'src/core/utils/linkFreeWrite.ts',
  'src/io/media/video/VideoAnalyzer.ts',
  'src/safety/sandbox/executor/CodeSandbox.ts',
]);

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== '__tests__') yield* sourceFiles(path);
    if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)
      && !/\.(?:d|test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) yield path;
  }
}

function nameOf(node: ts.Node | undefined): string {
  if (node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) return node.text;
  return '';
}

function memberName(node: ts.Expression): string {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return ts.isIdentifier(node) ? node.text : '';
}

function loadedModule(node: ts.Expression | undefined): string {
  if (!node) return '';
  if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) {
    return loadedModule(node.expression);
  }
  if (ts.isCallExpression(node)
    && (node.expression.kind === ts.SyntaxKind.ImportKeyword || memberName(node.expression) === 'require')) {
    return nameOf(node.arguments[0]);
  }
  return '';
}

function violationsInSource(path: string, source: string): string[] {
  const violations: string[] = [];
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    let moduleName = '';
    let writeName = '';
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      moduleName = nameOf(node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      moduleName = nameOf(node.expression);
    } else if (ts.isCallExpression(node)) {
      moduleName = loadedModule(node);
      writeName = memberName(node.expression);
    } else if (ts.isImportSpecifier(node) && ts.isImportDeclaration(node.parent.parent.parent)
      && filesystemModules.test(nameOf(node.parent.parent.parent.moduleSpecifier))) {
      writeName = nameOf(node.propertyName ?? node.name);
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)
      && ts.isVariableDeclaration(node.parent.parent)
      && filesystemModules.test(loadedModule(node.parent.parent.initializer))) {
      writeName = nameOf(node.propertyName ?? node.name);
    }
    if (rawDrivers.test(moduleName) && !driverExceptions.has(path)) violations.push(`${path}: ${moduleName}`);
    if (fileWrites.test(writeName) && !fileWriteExceptions.has(path)) violations.push(`${path}: ${writeName}`);
    if ((ts.isIdentifier(node) && node.text === 'indexedDB')
      || (ts.isElementAccessExpression(node) && memberName(node) === 'indexedDB')) {
      violations.push(`${path}: indexedDB`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return violations;
}

it.each([
  ['require()', "const { writeFile: persist } = require('node:fs/promises'); persist('state.json', '{}');"],
  ['dynamic import', "const { writeFile: persist } = await import('node:fs/promises'); await persist('state.json', '{}');"],
])('reports aliased file writes destructured from %s', (_label, source) => {
  expect(violationsInSource('src/example.ts', source)).toEqual(['src/example.ts: writeFile']);
});

it('keeps new storage paths on the shared adapter', () => {
  const violations = [...sourceFiles('src')].flatMap((file) =>
    violationsInSource(file.split(/[/\\]/).join(posix.sep), readFileSync(file, 'utf8')),
  );
  expect([...new Set(violations)].sort()).toEqual([]);
});
