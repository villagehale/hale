import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path/posix';
import ts from 'typescript';

/**
 * Follows a value back to where it was made, across files, in the syntax tree only.
 * Used by recipient-door.test.ts. It answers with where the value came from, or with a
 * place it could not follow. It never answers "nothing" for a form it does not know.
 */

export type SourceTree = ReadonlyMap<string, ts.SourceFile>;

const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo']);
const SOURCE = /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx)$/;
/** Tests, and what only tests load. recipient-door.test.ts checks that nothing else loads it. */
export const NOT_PRODUCTION =
  /\.test\.|\.d\.ts$|\.fixture\.ts$|^apps\/web\/lib\/testing\/|\/__journey__\/|^apps\/web\/vitest\./;

/** What `@hale/x/y` names, from each package's own `exports`. */
const WORKSPACE = new Map<string, string>();

function readExports(root: string, dir: string): void {
  const { name, exports } = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as {
    name: string;
    exports?: Record<string, string | { default: string }>;
  };
  for (const [sub, target] of Object.entries(exports ?? {})) {
    const to = typeof target === 'string' ? target : target.default;
    const source = to.replace('./dist/', './src/').replace(/\.js$/, '.ts');
    WORKSPACE.set(normalize(join(name, sub)), normalize(join(dir, source)));
  }
}

export function readSources(root: string, dirs: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(rel);
      } else if (entry.isFile() && SOURCE.test(rel) && !NOT_PRODUCTION.test(rel)) {
        out.set(rel, readFileSync(join(root, rel), 'utf8'));
      }
    }
  };
  for (const dir of dirs) walk(dir);
  readExports(root, 'apps/worker');
  for (const pkg of readdirSync(join(root, 'packages'))) readExports(root, `packages/${pkg}`);
  return out;
}

export function parseSource(rel: string, text: string): ts.SourceFile {
  const file = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const errors = (file as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  if (errors.length > 0) {
    throw new Error(
      `${rel} does not parse: ${ts.flattenDiagnosticMessageText(errors[0]?.messageText, ' ')}`,
    );
  }
  return file;
}

type Call = {
  call: ts.CallExpression;
  ctx: Frame | null;
  /** The call is `.catch(fn)`: the function is handed what was thrown. */
  refused?: true;
};
type Step = string | Call;
type Path = readonly Step[];
/** One call the walk went into: which function, from which call. */
type Frame = { id: number; fn: ts.Node; from: Call; outer: Frame | null; depth: number };

/** Any element of an array, a set or an iterable. */
const ELEMENT = '[]';
const MAX_PATH = 10;
const MAX_FRAMES = 8;

export type End =
  | { kind: 'literal'; text: string }
  /** The value has no such property, or is null, a number or a boolean. */
  | { kind: 'absent' }
  /** The walk came to a function or a row it was told to stop at. */
  | { kind: 'stop'; key: string }
  /** The walk came to a place it cannot see past. `key` names it, with no line numbers. */
  | { kind: 'open'; key: string };

export type UseSite =
  | { kind: 'call'; call: ts.CallExpression }
  | { kind: 'escape'; at: ts.Node; why: string };

type Link = {
  target: string;
  node: ts.ImportDeclaration | ts.ExportDeclaration | ts.CallExpression;
};

type FileFacts = {
  links: Link[];
  /** `import(x)` and `require(x)` whose module is not a literal. */
  unresolvedImports: ts.Node[];
  /** Every `.send`/`.sendImage` the file names, by any spelling. */
  namedMembers: ts.Node[];
  /** Every call of a member whose name is not written down: `x[name](…)`. */
  computedCalls: ts.CallExpression[];
};

type Scopes = {
  byScope: Map<ts.Node, Map<string, ts.Node>>;
  uses: Map<string, ts.Identifier[]>;
};

const FACTS = new WeakMap<ts.SourceFile, FileFacts>();
const SCOPES = new WeakMap<ts.SourceFile, Scopes>();
const USES = new WeakMap<ts.Node, ts.Identifier[]>();

/** Same list or string, or the same promise. */
const SAME_VALUE = new Set([
  'filter',
  'slice',
  'sort',
  'toSorted',
  'reverse',
  'toReversed',
  'concat',
  'flat',
  'trim',
  'toString',
  'normalize',
  'values',
]);
/** These make a new value out of pieces. What they answer is followed no further. */
const CUTS = new Set([
  'replace',
  'replaceAll',
  'join',
  'substring',
  'substr',
  'padStart',
  'padEnd',
  'charAt',
  'toLowerCase',
  'toUpperCase',
  'match',
  'matchAll',
  'exec',
  'split',
  'reduce',
]);
/** Array and Set methods that hand no element out. */
const KEEPS_INSIDE = new Set(['push', 'unshift', 'includes', 'indexOf', 'join', 'has', 'add']);
const PROMISE = new Set(['then', 'catch', 'finally']);
const READS_A_LIST = new Set([
  'map',
  'filter',
  'find',
  'findLast',
  'forEach',
  'some',
  'every',
  'at',
  'slice',
  'keys',
  'values',
  'entries',
  'shift',
  'pop',
  'sort',
  'reverse',
  'toSorted',
  'toReversed',
  'concat',
  'flat',
  'findIndex',
]);
/** A call of one of these changes nothing it is handed. */
const READS_ARGUMENT = new Set([
  'send',
  'sendImage',
  'includes',
  'indexOf',
  'has',
  'get',
  'delete',
]);
const ONLY_READS =
  /^((deps\.)?log\.\w+|JSON\.stringify|Array\.isArray|Object\.keys|console\.\w+|String|Boolean)$/;
const ONE_ELEMENT = new Set(['find', 'findLast', 'at', 'pop', 'shift']);
export const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isGetAccessor(n) ||
  ts.isConstructorDeclaration(n);

/** Parentheses, casts, `!`, `satisfies` and `await` change nothing about where a value is from. */
export function bare(node: ts.Expression): ts.Expression {
  let n = node;
  while (
    ts.isParenthesizedExpression(n) ||
    ts.isAsExpression(n) ||
    ts.isTypeAssertionExpression(n) ||
    ts.isNonNullExpression(n) ||
    ts.isSatisfiesExpression(n) ||
    ts.isAwaitExpression(n)
  )
    n = n.expression;
  return n;
}

export const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The same expression, with the parentheses and casts written around it. */
function dressed(node: ts.Expression): ts.Expression {
  let n = node;
  while (
    ts.isParenthesizedExpression(n.parent) ||
    ts.isAsExpression(n.parent) ||
    ts.isTypeAssertionExpression(n.parent) ||
    ts.isNonNullExpression(n.parent) ||
    ts.isSatisfiesExpression(n.parent)
  )
    n = n.parent;
  return n;
}

/** The declarations a node sits in, outermost first: `defaultHandlers.sendSms`. */
export function placeOf(node: ts.Node): string {
  const names: string[] = [];
  for (let n: ts.Node | undefined = node; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name)
      names.unshift(n.name.text);
    else if (
      (ts.isMethodDeclaration(n) || ts.isGetAccessor(n)) &&
      (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))
    )
      names.unshift(n.name.text);
    else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      (ts.isSourceFile(n.parent.parent.parent) || isFn(bare(n.initializer)))
    )
      names.unshift(n.name.text);
    else if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && isFn(bare(n.initializer)))
      names.unshift(n.name.text);
  }
  return `${shortFile(node.getSourceFile().fileName)}#${names.join('.') || 'module'}`;
}

export const shortFile = (rel: string): string => rel.replace(/^apps\/web\//, '');

function propName(name: ts.PropertyName | ts.BindingName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    return name.text;
  if (ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression))
    return name.expression.text;
  return null;
}

/** The member a property or a literal bracket access reads. Null for a computed one. */
export function memberName(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null;
}

export const isAccess = (
  n: ts.Node,
): n is ts.PropertyAccessExpression | ts.ElementAccessExpression =>
  ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);

function enclosingFn(node: ts.Node): ts.FunctionLikeDeclaration | null {
  for (let n = node.parent; n; n = n.parent) if (isFn(n)) return n;
  return null;
}

