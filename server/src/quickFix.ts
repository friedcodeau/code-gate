// Pure Quick Fix edit helpers for secret findings.
// Keeps quote-aware replacement logic testable without VS Code LSP dependencies.

export interface SecretQuickFixEdit {
  startChar: number;
  endChar: number;
  newText: string;
}

function toUpperSnakeCase(identifier: string): string {
  const snake = identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return snake.length >= 3 ? snake : 'YOUR_SECRET_KEY';
}

/**
 * Infer a readable environment-variable name from an assignment or property
 * before `secretStart` on the line (e.g. `const openaiApiKey = "sk-..."` -> `OPENAI_API_KEY`).
 */
export function inferEnvVarName(lineText: string, secretStart: number): string {
  const before = lineText.slice(0, secretStart);
  const match = /(?:const|let|var|public|private|readonly)?\s*(?:[\w.]+\.)?([A-Za-z_$][\w$]*)\s*[:=]\s*['"`]?[^'"`]*$/.exec(
    before
  );
  if (!match) {
    return 'YOUR_SECRET_KEY';
  }
  return toUpperSnakeCase(match[1]);
}

function findEnclosingQuotes(
  lineText: string,
  startChar: number,
  endChar: number
): { quote: string; qStart: number; qEnd: number } | undefined {
  let activeQuote: string | null = null;
  let qStart = -1;

  for (let i = 0; i < lineText.length; i++) {
    const ch = lineText[i];
    if (activeQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === activeQuote) {
        if (qStart < startChar && i >= endChar) {
          return { quote: activeQuote, qStart, qEnd: i };
        }
        activeQuote = null;
        qStart = -1;
      }
    } else if (ch === '"' || ch === "'" || ch === '`') {
      activeQuote = ch;
      qStart = i;
    }
  }
  return undefined;
}

function escapeTemplateText(raw: string): string {
  return raw.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

/**
 * Compute a quote-aware single-line edit that replaces a hardcoded secret
 * range `[startChar, endChar)` with an environment-variable lookup.
 */
export function buildSecretQuickFixEdit(
  lineText: string,
  startChar: number,
  endChar: number
): SecretQuickFixEdit {
  const varName = inferEnvVarName(lineText, startChar);
  const envExpr = `process.env.${varName}`;

  if (startChar > 0 && endChar < lineText.length) {
    const open = lineText[startChar - 1];
    const close = lineText[endChar];
    if ((open === '"' || open === "'" || open === '`') && open === close) {
      return {
        startChar: startChar - 1,
        endChar: endChar + 1,
        newText: envExpr,
      };
    }
  }

  const enclosing = findEnclosingQuotes(lineText, startChar, endChar);
  if (enclosing) {
    if (enclosing.quote === '`') {
      return {
        startChar,
        endChar,
        newText: `\${${envExpr}}`,
      };
    }
    const prefix = escapeTemplateText(lineText.slice(enclosing.qStart + 1, startChar));
    const suffix = escapeTemplateText(lineText.slice(endChar, enclosing.qEnd));
    return {
      startChar: enclosing.qStart,
      endChar: enclosing.qEnd + 1,
      newText: `\`${prefix}\${${envExpr}}${suffix}\``,
    };
  }

  return {
    startChar,
    endChar,
    newText: envExpr,
  };
}

export interface RangeTextEdit {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  newText: string;
}

/**
 * Insert an indentation-matched `// code-gate-ignore <ruleId>: <reason>` comment
 * immediately above `targetLine` (0-based).
 */
export function buildLineSuppressionEdit(
  text: string,
  targetLine: number,
  ruleId: string,
  placeholderReason = 'TODO explain justification'
): RangeTextEdit {
  const lines = text.split(/\r?\n/);
  const clampedLine = Math.max(0, Math.min(lines.length - 1, targetLine));
  const lineText = lines[clampedLine] ?? '';
  const indentMatch = /^(\s*)/.exec(lineText);
  const indent = indentMatch ? indentMatch[1] : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return {
    startLine: clampedLine,
    startChar: 0,
    endLine: clampedLine,
    endChar: 0,
    newText: `${indent}// code-gate-ignore ${ruleId}: ${placeholderReason}${eol}`,
  };
}

/**
 * Insert a file-level `/* code-gate-ignore-file <ruleId>: <reason> *\/` comment
 * at the top of the document (after a shebang line if present).
 */
export function buildFileSuppressionEdit(
  text: string,
  ruleId: string,
  placeholderReason = 'TODO explain justification'
): RangeTextEdit {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const insertLine = text.startsWith('#!') ? 1 : 0;
  return {
    startLine: insertLine,
    startChar: 0,
    endLine: insertLine,
    endChar: 0,
    newText: `/* code-gate-ignore-file ${ruleId}: ${placeholderReason} */${eol}`,
  };
}

/**
 * Remove a single-line dependency entry in `package.json` while keeping valid JSON
 * (strips a trailing comma on the preceding property if the removed line was the last entry).
 */
export function buildRemovePackageJsonDepEdit(
  jsonText: string,
  depLine: number
): RangeTextEdit | undefined {
  const lines = jsonText.split(/\r?\n/);
  if (depLine < 0 || depLine >= lines.length) {
    return undefined;
  }
  const target = lines[depLine];
  if (!/^\s*"[^"]+"\s*:/.test(target)) {
    return undefined;
  }

  const targetHasTrailingComma = /,\s*$/.test(target);
  const nextLine = lines[depLine + 1];
  const isLastEntryInBlock = !targetHasTrailingComma && nextLine !== undefined && /^\s*\}/.test(nextLine);

  // If this is the last entry in its JSON object, also strip the trailing comma from
  // the preceding property line so the remaining JSON stays valid.
  if (isLastEntryInBlock && depLine > 0) {
    let prevIdx = depLine - 1;
    while (prevIdx >= 0 && lines[prevIdx].trim() === '') {
      prevIdx--;
    }
    if (prevIdx >= 0 && /,\s*$/.test(lines[prevIdx])) {
      const prevLine = lines[prevIdx];
      const commaPos = prevLine.lastIndexOf(',');
      const endLine = depLine + 1 < lines.length ? depLine + 1 : depLine;
      const endChar = depLine + 1 < lines.length ? 0 : target.length;
      const eol = jsonText.includes('\r\n') ? '\r\n' : '\n';
      const middleBlanks = lines.slice(prevIdx + 1, depLine);
      const between = middleBlanks.length > 0 ? eol + middleBlanks.join(eol) : '';
      return {
        startLine: prevIdx,
        startChar: commaPos,
        endLine,
        endChar,
        newText: `${prevLine.slice(commaPos + 1)}${between}${depLine + 1 < lines.length ? eol : ''}`,
      };
    }
  }

  if (depLine + 1 < lines.length) {
    return {
      startLine: depLine,
      startChar: 0,
      endLine: depLine + 1,
      endChar: 0,
      newText: '',
    };
  }
  return {
    startLine: depLine,
    startChar: 0,
    endLine: depLine,
    endChar: target.length,
    newText: '',
  };
}

