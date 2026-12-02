import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import en from '../messages/en.json';
import fr from '../messages/fr.json';
import zh from '../messages/zh.json';

/**
 * VIL-823. Every text home and /pricing look up is there in all three languages. Read from
 * the code: that the three files have the same keys (known-locale.test.ts) does not say that
 * a new sentence was put into any of them.
 */
const SITE = process.cwd();

/** The site's own files a page is built from, the page included. */
function builtFrom(page: string): string[] {
  const found = new Set<string>();
  const visit = (file: string): void => {
    if (found.has(file)) return;
    found.add(file);
    for (const { fileName } of ts.preProcessFile(readFileSync(file, 'utf8')).importedFiles) {
      const base = fileName.startsWith('~/')
        ? join(SITE, fileName.slice(2))
        : fileName.startsWith('.')
          ? join(dirname(file), fileName)
          : null;
      if (base === null) continue;
      const target = ['.tsx', '.ts', '/index.ts', '/index.tsx', '']
        .map((ending) => `${base.replace(/\.js$/, '')}${ending}`)
        .find((path) => /\.tsx?$/.test(path) && existsSync(path));
      if (target) visit(target);
    }
  };
  visit(join(SITE, page));
  return [...found];
}

const TRANSLATORS = /^(getTranslator|useTranslations|getTranslations)$/;

/** The namespace of `getTranslator(locale, 'Pricing')`, `useTranslations('Header')`. */
function namespaceOf(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isAwaitExpression(node)) return namespaceOf(node.expression);
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return null;
  if (!TRANSLATORS.test(node.expression.text)) return null;
  const last = node.arguments.at(-1);
  return last && ts.isStringLiteralLike(last) ? last.text : null;
}

/** Every lookup written out in a file: English sentences, and `Namespace.key`. */
function lookups(file: string): { sentences: string[]; keys: string[] } {
  const text = readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const shortened = /const t = \(\w+: string\) => tx\(locale, \w+\)/.test(text);
  const sentences: string[] = [];
  const keys: string[] = [];
  const bound = new Map<ts.Node, Map<string, string>>();

  const blockOf = (node: ts.Node): ts.Node => {
    let at = node.parent;
    while (!ts.isBlock(at) && !ts.isSourceFile(at)) at = at.parent;
    return at;
  };
  const namespaceNamed = (name: string, from: ts.Node): string | null => {
    for (let at: ts.Node | undefined = from; at; at = at.parent) {
      const namespace = bound.get(at)?.get(name);
      if (namespace) return namespace;
    }
    return null;
  };
  const written = (node: ts.Node | undefined, keep: (value: string) => void): void => {
    if (!node) return;
    if (ts.isStringLiteralLike(node)) keep(node.text);
    else if (ts.isConditionalExpression(node)) {
      written(node.whenTrue, keep);
      written(node.whenFalse, keep);
    } else if (ts.isJsxExpression(node)) written(node.expression, keep);
  };
  const keepSentence = (value: string) => sentences.push(value);

  const bind = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const namespace = namespaceOf(node.initializer);
      if (namespace) {
        const block = blockOf(node);
        bound.set(block, (bound.get(block) ?? new Map()).set(node.name.text, namespace));
      }
    }
    ts.forEachChild(node, bind);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
          ? callee.expression.text
          : null;
      const namespace = namespaceOf(callee) ?? (name ? namespaceNamed(name, node) : null);
      if (namespace) written(node.arguments[0], (key) => keys.push(`${namespace}.${key}`));
      else if (name === 'tx') written(node.arguments[1], keepSentence);
      else if (shortened && name === 't') written(node.arguments[0], keepSentence);
    }
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText() === 'Phrase'
    ) {
      for (const attribute of node.attributes.properties) {
        if (!ts.isJsxAttribute(attribute)) continue;
        if (/^(sentence|phrase)$/.test(attribute.name.getText())) {
          written(attribute.initializer, keepSentence);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  bind(source);
  visit(source);
  return { sentences, keys };
}

function has(messages: object, key: string): boolean {
  let at: unknown = messages;
  for (const part of key.split('.')) at = (at as Record<string, unknown> | undefined)?.[part];
  return typeof at === 'string' && at !== '';
}

describe.each([
  { page: 'app/[locale]/page.tsx', atLeast: { sentences: 150, keys: 15 } },
  { page: 'app/[locale]/pricing/page.tsx', atLeast: { sentences: 50, keys: 15 } },
])('what $page looks up', ({ page, atLeast }) => {
  const asked = builtFrom(page).map((file) => ({ file: relative(SITE, file), ...lookups(file) }));

  it('is read from the files the page is built from', () => {
    expect(asked.map(({ file }) => file)).toEqual(
      expect.arrayContaining(['components/redesign/tx.tsx', 'components/promo/holiday-promo.tsx']),
    );
    expect(asked.flatMap(({ sentences }) => sentences).length).toBeGreaterThan(atLeast.sentences);
    expect(asked.flatMap(({ keys }) => keys).length).toBeGreaterThan(atLeast.keys);
  });

  it.each([
    ['en', en],
    ['fr', fr],
    ['zh', zh],
  ] as const)('is in %s', (language, messages) => {
    const missing = asked.flatMap(({ file, sentences, keys }) => [
      ...keys.filter((key) => !has(messages, key)).map((key) => ({ file, key })),
      ...(language === 'en'
        ? []
        : sentences
            .filter((sentence) => !(messages as { Rd: Record<string, string> }).Rd[sentence])
            .map((sentence) => ({ file, sentence }))),
    ]);
    expect(missing).toEqual([]);
  });
});