/** A drizzle statement: `db.select()…from(x)`, `.returning()`, `db.query.x.findFirst()`. */
function isRowRead(call: ts.CallExpression): boolean {
  let called = true;
  for (let n: ts.Expression = call.expression; ; ) {
    n = bare(n);
    if (ts.isCallExpression(n)) {
      n = n.expression;
      called = true;
    } else if (isAccess(n)) {
      const name = memberName(n);
      if (name === 'query' && !called) return true;
      if (called && (name === 'from' || name === 'returning' || name === 'execute'))
        return !/^(Array|Buffer)$/.test(n.expression.getText());
      n = n.expression;
      called = false;
    } else return false;
  }
}

export type Rules = {
  /** Functions whose answer is an end of the walk, by `file#name`. */
  stops: ReadonlySet<string>;
  /** Functions that answer the value they were given, in another spelling. */
  same: ReadonlySet<string>;
  /** Functions that turn a stored column back into a value: the end is named by the call. */
  reads: ReadonlySet<string>;
  /** Calls the walk cannot see into, that change nothing in the object they are handed. */
  harmless: ReadonlySet<string>;
};

export class Tracer {
  private readonly importers = new Map<string, Array<{ file: ts.SourceFile; link: Link }>>();
  private readonly ids = new Map<ts.Node, number>();
  private readonly frames = new Map<string, Frame>();
  private readonly sites = new Map<string, UseSite[]>();
  private readonly fnsOf = new Map<string, ts.Node[]>();
  private readonly running: string[] = [];
  /** The outermost running question that a question below it came back to. */
  private cut = Number.POSITIVE_INFINITY;
  readonly harmlessSeen = new Set<string>();
  readonly tree: SourceTree;
  private readonly rules: Rules;

  constructor(tree: SourceTree, rules: Rules) {
    this.tree = tree;
    this.rules = rules;
    for (const file of tree.values()) {
      for (const link of this.facts(file).links) {
        const list = this.importers.get(link.target);
        if (list) list.push({ file, link });
        else this.importers.set(link.target, [{ file, link }]);
      }
    }
  }

  file(rel: string): ts.SourceFile {
    const file = this.tree.get(rel);
    if (!file) throw new Error(`recipient-door: ${rel} is not in the tree`);
    return file;
  }

  facts(file: ts.SourceFile): FileFacts {
    const known = FACTS.get(file);
    if (known) return known;
    const facts: FileFacts = {
      links: [],
      unresolvedImports: [],
      namedMembers: [],
      computedCalls: [],
    };
    const link = (spec: ts.Node | undefined, node: Link['node']) => {
      if (!spec || !ts.isStringLiteralLike(spec)) {
        facts.unresolvedImports.push(node);
        return;
      }
      facts.links.push({ target: modulePath(file.fileName, spec.text), node });
    };
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) link(n.moduleSpecifier, n);
      else if (ts.isExportDeclaration(n) && n.moduleSpecifier) link(n.moduleSpecifier, n);
      else if (ts.isCallExpression(n)) {
        const callee = n.expression;
        if (callee.kind === ts.SyntaxKind.ImportKeyword) link(n.arguments[0], n);
        else if (ts.isIdentifier(callee) && callee.text === 'require') link(n.arguments[0], n);
        else if (ts.isElementAccessExpression(callee) && memberName(callee) === null)
          facts.computedCalls.push(n);
      } else if (ts.isImportEqualsDeclaration(n)) facts.unresolvedImports.push(n);
      if (isAccess(n)) {
        const name = memberName(n);
        if (name === 'send' || name === 'sendImage') facts.namedMembers.push(n);
      } else if (ts.isBindingElement(n)) {
        const name = propName(n.propertyName ?? n.name);
        const unread = n.propertyName !== undefined && name === null;
        if (
          (unread || name === 'send' || name === 'sendImage') &&
          ts.isObjectBindingPattern(n.parent)
        )
          facts.namedMembers.push(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(file);
    FACTS.set(file, facts);
    return facts;
  }

  private scopes(file: ts.SourceFile): Scopes {
    const known = SCOPES.get(file);
    if (known) return known;
    const scopes: Scopes = { byScope: new Map(), uses: new Map() };
    const declare = (scope: ts.Node, name: ts.Identifier, decl: ts.Node) => {
      let names = scopes.byScope.get(scope);
      if (!names) {
        names = new Map();
        scopes.byScope.set(scope, names);
      }
      // An overload signature is not the function.
      if (!names.has(name.text) || (isFn(decl) && decl.body)) names.set(name.text, decl);
    };
    const bind = (scope: ts.Node, name: ts.BindingName, decl: ts.Node) => {
      if (ts.isIdentifier(name)) declare(scope, name, decl);
      else for (const el of name.elements) if (ts.isBindingElement(el)) bind(scope, el.name, el);
    };
    const visit = (n: ts.Node, scope: ts.Node): void => {
      let inner = scope;
      if (ts.isFunctionDeclaration(n) && n.name) declare(scope, n.name, n);
      else if (ts.isClassDeclaration(n) && n.name) declare(scope, n.name, n);
      else if (ts.isEnumDeclaration(n)) declare(scope, n.name, n);
      else if (ts.isImportClause(n) && n.name) declare(scope, n.name, n);
      else if (ts.isNamespaceImport(n) || ts.isImportSpecifier(n)) declare(scope, n.name, n);
      else if (ts.isVariableDeclaration(n)) bind(scope, n.name, n);
      if (
        ts.isBlock(n) ||
        ts.isCaseBlock(n) ||
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isCatchClause(n) ||
        ts.isFunctionLike(n)
      )
        inner = n;
      if (ts.isFunctionExpression(n) && n.name) declare(inner, n.name, n);
      if (ts.isParameter(n)) bind(scope, n.name, n);
      if (ts.isIdentifier(n)) {
        const list = scopes.uses.get(n.text);
        if (list) list.push(n);
        else scopes.uses.set(n.text, [n]);
      }
      ts.forEachChild(n, (child) => visit(child, inner));
    };
    visit(file, file);
    SCOPES.set(file, scopes);
    return scopes;
  }

  /** The declaration an identifier names, in its own file. */
  declOf(id: ts.Identifier): ts.Node | null {
    const { byScope } = this.scopes(id.getSourceFile());
    for (let n: ts.Node | undefined = id; n; n = n.parent) {
      const found = byScope.get(n)?.get(id.text);
      if (found) return found;
    }
    return null;
  }

  /** Every place in the file that reads the declaration by its name. */
  private localUses(decl: ts.Node, name: ts.Identifier): ts.Identifier[] {
    const known = USES.get(name);
    if (known) return known;
    const uses = (this.scopes(decl.getSourceFile()).uses.get(name.text) ?? []).filter((id) => {
      const p = id.parent;
      if (id === name) return false;
      if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
      if (ts.isPropertyAssignment(p) && p.name === id) return false;
      if (ts.isBindingElement(p) && (p.propertyName === id || p.name === id)) return false;
      if (
        (ts.isMethodDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p)) &&
        p.name === id
      )
        return false;
      if (
        ts.isTypePredicateNode(p) ||
        ts.isTypeQueryNode(p) ||
        ts.isTypeReferenceNode(p) ||
        ts.isQualifiedName(p)
      )
        return false;
      if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
      return this.declOf(id) === decl;
    });
    USES.set(name, uses);
    return uses;
  }