/**
 * Produce updated `.codegate.json` content with `packageName` added (deduplicated)
 * to `allowPackages`. Works whether `.codegate.json` already exists or not.
 */
export function buildAllowPackageConfigEdit(
  existingConfigText: string | undefined,
  packageName: string
): string {
  const pkg = packageName.trim();
  let obj: Record<string, any> = {};
  if (existingConfigText && existingConfigText.trim().length > 0) {
    try {
      const parsed = JSON.parse(existingConfigText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed;
      }
    } catch {
      obj = {};
    }
  } else {
    obj = {
      extends: 'recommended',
      ignore: ['dist/**', 'build/**', 'coverage/**', '**/*.min.js'],
      rules: {},
      allowPackages: [],
    };
  }

  const current: string[] = Array.isArray(obj.allowPackages)
    ? obj.allowPackages.filter((p: unknown): p is string => typeof p === 'string')
    : [];
  if (pkg && !current.includes(pkg)) {
    current.push(pkg);
  }
  obj.allowPackages = current;
  return JSON.stringify(obj, null, 2) + '\n';
}

export interface AiCheatQuickFix {
  title: string;
  edit: SecretQuickFixEdit;
}

/**
 * Context-aware single-line Quick Fix for common AI-cheat patterns (`as any`, `.only`).
 */
export function buildAiCheatQuickFix(
  lineText: string,
  ruleId: string,
  startChar: number,
  endChar: number
): AiCheatQuickFix | undefined {
  const slice = lineText.slice(startChar, endChar);

  if (ruleId === 'ai-cheat/as-any') {
    const replaced = slice.replace(/\bas\s+any\b/, 'as unknown');
    if (replaced !== slice) {
      return {
        title: "AI Quality Gate: Replace 'as any' with 'as unknown'",
        edit: { startChar, endChar, newText: replaced },
      };
    }
    const lineMatch = /\bas\s+any\b/.exec(lineText);
    if (lineMatch) {
      return {
        title: "AI Quality Gate: Replace 'as any' with 'as unknown'",
        edit: {
          startChar: lineMatch.index,
          endChar: lineMatch.index + lineMatch[0].length,
          newText: 'as unknown',
        },
      };
    }
  }

  if (ruleId === 'ai-cheat/focused-test') {
    const onlyIdx = slice.indexOf('.only');
    if (onlyIdx !== -1) {
      return {
        title: "AI Quality Gate: Remove '.only' from focused test",
        edit: {
          startChar: startChar + onlyIdx,
          endChar: startChar + onlyIdx + '.only'.length,
          newText: '',
        },
      };
    }
  }

  return undefined;
}

export interface AgentPromptDiagnostic {
  /** 0-based start line. */
  line: number;
  /** 0-based end line. */
  endLine: number;
  ruleId: string;
  severity: number;
  message: string;
}

/**
 * Format a concise Markdown prompt summarizing diagnostics in a file so a user
 * can paste it straight back into Claude Code, Cursor, or Copilot Chat.
 */
export function buildAgentFixPrompt(
  filePath: string,
  text: string,
  diagnostics: AgentPromptDiagnostic[]
): string {
  const lines = text.split(/\r?\n/);
  const sevLabel = (s: number) => (s === 1 ? 'ERROR' : s === 2 ? 'WARNING' : 'INFO');
  const out: string[] = [
    `Fix the following AI Quality Gate finding(s) in \`${filePath}\`:`,
    '',
  ];

  diagnostics.forEach((d, idx) => {
    const loc = d.endLine > d.line ? `L${d.line + 1}-L${d.endLine + 1}` : `L${d.line + 1}`;
    const snippetLine = (lines[d.line] ?? '').trim();
    out.push(`${idx + 1}. [${sevLabel(d.severity)} | ${d.ruleId}] (${loc}): ${d.message}`);
    if (snippetLine) {
      out.push(`   \`${snippetLine.slice(0, 140)}\``);
    }
  });

  out.push('');
  out.push(
    'Resolve the root cause cleanly without adding `@ts-ignore`, `as any`, blanket `eslint-disable`, or removing test coverage.'
  );
  return out.join('\n');
}

