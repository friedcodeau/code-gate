// AST-based structural & AI-shortcut ("cheat") checks powered by
// `@typescript-eslint/typescript-estree`.

import * as path from 'path';
import { builtinModules, isBuiltin } from 'module';
import { parse, AST_NODE_TYPES, TSESTree } from '@typescript-eslint/typescript-estree';
import type { FindingCode } from './checks';

// Node built-in modules sourced directly from Node itself (handling both bare
// and `node:`-prefixed specifiers).
export const NODE_BUILTIN_MODULES: Set<string> = new Set(
  builtinModules.map(m => (m.startsWith('node:') ? m.slice(5) : m))
);

export interface AstOffsetFinding {
  start: number;
  end: number;
  severity: number;
  code: FindingCode;
  ruleId: string;
  message: string;
  packageName?: string;
}

export interface AstCheckOptions {
  knownPackages?: Set<string>;
  pathAliasPrefixes?: string[];
  subpathImports?: Set<string>;
  filePath?: string;
}

interface CollectedImportRef {
  specifier: string;
  start: number;
  end: number;
  typeOnly: boolean;
}

export function packageNameFromSpecifier(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function matchesPathAlias(specifier: string, prefixes?: string[]): boolean {
  if (!prefixes || prefixes.length === 0) {
    return false;
  }
  for (const prefix of prefixes) {
    if (!prefix) {
      continue;
    }
    if (prefix.endsWith('/')) {
      if (specifier.startsWith(prefix)) {
        return true;
      }
    } else if (specifier === prefix || specifier.startsWith(prefix + '/')) {
      return true;
    }
  }
  return false;
}

export function isKnownSpecifier(
  specifier: string,
  knownPackages: Set<string>,
  pathAliasPrefixes?: string[],
  subpathImports?: Set<string>,
  typeOnly = false
): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) {
    return true;
  }
  if (subpathImports?.has(specifier)) {
    return true;
  }
  if (typeof isBuiltin === 'function' && isBuiltin(specifier)) {
    return true;
  }
  const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  if (NODE_BUILTIN_MODULES.has(bare)) {
    return true;
  }
  if (matchesPathAlias(specifier, pathAliasPrefixes)) {
    return true;
  }
  const pkgName = packageNameFromSpecifier(specifier);
  if (knownPackages.has(pkgName)) {
    return true;
  }
  if (typeOnly) {
    const typesName = pkgName.startsWith('@')
      ? `@types/${pkgName.slice(1).replace('/', '__')}`
      : `@types/${pkgName}`;
    if (knownPackages.has(typesName)) {
      return true;
    }
  }
  return false;
}

const NON_JSX_EXTENSIONS = new Set(['.ts', '.mts', '.cts']);

/**
 * Parse JS/TS/JSX/TSX source into a TSESTree Program, returning `undefined` on
 * syntax errors. Respects file extension when deciding whether to try JSX first.
 */
export function tryParseAst(text: string, filePath?: string): TSESTree.Program | undefined {
  const ext = filePath ? path.extname(filePath).toLowerCase() : '';
  const jsxOrder = NON_JSX_EXTENSIONS.has(ext) ? [false, true] : [true, false];

  for (const jsx of jsxOrder) {
    try {
      return parse(text, {
        jsx,
        loc: true,
        range: true,
        comment: true,
        errorOnUnknownASTType: false,
      });
    } catch {
      // Try alternate JSX mode before declaring unparseable.
    }
  }
  return undefined;
}

function containsNonLiteral(node: TSESTree.Node): boolean {
  switch (node.type) {
    case AST_NODE_TYPES.Literal:
      return false;
    case AST_NODE_TYPES.TemplateLiteral:
      return node.expressions.length > 0;
    case AST_NODE_TYPES.BinaryExpression:
      return node.operator === '+'
        ? containsNonLiteral(node.left) || containsNonLiteral(node.right)
        : true;
    default:
      return true;
  }
}

function isDynamicCommandArg(arg: TSESTree.CallExpressionArgument | undefined): boolean {
  if (!arg) {
    return false;
  }
  if (arg.type === AST_NODE_TYPES.TemplateLiteral) {
    return arg.expressions.length > 0;
  }
  if (arg.type === AST_NODE_TYPES.BinaryExpression && arg.operator === '+') {
    return containsNonLiteral(arg.left) || containsNonLiteral(arg.right);
  }
  return false;
}