  /** A module's export, through re-exports. */
  exportOf(rel: string, name: string, seen = new Set<string>()): ts.Node | null {
    const file = this.tree.get(rel);
    if (!file || seen.has(`${rel}#${name}`)) return null;
    seen.add(`${rel}#${name}`);
    for (const st of file.statements) {
      if (ts.isExportDeclaration(st)) {
        const target = st.moduleSpecifier
          ? modulePath(rel, (st.moduleSpecifier as ts.StringLiteral).text)
          : null;
        if (!st.exportClause) {
          const found = target && this.exportOf(this.resolve(target), name, seen);
          if (found) return found;
        } else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            if (el.name.text !== name) continue;
            const from = (el.propertyName ?? el.name).text;
            if (target) return this.exportOf(this.resolve(target), from, seen);
            return this.scopes(file).byScope.get(file)?.get(from) ?? null;
          }
        }
      } else if (ts.isExportAssignment(st) && name === 'default') {
        return st;
      } else if (hasExport(st)) {
        if (name === 'default' && hasDefault(st)) return st;
        const decl = this.scopes(file).byScope.get(file)?.get(name);
        if (decl && within(decl, st)) return decl;
      }
    }
    return null;
  }

  resolve(target: string): string {
    if (this.tree.has(target)) return target;
    const stem = target.replace(/\.(m|c)?jsx?$/, '');
    for (const base of [target, stem])
      for (const end of [
        '.ts',
        '.tsx',
        '.mts',
        '.cts',
        '.mjs',
        '/index.ts',
        '/index.tsx',
        '/src/index.ts',
      ])
        if (this.tree.has(base + end)) return base + end;
    return target;
  }

  private id(node: ts.Node): number {
    let id = this.ids.get(node);
    if (id === undefined) {
      id = this.ids.size;
      this.ids.set(node, id);
    }
    return id;
  }

  private pathKey(path: Path): string {
    return path
      .map((s) => (typeof s === 'string' ? s : `(${this.id(s.call)}.${s.ctx?.id ?? ''})`))
      .join('/');
  }

  private enter(fn: ts.Node, from: Call, outer: Frame | null): Frame | null {
    const depth = Math.max(outer?.depth ?? 0, from.ctx?.depth ?? 0) + 1;
    if (depth > MAX_FRAMES) return null;
    const key = `${this.id(fn)}|${this.id(from.call)}|${from.ctx?.id ?? ''}|${outer?.id ?? ''}`;
    let frame = this.frames.get(key);
    if (!frame) {
      frame = { id: this.frames.size + 1, fn, from, outer, depth };
      this.frames.set(key, frame);
    }
    return frame;
  }

  /** Where `path` of the value `node` was made. */
  trace(node: ts.Expression, path: Path = []): End[] {
    const ends = new Map<string, End>();
    this.walk(node, path, null, {
      seen: new Set(),
      end: (e) => ends.set(`${e.kind}:${'key' in e ? e.key : 'text' in e ? e.text : ''}`, e),
      fn: null,
    });
    return [...ends.values()];
  }

  /** True when the callee is declared to take text first: `send: (line: string) => …`. */
  takesText(callee: ts.Node): boolean {
    const type = this.declaredType(callee, []);
    if (!type || !(ts.isFunctionTypeNode(type) || ts.isMethodSignature(type))) return false;
    return type.parameters[0] !== undefined && isText(type.parameters[0].type, ['to']);
  }

  private declaredType(node: ts.Node, path: readonly string[]): ts.Node | undefined {
    if (ts.isBindingElement(node)) {
      const name = propName(node.propertyName ?? node.name);
      if (name === null || !ts.isObjectBindingPattern(node.parent)) return undefined;
      return this.declaredType(node.parent.parent, [name, ...path]);
    }
    if (ts.isParameter(node)) return this.memberType(node.type, path);
    if (ts.isVariableDeclaration(node)) {
      if (node.type) return this.memberType(node.type, path);
      return node.initializer && this.declaredType(node.initializer, path);
    }
    if (!ts.isExpression(node)) return undefined;
    const n = bare(node);
    if (isAccess(n)) {
      const name = memberName(n);
      return name === null ? undefined : this.declaredType(n.expression, [name, ...path]);
    }
    const decl = ts.isIdentifier(n) ? this.declOf(n) : null;
    return decl ? this.declaredType(decl, path) : undefined;
  }

  private memberType(type: ts.Node | undefined, path: readonly string[]): ts.Node | undefined {
    if (!type) return undefined;
    const [head, ...rest] = path;
    if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
      const decl = this.typeOf(type.typeName.text, type.getSourceFile());
      if (decl && ts.isTypeAliasDeclaration(decl)) return this.memberType(decl.type, path);
      if (!decl || !ts.isInterfaceDeclaration(decl) || head === undefined) return undefined;
      return this.pickType(decl.members, head, rest);
    }
    if (head === undefined) return ts.isParenthesizedTypeNode(type) ? type.type : type;
    if (ts.isTypeLiteralNode(type)) return this.pickType(type.members, head, rest);
    if (ts.isUnionTypeNode(type))
      for (const member of type.types) {
        const found = this.memberType(member, path);
        if (found) return found;
      }
    return undefined;
  }

  private pickType(
    members: ts.NodeArray<ts.TypeElement>,
    name: string,
    rest: readonly string[],
  ): ts.Node | undefined {
    const member = members.find((m) => propName(m.name) === name);
    if (member && ts.isMethodSignature(member)) return rest.length === 0 ? member : undefined;
    return member && ts.isPropertySignature(member)
      ? this.memberType(member.type, rest)
      : undefined;
  }

  private typeOf(name: string, file: ts.SourceFile): ts.Node | undefined {
    for (const st of file.statements) {
      if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) && st.name.text === name)
        return st;
      if (!ts.isImportDeclaration(st) || !st.importClause?.namedBindings) continue;
      const named = st.importClause.namedBindings;
      if (!ts.isNamedImports(named)) continue;
      const el = named.elements.find((e) => e.name.text === name);
      const from = el && this.tree.get(this.moduleOf(st));
      if (from) return this.typeOf((el.propertyName ?? el.name).text, from);
    }
    return undefined;
  }

  /** The functions a callee can be. Empty when the walk cannot tell. */
  functionsOf(callee: ts.Expression): ts.Node[] {
    return this.answered(this.fnsOf, `fns${this.id(callee)}`, (out) => {
      const fns = new Set<ts.Node>();
      this.walk(callee, [], null, { seen: new Set(), end: () => {}, fn: (n) => fns.add(n) });
      out.push(...fns);
    });
  }

  /** True when the callee can also be something the walk could not follow. */
  private alsoUnknown(callee: ts.Expression): boolean {
    let open = false;
    this.walk(callee, [], null, {
      seen: new Set(),
      end: (e) => {
        if (e.kind === 'open') open = true;
      },
      fn: () => {},
    });
    return open;
  }

  /**
   * One answer per question. A question that comes back to itself adds nothing new there, so it
   * is cut; what was found under the cut is only part of the answer, so it is not kept.
   */
  private answered<T>(kept: Map<string, T[]>, key: string, fill: (out: T[]) => void): T[] {
    const known = kept.get(key);
    if (known) return known;
    const at = this.running.indexOf(key);
    if (at >= 0) {
      this.cut = Math.min(this.cut, at);
      return [];
    }
    const depth = this.running.push(key) - 1;
    const outer = this.cut;
    this.cut = Number.POSITIVE_INFINITY;
    const out: T[] = [];
    fill(out);
    this.running.pop();
    if (this.cut >= depth) {
      kept.set(key, out);
      this.cut = outer;
    } else this.cut = Math.min(this.cut, outer);
    return out;
  }

  private walk(node: ts.Expression, path: Path, ctx: Frame | null, job: Job): Done {
    const n = bare(node);
    const key = `${this.id(n)}|${this.pathKey(path)}|${ctx?.id ?? ''}`;
    if (job.seen.has(key)) return;
    job.seen.add(key);
    const open = (why = squash(n.getText()).slice(0, 70)) =>
      job.end({ kind: 'open', key: `${placeOf(n)}: ${why}${this.tail(path)}` });
    const none = () => (mayHold(path) ? open() : job.end({ kind: 'absent' }));
    if (path.length > MAX_PATH) return open('too deep');
    const [head, ...rest] = path;

    if (ts.isConditionalExpression(n)) {
      this.walk(n.whenTrue, path, ctx, job);
      return this.walk(n.whenFalse, path, ctx, job);
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken ||
        op === ts.SyntaxKind.BarBarEqualsToken ||
        op === ts.SyntaxKind.QuestionQuestionEqualsToken
      ) {
        this.walk(n.left, path, ctx, job);
        return this.walk(n.right, path, ctx, job);
      }
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.CommaToken ||
        op === ts.SyntaxKind.EqualsToken
      )
        return this.walk(n.right, path, ctx, job);
      return open();
    }
    if (ts.isStringLiteralLike(n))
      return path.length === 0
        ? job.end({ kind: 'literal', text: n.text })
        : namesAMember(path)
          ? none()
          : open();
    if (
      n.kind === ts.SyntaxKind.NullKeyword ||
      n.kind === ts.SyntaxKind.TrueKeyword ||
      n.kind === ts.SyntaxKind.FalseKeyword ||
      ts.isVoidExpression(n) ||
      (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) ||
      (ts.isIdentifier(n) && n.text === 'undefined')
    )
      return none();
    if (ts.isNumericLiteral(n) || ts.isPrefixUnaryExpression(n))
      return namesAMember(path) ? none() : open();
    if (ts.isTemplateExpression(n)) return namesAMember(path) ? none() : open();
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return this.walkFn(n, path, ctx, job);
    if (ts.isObjectLiteralExpression(n)) {
      if (typeof head !== 'string' || isElement(head)) return open();
      if (saysThis(n)) return open('this');
      for (const prop of [...n.properties].reverse()) {
        if (ts.isSpreadAssignment(prop)) {
          this.walk(prop.expression, path, ctx, job);
          continue;
        }
        const name = propName(prop.name);
        if (name === null) return open('computed property');
        if (name === '__proto__') return open(name);
        if (name !== head) continue;
        if (ts.isPropertyAssignment(prop)) return this.walk(prop.initializer, rest, ctx, job);
        if (ts.isShorthandPropertyAssignment(prop)) return this.walkName(prop.name, rest, ctx, job);
        return this.walkFn(prop, rest, ctx, job);
      }
      return none();
    }
    if (ts.isArrayLiteralExpression(n)) {
      if (head === undefined || typeof head !== 'string') return open();
      if (!isElement(head)) return typeof rest[0] === 'object' ? open() : none();
      const spread = n.elements.some(ts.isSpreadElement);
      n.elements.forEach((el, i) => {
        if (ts.isSpreadElement(el)) this.walk(el.expression, anyElement(path), ctx, job);
        else if (head === ELEMENT || spread || head === String(i)) this.walk(el, rest, ctx, job);
      });
      return;
    }
    if (ts.isIdentifier(n)) return this.walkName(n, path, ctx, job);
    if (isAccess(n)) {
      const name = memberName(n);
      if (name !== null)
        return this.walk(n.expression, [isElement(name) ? ELEMENT : name, ...path], ctx, job);
      if (ts.isElementAccessExpression(n))
        return this.walk(n.expression, [ELEMENT, ...path], ctx, job);
    }
    if (ts.isCallExpression(n)) return this.walkCall(n, path, ctx, job);
    if (ts.isNewExpression(n)) {
      const cls = n.expression;
      const decl = ts.isIdentifier(cls) ? this.target(cls) : null;
      if (decl && ts.isClassDeclaration(decl) && typeof head === 'string') {
        const member = decl.members.find((m) => propName(m.name) === head);
        if (member && ts.isMethodDeclaration(member)) return this.walkFn(member, rest, ctx, job);
      }
      return open();
    }
    return open();
  }

  private walkCall(n: ts.CallExpression, path: Path, ctx: Frame | null, job: Job): Done {
    const callee = bare(n.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      const [head, ...rest] = path;
      const spec = n.arguments[0];
      if (typeof head === 'string' && spec && ts.isStringLiteralLike(spec)) {
        const decl = this.exportOf(
          this.resolve(modulePath(n.getSourceFile().fileName, spec.text)),
          head,
        );
        if (decl) return this.walkDecl(decl, rest, ctx, job);
      }
      return job.end({ kind: 'open', key: `${placeOf(n)}: ${squash(n.getText()).slice(0, 70)}` });
    }
    if (isRowRead(n))
      return job.end({ kind: 'open', key: `${placeOf(n)}: row.${this.words(path)}` });
    if (isAccess(callee)) {
      const name = memberName(callee);
      const [cb] = n.arguments;
      const self = callee.expression;
      if (ts.isIdentifier(self) && this.declOf(self) === null) {
        if (
          self.text === 'Promise' &&
          (name === 'all' || name === 'race' || name === 'resolve') &&
          cb
        )
          return this.walk(cb, path, ctx, job);
      }
      if (name && CUTS.has(name))
        return job.end({
          kind: 'open',
          key: `${placeOf(n)}: ${squash(n.getText()).slice(0, 70)}${this.tail(path)}`,
        });
      if (name && SAME_VALUE.has(name) && (path.length === 0 || isElement(path[0]))) {
        const whole = anyElement(path);
        if (name === 'concat') for (const arg of n.arguments) this.walk(arg, whole, ctx, job);
        return this.walk(self, whole, ctx, job);
      }
      if (name && ONE_ELEMENT.has(name)) return this.walk(self, [ELEMENT, ...path], ctx, job);
      if (cb && name === 'catch') {
        this.walk(self, path, ctx, job);
        return this.walk(cb, [{ call: n, ctx, refused: true }, ...path], ctx, job);
      }
    }
    return this.walk(callee, [{ call: n, ctx }, ...path], ctx, job);
  }

  private tail(path: Path): string {
    return path.length ? ` .${this.words(path)}` : '';
  }

  private words(path: Path): string {
    return path.map((s) => (typeof s === 'string' ? s : '()')).join('.');
  }

  private walkFn(fn: ts.FunctionLikeDeclaration, path: Path, ctx: Frame | null, job: Job): Done {
    const [head, ...rest] = path;
    if (head === undefined && job.fn) return job.fn(fn);
    if (ts.isGetAccessor(fn)) return this.walkReturns(fn, path, ctx, job);
    if (head === undefined || typeof head === 'string')
      return job.end({ kind: 'open', key: `${placeOf(fn)}: a function, not a value` });
    const key = placeOf(fn);
    if (this.rules.stops.has(key))
      return job.end({ kind: 'stop', key: rest.length ? `${key}.${this.words(rest)}` : key });
    if (isText(fn.type, rest)) return job.end({ kind: 'absent' });
    const given = head.call.arguments[0];
    if (this.rules.same.has(key) && given) return this.walk(given, rest, head.ctx, job);
    if (this.rules.reads.has(key))
      return job.end({
        kind: 'open',
        key: `${placeOf(head.call)}: ${squash(head.call.getText())}${this.tail(rest)}`,
      });
    return this.walkReturns(fn, rest, this.enter(fn, head, ctx), job);
  }

  private walkReturns(
    fn: ts.FunctionLikeDeclaration,
    path: Path,
    ctx: Frame | null,
    job: Job,
  ): Done {
    if (!fn.body) return job.end({ kind: 'open', key: `${placeOf(fn)}: no body` });
    if (fn.asteriskToken) return job.end({ kind: 'open', key: `${placeOf(fn)}: generator` });
    if (!ts.isBlock(fn.body)) return this.walk(fn.body, path, ctx, job);
    const returned = returnsOf(fn.body);
    for (const ret of returned) this.walk(ret, path, ctx, job);
    if (returned.length === 0)
      job.end(
        mayHold(path)
          ? { kind: 'open', key: `${placeOf(fn)}: returns nothing${this.tail(path)}` }
          : { kind: 'absent' },
      );
  }

  /** What an identifier names, through imports. */
  target(id: ts.Identifier): ts.Node | null {
    const decl = this.declOf(id);
    return decl && this.throughImport(decl);
  }

  private throughImport(decl: ts.Node): ts.Node | null {
    if (ts.isImportSpecifier(decl)) {
      const clause = decl.parent.parent;
      return this.exportOf(
        this.moduleOf(clause.parent as ts.ImportDeclaration),
        (decl.propertyName ?? decl.name).text,
      );
    }
    if (ts.isImportClause(decl))
      return this.exportOf(this.moduleOf(decl.parent as ts.ImportDeclaration), 'default');
    return decl;
  }

  private moduleOf(node: ts.ImportDeclaration): string {
    return this.resolve(
      modulePath(node.getSourceFile().fileName, (node.moduleSpecifier as ts.StringLiteral).text),
    );
  }

  private walkName(id: ts.Identifier, path: Path, ctx: Frame | null, job: Job): Done {
    const decl = this.declOf(id);
    if (!decl)
      return job.end({ kind: 'open', key: `${placeOf(id)}: global ${id.text}${this.tail(path)}` });
    if (ts.isNamespaceImport(decl)) {
      const [head, ...rest] = path;
      const found =
        typeof head === 'string'
          ? this.exportOf(this.moduleOf(decl.parent.parent as ts.ImportDeclaration), head)
          : null;
      if (found) return this.walkDecl(found, rest, ctx, job);
      return job.end({ kind: 'open', key: `${placeOf(id)}: ${id.text}.${this.words(path)}` });
    }
    const real = this.throughImport(decl);
    if (!real) {
      return job.end({ kind: 'open', key: `${placeOf(id)}: import ${id.text}${this.tail(path)}` });
    }
    return this.walkDecl(real, path, ctx, job);
  }

  private walkDecl(decl: ts.Node, path: Path, ctx: Frame | null, job: Job): Done {
    const key = `decl${this.id(decl)}|${this.pathKey(path)}|${ctx?.id ?? ''}`;
    if (job.seen.has(key)) return;
    job.seen.add(key);
    if (isFn(decl)) return this.walkFn(decl, path, ctx, job);
    if (ts.isExportAssignment(decl)) return this.walk(decl.expression, path, ctx, job);
    if (ts.isVariableDeclaration(decl))
      return this.walkVariable(
        decl,
        ts.isIdentifier(decl.name) ? anyElement(path) : path,
        ctx,
        job,
      );
    if (ts.isParameter(decl))
      return this.walkParam(decl, ts.isIdentifier(decl.name) ? anyElement(path) : path, ctx, job);
    if (ts.isBindingElement(decl)) {
      if (decl.initializer) this.walk(decl.initializer, path, ctx, job);
      const pattern = decl.parent;
      let step: Step;
      if (ts.isArrayBindingPattern(pattern))
        step = decl.dotDotDotToken ? '' : String(pattern.elements.indexOf(decl));
      else {
        const name = propName(decl.propertyName ?? decl.name);
        if (name === null)
          return job.end({ kind: 'open', key: `${placeOf(decl)}: computed binding` });
        step = decl.dotDotDotToken ? '' : name;
      }
      const next = step === '' ? anyElement(path) : [step, ...path];
      this.walkMutations(decl, decl.name, path, ctx, job);
      return this.walkDecl(pattern.parent, next, ctx, job);
    }
    return job.end({
      kind: 'open',
      key: `${placeOf(decl)}: ${squash(decl.getText()).slice(0, 60)}`,
    });
  }

  private walkVariable(
    decl: ts.VariableDeclaration,
    path: Path,
    ctx: Frame | null,
    job: Job,
  ): Done {
    const list = decl.parent;
    if (ts.isVariableDeclarationList(list) && ts.isForOfStatement(list.parent))
      return this.walk(list.parent.expression, [ELEMENT, ...path], ctx, job);
    if (!ts.isVariableDeclarationList(list) || ts.isForInStatement(list.parent))
      return job.end({ kind: 'open', key: `${placeOf(decl)}: ${decl.name.getText()}` });
    if (isText(decl.type, path)) return job.end({ kind: 'absent' });
    if (decl.initializer) this.walk(decl.initializer, path, ctx, job);
    this.walkMutations(decl, decl.name, path, ctx, job);
  }

  /** `x = e`, `x.p = e`, `x.push(e)`, `Object.assign(x, e)`, and `[x] = e` (not followed). */
  private walkMutations(
    decl: ts.Node,
    name: ts.BindingName,
    path: Path,
    ctx: Frame | null,
    job: Job,
    outside = 0,
  ): Done {
    if (!ts.isIdentifier(name)) {
      const [head, ...rest] = path;
      for (const el of name.elements) {
        if (!ts.isBindingElement(el) || typeof head !== 'string') continue;
        if (el.dotDotDotToken) this.walkMutations(el, el.name, path, ctx, job, 1);
        else if (
          ts.isArrayBindingPattern(name)
            ? isElement(head)
            : propName(el.propertyName ?? el.name) === head
        )
          this.walkMutations(el, el.name, rest, ctx, job, 1);
      }
      return;
    }
    for (const use of this.localUses(decl, name)) this.walkMutation(use, path, ctx, job, outside);
    if (!ts.isVariableDeclaration(decl) || !ts.isSourceFile(decl.parent.parent.parent)) return;
    const file = decl.getSourceFile();
    for (const exported of this.exportNames(file, name.text, decl))
      for (const use of this.references(file.fileName, exported))
        if (use.getSourceFile() !== file)
          this.walkMutation(use as ts.Expression, path, ctx, job, outside);
  }

  /**
   * What one use of a name puts at `path` of the value behind it. A use that only reads is named
   * here; another name for the same value is followed; anything else is lost. `outside` says how
   * many steps of the path lead to the value: another value put there is not a change of this one.
   */
  private walkMutation(
    use: ts.Expression,
    path: Path,
    ctx: Frame | null,
    job: Job,
    outside: number,
  ): Done {
    const node = dressed(use);
    const p = node.parent;
    const [head, ...rest] = path;
    const lost = (why = squash(p.getText()).slice(0, 70)) =>
      job.end({ kind: 'open', key: `${placeOf(use)}: ${why}${this.tail(path)}` });
    const alias = (name: ts.BindingName, decl: ts.Node, at = path, out = outside) => {
      if ((ts.isParameter(decl) || ts.isVariableDeclaration(decl)) && isText(decl.type, at)) return;
      const near = Math.max(out, 1);
      if (this.first(job, `set${this.id(decl)}|${this.pathKey(at)}|${near}`))
        this.walkMutations(decl, name, at, null, job, near);
    };
    if (ts.isBinaryExpression(p) && p.left === node) {
      const op = p.operatorToken.kind;
      if (isAssign(p)) return outside > 0 ? undefined : this.walk(p.right, path, ctx, job);
      if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) return lost();
    }
    if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === node)
      return lost('assigned by a loop');
    if (isAssignPattern(p)) return lost('destructured assignment');
    if (typeof head !== 'string') return;
    /** A list of texts, and not of objects: nothing that is handed one can change it. */
    const flat = isElement(head) && rest.length === 0;
    const inside = (literal: ts.Expression, step: string) =>
      this.walkMutation(literal, [step, ...path], ctx, job, Math.max(outside, 1) + 1);
    const again = () => this.walkMutation(p as ts.Expression, path, ctx, job, outside);

    if (ts.isAwaitExpression(p) || ts.isConditionalExpression(p))
      return ts.isConditionalExpression(p) && p.condition === node ? undefined : again();
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (isAssign(p)) {
        const left = bare(p.left);
        const decl = ts.isIdentifier(left) ? this.declOf(left) : null;
        return decl && ts.isVariableDeclaration(decl)
          ? alias(decl.name, decl)
          : lost('assigned away');
      }
      const same =
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken ||
        ((op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken) &&
          p.right === node);
      return same ? again() : undefined;
    }
    if (isAccess(p) && p.expression === node) {
      const member = memberName(p);
      const call = p.parent;
      if (member !== null && ts.isCallExpression(call) && call.expression === p) {
        if (!isElement(head)) return;
        if (/^(push|unshift|add)$/.test(member)) {
          for (const arg of outside > 0 ? [] : call.arguments)
            ts.isSpreadElement(arg)
              ? this.walk(arg.expression, path, ctx, job)
              : this.walk(arg, rest, ctx, job);
          return;
        }
        const [cb] = call.arguments;
        const fns = cb ? this.functionsOf(cb) : [];
        if (fns.some((fn) => (fn as ts.FunctionLikeDeclaration).parameters.length > 2))
          return lost();
        if (KEEPS_INSIDE.has(member) || (flat && READS_A_LIST.has(member))) return;
        if (
          READS_A_LIST.has(member) &&
          cb &&
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))
        ) {
          const [each] = cb.parameters;
          if (each) alias(each.name, each, rest, outside - 1);
          if (/^(forEach|map|some|every)$/.test(member)) return;
        }
        if (ONE_ELEMENT.has(member))
          return this.walkMutation(call, rest, ctx, job, Math.max(outside - 1, 1));
        if (SAME_VALUE.has(member))
          return this.walkMutation(call, path, ctx, job, Math.max(outside, 1));
        return lost();
      }
      const same = member === null || member === head || (isElement(head) && isElement(member));
      return same ? this.walkMutation(p, rest, ctx, job, outside - 1) : undefined;
    }
    if (ts.isCallExpression(p) && p.expression !== node) {
      const index = p.arguments.indexOf(node);
      const callee = squash(p.expression.getText());
      if (callee === 'Object.assign') {
        if (index === 0) {
          if (outside <= 1) for (const arg of p.arguments.slice(1)) this.walk(arg, path, ctx, job);
          return again();
        }
        return rest.length === 0 ? undefined : again();
      }
      if (ONLY_READS.test(callee)) return;
      let readsIt = this.harmless(p);
      if (isAccess(p.expression)) {
        const held = bare(p.expression.expression);
        const decl = ts.isIdentifier(held) ? this.declOf(held) : null;
        const member = memberName(p.expression) ?? '';
        const list = decl && ts.isVariableDeclaration(decl) ? decl : null;
        if (list?.initializer && /^new Weak(Set|Map)\b/.test(list.initializer.getText())) return;
        readsIt ||= READS_ARGUMENT.has(member);
        if (list && /^(push|unshift|add)$/.test(member))
          return alias(list.name, list, [ELEMENT, ...path], Math.max(outside, 1) + 1);
      }
      const fns = this.functionsOf(p.expression);
      if (!readsIt && (fns.length === 0 || this.alsoUnknown(p.expression))) lost();
      for (const fn of fns) {
        const params = (fn as ts.FunctionLikeDeclaration).parameters;
        const to = params[index];
        if (to?.dotDotDotToken || (!to && params.at(-1)?.dotDotDotToken)) lost('rest parameter');
        else if (to) alias(to.name, to);
      }
      return;
    }
    if (ts.isVariableDeclaration(p) && p.initializer === node) return alias(p.name, p);
    if ((ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === node)
      return alias(p.name, p);
    if (ts.isForOfStatement(p)) {
      if (!isElement(head)) return;
      const [decl] = ts.isVariableDeclarationList(p.initializer) ? p.initializer.declarations : [];
      return decl ? alias(decl.name, decl, rest, outside - 1) : undefined;
    }
    if (ts.isShorthandPropertyAssignment(p)) return inside(p.parent, p.name.text);
    if (ts.isPropertyAssignment(p) && p.initializer === node) {
      const name = propName(p.name);
      return name === null ? lost('computed property') : inside(p.parent, name);
    }
    if (ts.isSpreadAssignment(p))
      return rest.length > 0
        ? this.walkMutation(p.parent, path, ctx, job, Math.max(outside, 2))
        : undefined;
    if (ts.isArrayLiteralExpression(p)) return inside(p, ELEMENT);
    if (ts.isSpreadElement(p)) {
      if (flat) return;
      return ts.isArrayLiteralExpression(p.parent)
        ? this.walkMutation(p.parent, path, ctx, job, Math.max(outside, 2))
        : lost();
    }
    if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) {
      const fn = ts.isReturnStatement(p) ? enclosingFn(p) : p;
      for (const site of fn ? this.callers(fn) : [])
        if (
          site.kind === 'call' &&
          this.first(job, `ret${this.id(site.call)}|${this.pathKey(path)}|${outside}`)
        )
          this.walkMutation(site.call, path, null, job, Math.max(outside, 1));
      return;
    }
    if (
      ts.isExpressionStatement(p) ||
      ts.isPrefixUnaryExpression(p) ||
      ts.isTypeOfExpression(p) ||
      ts.isVoidExpression(p) ||
      ts.isIfStatement(p) ||
      ts.isWhileStatement(p) ||
      ts.isTemplateSpan(p) ||
      ts.isElementAccessExpression(p) ||
      ts.isComputedPropertyName(p) ||
      ts.isCallExpression(p) ||
      ts.isExportSpecifier(p)
    )
      return;
    return lost();
  }

  private harmless(call: ts.CallExpression): boolean {
    const key = `${placeOf(call)}: ${squash(call.getText())}`;
    if (!this.rules.harmless.has(key)) return false;
    this.harmlessSeen.add(key);
    return true;
  }

  private first(job: Job, key: string): boolean {
    return !job.seen.has(key) && job.seen.add(key) !== undefined;
  }

  private walkParam(param: ts.ParameterDeclaration, path: Path, ctx: Frame | null, job: Job): Done {
    const fn = param.parent as ts.FunctionLikeDeclaration;
    const index = fn.parameters.indexOf(param);
    const open = (why: string) =>
      job.end({ kind: 'open', key: `${placeOf(param)}: ${why}${this.tail(path)}` });
    if (param.initializer) this.walk(param.initializer, path, ctx, job);
    this.walkMutations(param, param.name, path, ctx, job);
    if (isText(param.type, path)) return job.end({ kind: 'absent' });
    for (let f = ctx; f; f = f.outer)
      if (f.fn === fn) return this.walkArg(f.from, index, param, path, job);
    for (const site of this.callers(fn)) {
      if (site.kind === 'call')
        this.walkArg({ call: site.call, ctx: null }, index, param, path, job);
      else open(`parameter ${param.name.getText()} (${site.why})`);
    }
    if (this.callers(fn).length === 0) open('no caller');
  }

  private walkArg(
    from: Call,
    index: number,
    param: ts.ParameterDeclaration,
    path: Path,
    job: Job,
  ): Done {
    const { call, ctx } = from;
    const open = (why: string) => job.end({ kind: 'open', key: `${placeOf(call)}: ${why}` });
    if (from.refused) return open('what a promise was refused with');
    if (param.dotDotDotToken) return open('rest parameter');
    if (call.arguments.slice(0, index + 1).some(ts.isSpreadElement))
      return open('spread arguments');
    const arg = call.arguments[index];
    if (arg) this.walk(arg, path, ctx, job);
    else job.end({ kind: 'absent' });
  }

  /** Every call of a function, wherever its value is carried to. */
  callers(fn: ts.Node): UseSite[] {
    if (ts.isFunctionDeclaration(fn)) return this.usesOf(fn, []);
    if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) return this.flow(fn, []);
    if (ts.isMethodDeclaration(fn) && ts.isObjectLiteralExpression(fn.parent)) {
      const name = propName(fn.name);
      if (name !== null && !saysThis(fn.parent)) return this.flow(fn.parent, [name]);
    }
    return [{ kind: 'escape', at: fn, why: 'a class member' }];
  }

  /** Where `path` of a declaration's value is called, in every file that can name it. */
  usesOf(decl: ts.Node, path: Path): UseSite[] {
    const name = (decl as ts.NamedDeclaration).name;
    if (!name || !ts.isIdentifier(name)) return [{ kind: 'escape', at: decl, why: 'no name' }];
    return this.cached(`uses${this.id(decl)}|${this.pathKey(path)}`, (out) => {
      for (const use of this.localUses(decl, name)) this.flowUse(use, path, out);
      const file = decl.getSourceFile();
      for (const exported of this.exportNames(file, name.text, decl)) {
        if (isEntry(file.fileName, exported))
          out.push({ kind: 'escape', at: decl, why: `entry ${exported}` });
        this.exportUses(file.fileName, exported, path, out, new Set());
      }
    });
  }

  /** Every place in every file that names an export of a module, in any spelling. */
  references(rel: string, name: string, seen = new Set<string>()): ts.Node[] {
    if (seen.has(`${rel}#${name}`)) return [];
    seen.add(`${rel}#${name}`);
    if (!this.exportOf(rel, name))
      throw new Error(`recipient-door: ${rel} does not export ${name}`);
    const out: ts.Node[] = [];
    const own = this.scopes(this.file(rel)).byScope.get(this.file(rel))?.get(name);
    if (own && (own as ts.NamedDeclaration).name)
      out.push(...this.localUses(own, (own as ts.NamedDeclaration).name as ts.Identifier));
    const named = (decl: ts.Node, id: ts.Identifier) => {
      out.push(...this.localUses(decl, id).filter((u) => !ts.isExportSpecifier(u.parent)));
      for (const st of decl.getSourceFile().statements)
        if (
          ts.isExportDeclaration(st) &&
          !st.moduleSpecifier &&
          st.exportClause &&
          ts.isNamedExports(st.exportClause)
        )
          for (const el of st.exportClause.elements)
            if ((el.propertyName ?? el.name).text === id.text)
              out.push(...this.references(decl.getSourceFile().fileName, el.name.text, seen));
    };
    /** A value that holds the whole module: a namespace, or what `import()` answers. */
    const held = (node: ts.Node): Done => {
      const p = node.parent;
      if (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p)) return held(p);
      if (isAccess(p) && p.expression === node) {
        const member = memberName(p);
        if (member === name || member === null) out.push(p);
        if (member === 'then') out.push(p);
      } else if (ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name)) {
        for (const el of p.name.elements) {
          if (el.dotDotDotToken) out.push(el);
          else if (propName(el.propertyName ?? el.name) !== name) continue;
          else if (ts.isIdentifier(el.name)) out.push(...this.localUses(el, el.name));
        }
      } else if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) {
        for (const use of this.localUses(p, p.name)) held(use);
      } else if (!ts.isExpressionStatement(p)) out.push(node);
    };
    for (const { file, link } of this.linksTo(rel)) {
      const node = link.node;
      if (ts.isCallExpression(node)) held(node);
      else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        if (!clause) out.push(...this.references(file.fileName, name, seen));
        else if (ts.isNamespaceExport(clause)) out.push(node);
        else
          for (const el of clause.elements)
            if ((el.propertyName ?? el.name).text === name)
              out.push(...this.references(file.fileName, el.name.text, seen));
      } else {
        const clause = node.importClause;
        if (!clause || clause.isTypeOnly) continue;
        if (clause.name && name === 'default') named(clause, clause.name);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings))
          for (const use of this.localUses(bindings, bindings.name)) held(use);
        else if (bindings)
          for (const el of bindings.elements)
            if ((el.propertyName ?? el.name).text === name && !el.isTypeOnly) named(el, el.name);
      }
    }
    return out;
  }

  private exportNames(file: ts.SourceFile, name: string, decl: ts.Node): string[] {
    const names: string[] = [];
    for (const st of file.statements) {
      if (hasExport(st) && within(decl, st)) names.push(hasDefault(st) ? 'default' : name);
      if (
        ts.isExportDeclaration(st) &&
        !st.moduleSpecifier &&
        st.exportClause &&
        ts.isNamedExports(st.exportClause)
      )
        for (const el of st.exportClause.elements)
          if ((el.propertyName ?? el.name).text === name) names.push(el.name.text);
      if (
        ts.isExportAssignment(st) &&
        ts.isIdentifier(st.expression) &&
        st.expression.text === name
      )
        names.push('default');
    }
    return names;
  }

  private exportUses(
    rel: string,
    name: string,
    path: Path,
    out: UseSite[],
    seen: Set<string>,
  ): Done {
    if (seen.has(`${rel}#${name}`)) return;
    seen.add(`${rel}#${name}`);
    for (const { file, link } of this.linksTo(rel)) {
      const node = link.node;
      if (ts.isCallExpression(node)) {
        this.flowInto(node, [name, ...path], out);
      } else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        if (!clause) this.exportUses(file.fileName, name, path, out, seen);
        else if (ts.isNamespaceExport(clause))
          out.push({ kind: 'escape', at: node, why: 'export * as' });
        else
          for (const el of clause.elements)
            if ((el.propertyName ?? el.name).text === name)
              this.exportUses(file.fileName, el.name.text, path, out, seen);
      } else {
        const clause = node.importClause;
        if (!clause || clause.isTypeOnly) continue;
        if (clause.name && name === 'default')
          this.importUses(clause, clause.name, path, out, seen);
        const named = clause.namedBindings;
        if (named && ts.isNamespaceImport(named))
          this.importUses(named, named.name, [name, ...path], out, seen);
        else if (named)
          for (const el of named.elements)
            if ((el.propertyName ?? el.name).text === name && !el.isTypeOnly)
              this.importUses(el, el.name, path, out, seen);
      }
    }
  }

  private importUses(
    decl: ts.Node,
    name: ts.Identifier,
    path: Path,
    out: UseSite[],
    seen: Set<string>,
  ): Done {
    const file = decl.getSourceFile();
    for (const use of this.localUses(decl, name)) {
      this.flowUse(use, path, out);
      if (ts.isExportAssignment(use.parent))
        this.exportUses(file.fileName, 'default', path, out, seen);
    }
    if (path.length === 0 || ts.isNamespaceImport(decl))
      for (const st of file.statements)
        if (
          ts.isExportDeclaration(st) &&
          !st.moduleSpecifier &&
          st.exportClause &&
          ts.isNamedExports(st.exportClause)
        )
          for (const el of st.exportClause.elements)
            if ((el.propertyName ?? el.name).text === name.text) {
              if (ts.isNamespaceImport(decl))
                out.push({ kind: 'escape', at: st, why: 'export of a namespace' });
              else this.exportUses(file.fileName, el.name.text, path, out, seen);
            }
  }

  private linksTo(rel: string): Array<{ file: ts.SourceFile; link: Link }> {
    const stem = rel.replace(/\.(m|c)?(t|j)sx?$/, '');
    const out = [];
    for (const target of new Set([
      rel,
      stem,
      `${stem}.js`,
      `${stem}.mjs`,
      stem.replace(/\/index$/, ''),
      stem.replace(/\/src\/index$/, ''),
    ])) {
      for (const hit of this.importers.get(target) ?? [])
        if (this.resolve(hit.link.target) === rel) out.push(hit);
    }
    return out;
  }

  private cached(key: string, fill: (out: UseSite[]) => void): UseSite[] {
    return this.answered(this.sites, key, (out) => {
      const found: UseSite[] = [];
      fill(found);
      const seen = new Set<string>();
      for (const s of found) {
        const k = `${s.kind}${this.id(s.kind === 'call' ? s.call : s.at)}`;
        if (!seen.has(k)) out.push(s);
        seen.add(k);
      }
    });
  }

  /** Where `path` of the value written at `node` is called. */
  flow(node: ts.Node, path: Path): UseSite[] {
    return this.cached(`flow${this.id(node)}|${this.pathKey(path)}`, (out) =>
      this.flowInto(node, path, out),
    );
  }

  private flowUse(id: ts.Identifier, path: Path, out: UseSite[]): Done {
    const p = id.parent;
    if (ts.isExportSpecifier(p) || ts.isExportAssignment(p)) return;
    if (ts.isShorthandPropertyAssignment(p)) {
      out.push(...this.flow(p.parent, [id.text, ...path]));
      return;
    }
    if (ts.isBinaryExpression(p) && p.left === id && isAssign(p)) return;
    out.push(...this.flow(id, path));
  }

  private flowInto(node: ts.Node, path: Path, out: UseSite[]): Done {
    const p = node.parent;
    const lost = (why: string) => out.push({ kind: 'escape', at: node, why });
    if (path.length > MAX_PATH) return void lost('too deep');
    const [head, ...rest] = path;
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isAwaitExpression(p) ||
      ts.isTypeAssertionExpression(p)
    )
      return void out.push(...this.flow(p, path));
    if (ts.isConditionalExpression(p))
      return p.condition === node ? undefined : void out.push(...this.flow(p, path));
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken)
        return void out.push(...this.flow(p, path));
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken)
        return p.right === node ? void out.push(...this.flow(p, path)) : undefined;
      if (isAssign(p) && p.right === node) return void lost('assigned away');
      return;
    }
    if (ts.isCallExpression(p)) {
      if (p.expression === node) {
        if (head === undefined) out.push({ kind: 'call', call: p });
        else if (typeof head === 'string') return;
        return;
      }
      return this.flowArg(p, node as ts.Expression, path, out);
    }
    if (ts.isNewExpression(p)) return void lost('new');
    if (isAccess(p) && p.expression === node) {
      const name = memberName(p);
      if (name === null)
        return head === undefined ? undefined : void out.push(...this.flow(p, rest));
      if (head === undefined) {
        if (name === 'call' || name === 'apply' || name === 'bind') lost(name);
        return;
      }
      if (name === head) return void out.push(...this.flow(p, rest));
      if (ts.isCallExpression(p.parent) && p.parent.expression === p) {
        if (head === 'then') return;
        if (name === 'then' || name === 'catch') return void lost(name);
        if (typeof head === 'string' && isElement(head) && !KEEPS_INSIDE.has(name))
          lost(`.${name}()`);
      }
      return;
    }
    if (ts.isElementAccessExpression(p)) return;
    if (ts.isPropertyAssignment(p)) {
      const name = propName(p.name);
      if (name === null) return void lost('computed property');
      if (saysThis(p.parent)) lost('this');
      return void out.push(...this.flow(p.parent, [name, ...path]));
    }
    if (ts.isSpreadAssignment(p)) {
      const literal = p.parent;
      const after = literal.properties.slice(literal.properties.indexOf(p) + 1);
      if (
        typeof head === 'string' &&
        after.some((q) => !ts.isSpreadAssignment(q) && propName(q.name) === head)
      )
        return;
      return void out.push(...this.flow(literal, path));
    }
    if (ts.isVariableDeclaration(p) && p.initializer === node)
      return this.flowBinding(p.name, path, out, p);
    if (ts.isParameter(p) && p.initializer === node) return this.flowBinding(p.name, path, out, p);
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === node)) {
      const fn = ts.isReturnStatement(p) ? enclosingFn(p) : p;
      if (!fn) return void lost('module return');
      for (const site of this.callers(fn)) {
        if (site.kind === 'call') out.push(...this.flow(site.call, path));
        else out.push({ ...site, why: `returned from ${site.why}` });
      }
      return;
    }
    if (
      ts.isExpressionStatement(p) ||
      ts.isIfStatement(p) ||
      ts.isPrefixUnaryExpression(p) ||
      ts.isTypeOfExpression(p) ||
      ts.isWhileStatement(p) ||
      ts.isTemplateSpan(p) ||
      ts.isVoidExpression(p) ||
      ts.isSwitchStatement(p) ||
      ts.isForStatement(p) ||
      ts.isTypeNode(p) ||
      ts.isCaseClause(p)
    )
      return;
    lost(ts.SyntaxKind[p.kind] ?? 'unknown');
  }

  private flowBinding(
    name: ts.BindingName,
    path: Path,
    out: UseSite[],
    decl: ts.Node = name.parent,
  ): Done {
    if (ts.isIdentifier(name)) {
      out.push(...this.usesOf(decl, path));
      return;
    }
    const [head, ...rest] = path;
    for (const el of name.elements) {
      if (!ts.isBindingElement(el)) continue;
      if (ts.isArrayBindingPattern(name))
        out.push({ kind: 'escape', at: el, why: 'an array taken apart' });
      else if (el.dotDotDotToken) this.flowBinding(el.name, path, out, el);
      else if (propName(el.propertyName ?? el.name) === head)
        this.flowBinding(el.name, rest, out, el);
    }
  }

  private flowArg(call: ts.CallExpression, arg: ts.Expression, path: Path, out: UseSite[]): Done {
    const lost = (why: string) => out.push({ kind: 'escape', at: arg, why });
    const callee = bare(call.expression);
    const fns = this.functionsOf(callee);
    if (fns.length === 0 || this.alsoUnknown(callee))
      lost(`given to ${squash(callee.getText()).slice(0, 50)}`);
    const index = call.arguments.indexOf(arg);
    for (const fn of fns) {
      const params = (fn as ts.FunctionLikeDeclaration).parameters;
      const param = params[index];
      if (param && !param.dotDotDotToken) this.flowBinding(param.name, path, out, param);
      else if (param?.dotDotDotToken || params.at(-1)?.dotDotDotToken) lost('rest parameter');
    }
  }
}

