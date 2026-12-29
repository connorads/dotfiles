import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const CORE_DIR = join(import.meta.dirname, 'core');
const BUILTIN_SET = new Set(builtinModules.map((mod) => mod.replace(/^node:/, '')));

function collectNonTestCoreFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectNonTestCoreFiles(fullPath));
    } else if (
      entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      !/\.(?:test|spec)\.tsx?$/.test(entry.name)
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractImportSpecifiers(filePath: string): string[] {
  const sourceText = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const firstArg = node.arguments[0];
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequireCall) && firstArg !== undefined && ts.isStringLiteral(firstArg)) {
        specifiers.push(firstArg.text);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function isForbiddenCoreImport(specifier: string): boolean {
  if (specifier.startsWith('node:') || BUILTIN_SET.has(specifier)) {
    return true;
  }
  if (specifier === 'better-sqlite3' || specifier.startsWith('better-sqlite3/')) {
    return true;
  }
  if (specifier === '@get-bb/plugin-sdk' || specifier.startsWith('@get-bb/plugin-sdk/')) {
    return true;
  }
  if (/(?:^|\/)adapters(?:\/|$)/.test(specifier)) {
    return true;
  }
  if (/(?:^|\/)ui(?:\/|$)/.test(specifier)) {
    return true;
  }
  if (/(?:^|\/)server(?:\.[cm]?[jt]s)?$/.test(specifier)) {
    return true;
  }
  return false;
}

describe('architecture boundaries for src/core', () => {
  it('keeps src/core free of adapter, server, UI, Node built-in, SQLite, and SDK imports', () => {
    const coreFiles = collectNonTestCoreFiles(CORE_DIR);
    expect(coreFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of coreFiles) {
      const relPath = relative(import.meta.dirname, filePath);
      for (const specifier of extractImportSpecifiers(filePath)) {
        if (isForbiddenCoreImport(specifier)) {
          violations.push(`${relPath} imports forbidden module "${specifier}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