function isRegExpLiteral(node: TSESTree.Node): boolean {
  return node.type === AST_NODE_TYPES.Literal && 'regex' in node && node.regex !== undefined;
}

function isRegExpReceiver(node: TSESTree.Expression): boolean {
  if (isRegExpLiteral(node)) {
    return true;
  }
  if (
    node.type === AST_NODE_TYPES.NewExpression &&
    node.callee.type === AST_NODE_TYPES.Identifier &&
    node.callee.name === 'RegExp'
  ) {
    return true;
  }
  return false;
}

function isEvalCallee(callee: TSESTree.Expression): boolean {
  if (callee.type === AST_NODE_TYPES.Identifier && callee.name === 'eval') {
    return true;
  }
  if (callee.type === AST_NODE_TYPES.SequenceExpression && callee.expressions.length > 0) {
    const last = callee.expressions[callee.expressions.length - 1];
    return last.type === AST_NODE_TYPES.Identifier && last.name === 'eval';
  }
  return false;
}

function isTestOrConfigFile(filePath: string | undefined): boolean {
  if (!filePath) {
    return false;
  }
  const norm = filePath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(norm);
  return (
    norm.includes('/__tests__/') ||
    norm.includes('/test/') ||
    norm.includes('/tests/') ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(base) ||
    /\.config\.[cm]?[jt]sx?$/.test(base) ||
    base === 'esbuild.js' ||
    base === 'webpack.config.js'
  );
}

function propertyKeyName(key: TSESTree.PropertyName): string | undefined {
  if (key.type === AST_NODE_TYPES.Identifier) {
    return key.name;
  }
  if (key.type === AST_NODE_TYPES.Literal && typeof key.value === 'string') {
    return key.value;
  }
  return undefined;
}

function walkAst(root: TSESTree.Node, visitor: (node: TSESTree.Node) => void): void {
  const stack: TSESTree.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    visitor(node);
    const record = node as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') {
        continue;
      }
      const value = record[key];
      if (!value || typeof value !== 'object') {
        continue;
      }
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) {
          const item = value[i];
          if (item && typeof item === 'object' && typeof (item as TSESTree.Node).type === 'string') {
            stack.push(item as TSESTree.Node);
          }
        }
      } else if (typeof (value as TSESTree.Node).type === 'string') {
        stack.push(value as TSESTree.Node);
      }
    }
  }
}

function hasCommentInRange(comments: TSESTree.Comment[], range: [number, number]): boolean {
  for (const c of comments) {
    if (c.range[0] >= range[0] && c.range[1] <= range[1]) {
      return true;
    }
  }
  return false;
}

const LOCALHOST_URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\b/i;

function scanDirectiveComments(comments: TSESTree.Comment[], findings: AstOffsetFinding[]): void {
  for (const c of comments) {
    const trimmed = c.value.trim();

    // Detect TypeScript suppression directives (ts-ignore, ts-nocheck, bare ts-expect-error)
    const tsMatch = /^(@ts-ignore|@ts-nocheck|@ts-expect-error)\b(.*)$/i.exec(trimmed);
    if (tsMatch) {
      const directive = tsMatch[1].toLowerCase();
      const rest = tsMatch[2].replace(/^[\s:\-–—]+/, '').trim();
      if (directive === '@ts-ignore' || directive === '@ts-nocheck' || rest.length === 0) {
        findings.push({
          start: c.range[0],
          end: c.range[1],
          severity: 2,
          code: 'ai-cheat',
          ruleId: 'ai-cheat/ts-ignore',
          message:
            directive === '@ts-expect-error'
              ? 'AI Quality Gate: Bare @ts-expect-error with no explanation — fix the type error or document why it is expected.'
              : `AI Quality Gate: TypeScript suppression (${tsMatch[1]}) hides type errors instead of fixing them.`,
        });
      }
    }

    // Blanket eslint-disable / eslint-disable-next-line / eslint-disable-line with no rule name
    const eslintMatch = /^(eslint-disable(?:-next-line|-line)?)\b(.*)$/.exec(trimmed);
    if (eslintMatch) {
      const after = eslintMatch[2].trim();
      // Blank or only a `-- reason` comment with no specific rule listed.
      if (after === '' || after.startsWith('--')) {
        findings.push({
          start: c.range[0],
          end: c.range[1],
          severity: 2,
          code: 'ai-cheat',
          ruleId: 'ai-cheat/eslint-disable',
          message: `AI Quality Gate: Blanket '${eslintMatch[1]}' disables all lint rules — specify an exact rule name or fix the issue.`,
        });
      }
    }
  }
}