/** Nothing: each walk reports to its job, and `return this.walk(…)` only ends the branch. */
type Done = ReturnType<Job['end']>;

type Job = {
  seen: Set<string>;
  end: (end: End) => void;
  /** Set when the walk looks for the functions a callee can be. */
  fn: ((fn: ts.Node) => void) | null;
};

const isElement = (step: Step | null | undefined): boolean =>
  typeof step === 'string' && (step === ELEMENT || /^\d+$/.test(step));

/**
 * A value with no such property of its own still answers these: what a promise of it does, and
 * what every object is born with. Any other name it lacks is undefined, and calling that throws.
 */
const mayHold = ([head]: Path): boolean =>
  head !== undefined && (typeof head !== 'string' || PROMISE.has(head) || head in Object.prototype);

/** The path, with no say in which element it starts at: a list is sorted, cut and added to. */
const anyElement = (path: Path): Path => (isElement(path[0]) ? [ELEMENT, ...path.slice(1)] : path);

/** A literal whose methods can reach it as `this` hands itself to them. */
function saysThis(literal: ts.ObjectLiteralExpression): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (n.kind === ts.SyntaxKind.ThisKeyword) found = true;
    else if (!ts.isClassLike(n)) ts.forEachChild(n, visit);
  };
  visit(literal);
  return found;
}

