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