const TEST_ROOT_NAMES = new Set(['it', 'test', 'describe']);
const SKIPPED_TEST_ALIASES = new Set(['xit', 'xdescribe', 'xtest']);
const FOCUSED_TEST_ALIASES = new Set(['fit', 'fdescribe', 'ftest']);

/**
 * Walk a parsed AST once to collect structural security findings, AI-shortcut
 * ("cheat") findings, and undeclared package imports.
 */
export function collectAstFindings(
  ast: TSESTree.Program,
  opts: AstCheckOptions = {}
): AstOffsetFinding[] {
  const findings: AstOffsetFinding[] = [];
  const comments = ast.comments ?? [];
  const imports: CollectedImportRef[] = [];
  const memberExecCandidates: Array<{ start: number; end: number }> = [];
  const skipLocalhost = isTestOrConfigFile(opts.filePath);
  let hasChildProcessImport = false;

  scanDirectiveComments(comments, findings);

  const recordImport = (sourceNode: TSESTree.Node, typeOnly = false): void => {
    if (sourceNode.type === AST_NODE_TYPES.Literal && typeof sourceNode.value === 'string') {
      const specifier = sourceNode.value;
      if (specifier === 'child_process' || specifier === 'node:child_process') {
        hasChildProcessImport = true;
      }
      imports.push({
        specifier,
        start: sourceNode.range[0] + 1,
        end: sourceNode.range[1] - 1,
        typeOnly,
      });
    }
  };

  walkAst(ast, (node) => {
    switch (node.type) {
      case AST_NODE_TYPES.ImportDeclaration: {
        recordImport(node.source, node.importKind === 'type');
        break;
      }

      case AST_NODE_TYPES.ExportNamedDeclaration: {
        if (node.source) {
          recordImport(node.source, node.exportKind === 'type');
        }
        break;
      }

      case AST_NODE_TYPES.ExportAllDeclaration: {
        recordImport(node.source, node.exportKind === 'type');
        break;
      }

      case AST_NODE_TYPES.ImportExpression: {
        recordImport(node.source, false);
        break;
      }

      case AST_NODE_TYPES.TSAsExpression:
      case AST_NODE_TYPES.TSTypeAssertion: {
        if (node.typeAnnotation.type === AST_NODE_TYPES.TSAnyKeyword) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 2,
            code: 'ai-cheat',
            ruleId: 'ai-cheat/as-any',
            message:
              'AI Quality Gate: Unsafe cast to `any` bypasses TypeScript type checking — use a proper type or `unknown` with narrowing.',
          });
        }
        break;
      }

      case AST_NODE_TYPES.JSXAttribute: {
        if (
          node.name.type === AST_NODE_TYPES.JSXIdentifier &&
          node.name.name === 'dangerouslySetInnerHTML'
        ) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/weak-security',
            message:
              'AI Quality Gate: dangerouslySetInnerHTML creates an XSS vector — render JSX directly or sanitize explicitly.',
          });
        }
        break;
      }

      case AST_NODE_TYPES.Property: {
        const key = propertyKeyName(node.key);
        if (
          key === 'rejectUnauthorized' &&
          node.value.type === AST_NODE_TYPES.Literal &&
          node.value.value === false
        ) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/weak-security',
            message:
              'AI Quality Gate: `rejectUnauthorized: false` disables TLS certificate verification and enables MITM attacks.',
          });
        }
        break;
      }

      case AST_NODE_TYPES.AssignmentExpression: {
        // Detect `process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'` (or 0)
        if (
          node.left.type === AST_NODE_TYPES.MemberExpression &&
          !node.left.computed &&
          node.left.property.type === AST_NODE_TYPES.Identifier &&
          node.left.property.name === 'NODE_TLS_REJECT_UNAUTHORIZED' &&
          node.right.type === AST_NODE_TYPES.Literal &&
          (node.right.value === '0' || node.right.value === 0)
        ) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/weak-security',
            message:
              'AI Quality Gate: Disabling TLS verification via NODE_TLS_REJECT_UNAUTHORIZED=0 exposes all HTTPS traffic to MITM attacks.',
          });
        }

        // Detect `el.innerHTML = <non-literal>`
        if (
          node.left.type === AST_NODE_TYPES.MemberExpression &&
          !node.left.computed &&
          node.left.property.type === AST_NODE_TYPES.Identifier &&
          node.left.property.name === 'innerHTML' &&
          containsNonLiteral(node.right)
        ) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/weak-security',
            message:
              'AI Quality Gate: Assigning dynamic content to `.innerHTML` creates an XSS risk — use `textContent` or sanitize HTML.',
          });
        }
        break;
      }

      case AST_NODE_TYPES.Literal: {
        if (
          !skipLocalhost &&
          typeof node.value === 'string' &&
          LOCALHOST_URL_RE.test(node.value)
        ) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 3,
            code: 'ai-cheat',
            ruleId: 'ai-cheat/localhost',
            message:
              'AI Quality Gate: Hardcoded localhost/127.0.0.1 URL in source code — make the endpoint configurable via environment variable.',
          });
        }
        break;
      }

      case AST_NODE_TYPES.TemplateLiteral: {
        if (!skipLocalhost) {
          const joined = node.quasis.map(q => q.value.raw).join('');
          if (LOCALHOST_URL_RE.test(joined)) {
            findings.push({
              start: node.range[0],
              end: node.range[1],
              severity: 3,
              code: 'ai-cheat',
              ruleId: 'ai-cheat/localhost',
              message:
                'AI Quality Gate: Hardcoded localhost/127.0.0.1 URL in source code — make the endpoint configurable via environment variable.',
            });
          }
        }
        break;
      }

      case AST_NODE_TYPES.NewExpression: {
        if (node.callee.type === AST_NODE_TYPES.Identifier && node.callee.name === 'Function') {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/eval',
            message:
              'AI Quality Gate: Use of new Function() executes dynamic strings as code and is a security risk.',
          });
        }
        break;
      }

      case AST_NODE_TYPES.CallExpression: {
        if (
          node.callee.type === AST_NODE_TYPES.Identifier &&
          node.callee.name === 'require' &&
          node.arguments.length >= 1
        ) {
          recordImport(node.arguments[0], false);
        }

        // Detect `cors({ origin: '*' })`
        if (
          node.callee.type === AST_NODE_TYPES.Identifier &&
          node.callee.name === 'cors' &&
          node.arguments.length >= 1 &&
          node.arguments[0].type === AST_NODE_TYPES.ObjectExpression
        ) {
          for (const prop of node.arguments[0].properties) {
            if (
              prop.type === AST_NODE_TYPES.Property &&
              propertyKeyName(prop.key) === 'origin' &&
              prop.value.type === AST_NODE_TYPES.Literal &&
              prop.value.value === '*'
            ) {
              findings.push({
                start: node.range[0],
                end: node.range[1],
                severity: 1,
                code: 'unsafe',
                ruleId: 'unsafe/weak-security',
                message:
                  'AI Quality Gate: Wildcard CORS (`origin: "*"`) allows any origin — restrict to trusted origins.',
              });
            }
          }
        }

        // Detect skipped/focused tests (`it.skip`, `test.only`, `xit`, `fit`, etc.)
        if (node.callee.type === AST_NODE_TYPES.Identifier) {
          if (SKIPPED_TEST_ALIASES.has(node.callee.name)) {
            findings.push({
              start: node.range[0],
              end: node.range[1],
              severity: 2,
              code: 'ai-cheat',
              ruleId: 'ai-cheat/skipped-test',
              message: `AI Quality Gate: Skipped test ('${node.callee.name}') disables verification — fix the test instead of skipping it.`,
            });
          } else if (FOCUSED_TEST_ALIASES.has(node.callee.name)) {
            findings.push({
              start: node.range[0],
              end: node.range[1],
              severity: 1,
              code: 'ai-cheat',
              ruleId: 'ai-cheat/focused-test',
              message: `AI Quality Gate: Focused test ('${node.callee.name}') silently skips the rest of the test suite.`,
            });
          }
        } else if (
          node.callee.type === AST_NODE_TYPES.MemberExpression &&
          !node.callee.computed &&
          node.callee.object.type === AST_NODE_TYPES.Identifier &&
          TEST_ROOT_NAMES.has(node.callee.object.name) &&
          node.callee.property.type === AST_NODE_TYPES.Identifier
        ) {
          const prop = node.callee.property.name;
          if (prop === 'skip') {
            findings.push({
              start: node.range[0],
              end: node.range[1],
              severity: 2,
              code: 'ai-cheat',
              ruleId: 'ai-cheat/skipped-test',
              message: `AI Quality Gate: Skipped test ('${node.callee.object.name}.skip') disables verification — fix the test instead of skipping it.`,
            });
          } else if (prop === 'only') {
            findings.push({
              start: node.range[0],
              end: node.range[1],
              severity: 1,
              code: 'ai-cheat',
              ruleId: 'ai-cheat/focused-test',
              message: `AI Quality Gate: Focused test ('${node.callee.object.name}.only') silently skips the rest of the test suite.`,
            });
          }
        }

        if (isEvalCallee(node.callee)) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/eval',
            message:
              'AI Quality Gate: Use of eval() is a security risk and rarely necessary — avoid executing dynamic strings as code.',
          });
        } else if (node.callee.type === AST_NODE_TYPES.Identifier && node.callee.name === 'Function') {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/eval',
            message:
              'AI Quality Gate: Use of Function() executes dynamic strings as code and is a security risk.',
          });
        } else if (
          node.callee.type === AST_NODE_TYPES.Identifier &&
          (node.callee.name === 'exec' || node.callee.name === 'execSync') &&
          isDynamicCommandArg(node.arguments[0])
        ) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 1,
            code: 'unsafe',
            ruleId: 'unsafe/cmd-injection',
            message:
              'AI Quality Gate: Shell command built with string interpolation or concatenation — validate/escape input or use execFile with an argument array to avoid command injection.',
          });
        } else if (
          node.callee.type === AST_NODE_TYPES.MemberExpression &&
          !node.callee.computed &&
          node.callee.property.type === AST_NODE_TYPES.Identifier &&
          !isRegExpReceiver(node.callee.object) &&
          isDynamicCommandArg(node.arguments[0])
        ) {
          const propName = node.callee.property.name;
          if (propName === 'execSync') {
            findings.push({
              start: node.range[0],
              end: node.range[1],
              severity: 1,
              code: 'unsafe',
              ruleId: 'unsafe/cmd-injection',
              message:
                'AI Quality Gate: Shell command built with string interpolation or concatenation — validate/escape input or use execFile with an argument array to avoid command injection.',
            });
          } else if (propName === 'exec') {
            memberExecCandidates.push({ start: node.range[0], end: node.range[1] });
          }
        }
        break;
      }

      case AST_NODE_TYPES.CatchClause: {
        if (node.body.body.length === 0 && !hasCommentInRange(comments, node.body.range)) {
          findings.push({
            start: node.range[0],
            end: node.range[1],
            severity: 2,
            code: 'unsafe',
            ruleId: 'unsafe/empty-catch',
            message:
              'AI Quality Gate: Empty catch block silently swallows errors — at least log or rethrow.',
          });
        }
        break;
      }
    }
  });

  if (hasChildProcessImport) {
    for (const candidate of memberExecCandidates) {
      findings.push({
        start: candidate.start,
        end: candidate.end,
        severity: 1,
        code: 'unsafe',
        ruleId: 'unsafe/cmd-injection',
        message:
          'AI Quality Gate: Shell command built with string interpolation or concatenation — validate/escape input or use execFile with an argument array to avoid command injection.',
      });
    }
  }

  if (opts.knownPackages) {
    for (const ref of imports) {
      if (
        !isKnownSpecifier(
          ref.specifier,
          opts.knownPackages,
          opts.pathAliasPrefixes,
          opts.subpathImports,
          ref.typeOnly
        )
      ) {
        findings.push({
          start: ref.start,
          end: ref.end,
          severity: 1,
          code: 'import',
          ruleId: 'import/unknown',
          message: `AI Quality Gate: Import '${ref.specifier}' is not a declared dependency in package.json (or a Node builtin) — possible hallucinated import.`,
          packageName: packageNameFromSpecifier(ref.specifier),
        });
      }
    }
  }

  return findings;
}