/** True when the path asks for a named member, which text does not have, and not for a piece of it. */
function namesAMember(path: Path): boolean {
  const [head, next] = path;
  if (typeof head !== 'string' || head === ELEMENT || /^\d+$/.test(head)) return false;
  return next === undefined || typeof next === 'string';
}

/** True when the declared type is text, and text has no property of this name. */
function isText(type: ts.TypeNode | undefined, path: Path): boolean {
  if (!type || !namesAMember(path)) return false;
  if (ts.isUnionTypeNode(type))
    return type.types.every((t) => isText(t, path) || /^(null|undefined)$/.test(t.getText()));
  if (ts.isParenthesizedTypeNode(type)) return isText(type.type, path);
  if (ts.isTypeReferenceNode(type) && type.typeName.getText() === 'Promise')
    return isText(type.typeArguments?.[0], path);
  return type.kind === ts.SyntaxKind.StringKeyword;
}

function isAssign(n: ts.BinaryExpression): boolean {
  const k = n.operatorToken.kind;
  return (
    k === ts.SyntaxKind.EqualsToken ||
    k === ts.SyntaxKind.QuestionQuestionEqualsToken ||
    k === ts.SyntaxKind.BarBarEqualsToken ||
    k === ts.SyntaxKind.AmpersandAmpersandEqualsToken
  );
}

/** True when the literal a name sits in is the left side of `=`. */
function isAssignPattern(node: ts.Node): boolean {
  let n: ts.Node = node;
  while (
    ts.isObjectLiteralExpression(n) ||
    ts.isArrayLiteralExpression(n) ||
    ts.isPropertyAssignment(n) ||
    ts.isShorthandPropertyAssignment(n) ||
    ts.isParenthesizedExpression(n)
  ) {
    const up: ts.Node = n.parent;
    if (ts.isBinaryExpression(up) && up.left === n && isAssign(up)) return true;
    if (ts.isForOfStatement(up) && up.initializer === n) return true;
    n = up;
  }
  return false;
}

function returnsOf(body: ts.Block): ts.Expression[] {
  const out: ts.Expression[] = [];
  const visit = (n: ts.Node): void => {
    if (isFn(n) || ts.isClassDeclaration(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(body, visit);
  return out;
}

function modifiersOf(n: ts.Node): readonly ts.ModifierLike[] {
  return ts.canHaveModifiers(n) ? (ts.getModifiers(n) ?? []) : [];
}
const hasExport = (n: ts.Node) =>
  modifiersOf(n).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const hasDefault = (n: ts.Node) =>
  modifiersOf(n).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

function within(node: ts.Node, ancestor: ts.Node): boolean {
  for (let n: ts.Node | undefined = node; n; n = n.parent) if (n === ancestor) return true;
  return false;
}

/** An import path as a repo path, before the file it names is looked up. */
export function modulePath(from: string, spec: string): string {
  if (spec.startsWith('~/')) return normalize(`apps/web/${spec.slice(2)}`);
  if (spec.startsWith('.')) return normalize(join(dirname(from), spec));
  return WORKSPACE.get(spec) ?? spec;
}

/** An export Next.js calls: a route's method, a page, a server action file's default. */
function isEntry(rel: string, name: string): boolean {
  if (!rel.startsWith('apps/web/app/')) return false;
  return name === 'default' || /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(name);
}
