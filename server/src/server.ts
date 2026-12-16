import {
  createConnection,
  TextDocuments,
  Diagnostic,
  DiagnosticSeverity,
  ProposedFeatures,
  InitializeParams,
  DidChangeConfigurationNotification,
  TextDocumentSyncKind,
  InitializeResult,
  CodeAction,
  CodeActionKind,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import * as path from 'path';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import {
  auditLocal,
  computeChangedLines,
  uriToPath,
  Finding,
  LlmFinding,
} from './checks';
import {
  applyConfigAndSuppressions,
  CodeGateConfig,
  DEFAULT_CONFIG,
  isFileIgnored,
  loadConfig,
} from './config';
import { callLlmDetailed, LlmProvider } from './llm';
import { loadPackageContext } from './packageInfo';
import { buildSecretQuickFixEdit } from './quickFix';
import { auditPackageJsonSlopsquat } from './slopsquat';

const connection = createConnection(ProposedFeatures.all);
const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;

connection.onInitialize((params: InitializeParams) => {
  const capabilities = params.capabilities;

  hasConfigurationCapability = !!(
    capabilities.workspace && !!capabilities.workspace.configuration
  );
  hasWorkspaceFolderCapability = !!(
    capabilities.workspace && !!capabilities.workspace.workspaceFolders
  );

  const result: InitializeResult = {
    capabilities: {
      // Ask the client to send open/close/save so we can track a per-document
      // baseline for `changedLines` audit mode.
      textDocumentSync: {
        openClose: true,
        change: TextDocumentSyncKind.Incremental,
        save: { includeText: true },
      },
      codeActionProvider: true,
    },
  };
  if (hasWorkspaceFolderCapability) {
    result.capabilities.workspace = {
      workspaceFolders: {
        supported: true,
      },
    };
  }
  return result;
});

connection.onInitialized(() => {
  if (hasConfigurationCapability) {
    connection.client.register(DidChangeConfigurationNotification.type, undefined);
  }
  if (hasWorkspaceFolderCapability) {
    connection.workspace.onDidChangeWorkspaceFolders(_event => {
      connection.console.log('Workspace folder change event received.');
    });
  }
});

type AuditMode = 'fullDocument' | 'changedLines' | 'gitDiff';
type LlmTrigger = 'onSave' | 'onChange';

interface GateSettings {
  llmProvider: LlmProvider;
  apiKey: string;
  llmModel: string;
  cloudEndpoint: string;
  auditMode: AuditMode;
  debounceMs: number;
  llmTrigger: LlmTrigger;
}

const defaultSettings: GateSettings = {
  llmProvider: 'none',
  apiKey: '',
  llmModel: '',
  cloudEndpoint: '',
  auditMode: 'fullDocument',
  debounceMs: 400,
  llmTrigger: 'onSave',
};
let globalSettings: GateSettings = defaultSettings;
// SecretStorage key pushed from the VS Code client extension host.
let secretApiKey = '';

// Per-document caches.
const documentSettings: Map<string, Thenable<GateSettings>> = new Map();
// Baseline text captured at open / advanced on the first edit after save.
const documentBaselines: Map<string, string> = new Map();
const lastSavedTexts: Map<string, string> = new Map();
const pendingBaselineReset: Set<string> = new Set();
// Pending debounce timers, keyed by document URI.
const pendingValidations: Map<string, ReturnType<typeof setTimeout>> = new Map();
// Synchronous epoch counter guarding `scheduleValidation` across async settings lookups.
const scheduleEpochs: Map<string, number> = new Map();
// Bumped every time a validation starts for a document; a validation only
// publishes its diagnostics if its generation is still the latest when it
// finishes, so a slow LLM response can't overwrite fresher results.
const documentGenerations: Map<string, number> = new Map();
// LLM findings keyed by document URI + composite config/content cache key.
const llmResultCache: Map<string, { cacheKey: string; findings: LlmFinding[] }> = new Map();

function hashText(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function buildLlmCacheKey(text: string, settings: GateSettings): string {
  return `${hashText(text)}|${settings.llmProvider}|${settings.llmModel}|${settings.cloudEndpoint}`;
}

const GIT_TIMEOUT_MS = 3000;
const GIT_CACHE_TTL_MS = 5000;
const gitHeadCache: Map<string, { content: string | undefined; expires: number }> = new Map();

function getGitHeadContent(uri: string): Promise<string | undefined> {
  const now = Date.now();
  const cached = gitHeadCache.get(uri);
  if (cached && cached.expires > now) {
    return Promise.resolve(cached.content);
  }
  const filePath = uriToPath(uri);
  if (!filePath) {
    return Promise.resolve(undefined);
  }
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', dir, 'show', `HEAD:./${base}`],
      { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 },
      (error, stdout) => {
        const content = error ? undefined : stdout;
        gitHeadCache.set(uri, { content, expires: Date.now() + GIT_CACHE_TTL_MS });
        resolve(content);
      }
    );
  });
}

connection.onNotification('aiQualityGate/setApiKey', (params: { apiKey?: string } | undefined) => {
  secretApiKey = typeof params?.apiKey === 'string' ? params.apiKey : '';
  llmResultCache.clear();
  documents.all().forEach(doc => {
    void scheduleValidation(doc);
  });
});

connection.onDidChangeConfiguration(change => {
  if (hasConfigurationCapability) {
    documentSettings.clear();
  } else {
    globalSettings = normalizeSettings(change.settings?.aiQualityGate);
  }
  llmResultCache.clear();

  documents.all().forEach(doc => {
    void scheduleValidation(doc);
  });
});

const VALID_PROVIDERS: LlmProvider[] = ['claude', 'openai', 'gemini', 'none'];

function normalizeSettings(raw: unknown): GateSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<GateSettings>;
  const debounceMs = Number(s.debounceMs);
  return {
    llmProvider: VALID_PROVIDERS.includes(s.llmProvider as LlmProvider)
      ? (s.llmProvider as LlmProvider)
      : defaultSettings.llmProvider,
    apiKey: typeof s.apiKey === 'string' ? s.apiKey : defaultSettings.apiKey,
    llmModel: typeof s.llmModel === 'string' ? s.llmModel : defaultSettings.llmModel,
    cloudEndpoint: typeof s.cloudEndpoint === 'string' ? s.cloudEndpoint : defaultSettings.cloudEndpoint,
    auditMode:
      s.auditMode === 'changedLines'
        ? 'changedLines'
        : s.auditMode === 'gitDiff'
          ? 'gitDiff'
          : 'fullDocument',
    debounceMs: Number.isFinite(debounceMs) ? Math.max(0, debounceMs) : defaultSettings.debounceMs,
    llmTrigger: s.llmTrigger === 'onChange' ? 'onChange' : 'onSave',
  };
}

function getDocumentSettings(resource: string): Thenable<GateSettings> {
  if (!hasConfigurationCapability) {
    return Promise.resolve(globalSettings);
  }
  let result = documentSettings.get(resource);
  if (!result) {
    result = connection.workspace
      .getConfiguration({ scopeUri: resource, section: 'aiQualityGate' })
      .then(normalizeSettings);
    documentSettings.set(resource, result);
  }
  return result;
}

function clearPendingValidation(uri: string): void {
  const timer = pendingValidations.get(uri);
  if (timer) {
    clearTimeout(timer);
    pendingValidations.delete(uri);
  }
}

function bumpScheduleEpoch(uri: string): number {
  const next = (scheduleEpochs.get(uri) ?? 0) + 1;
  scheduleEpochs.set(uri, next);
  return next;
}

documents.onDidOpen(e => {
  const uri = e.document.uri;
  documentBaselines.set(uri, e.document.getText());
  lastSavedTexts.delete(uri);
  pendingBaselineReset.delete(uri);
  void scheduleValidation(e.document);
});

// Keep the pre-save baseline during the save audit so saved edits remain visible
// and eligible for LLM review; advance `documentBaselines` on the next edit.
documents.onDidSave(e => {
  const uri = e.document.uri;
  bumpScheduleEpoch(uri);
  clearPendingValidation(uri);
  lastSavedTexts.set(uri, e.document.getText());
  pendingBaselineReset.add(uri);
  validateTextDocument(e.document, { runLlmNow: true }).catch(err =>
    connection.console.error(`Validation error: ${err?.message ?? err}`)
  );
});

documents.onDidChangeContent(change => {
  const uri = change.document.uri;
  if (pendingBaselineReset.delete(uri)) {
    const saved = lastSavedTexts.get(uri);
    if (saved !== undefined) {
      documentBaselines.set(uri, saved);
    }
  }
  void scheduleValidation(change.document);
});

documents.onDidClose(e => {
  const uri = e.document.uri;
  bumpScheduleEpoch(uri);
  clearPendingValidation(uri);
  documentSettings.delete(uri);
  documentBaselines.delete(uri);
  lastSavedTexts.delete(uri);
  pendingBaselineReset.delete(uri);
  gitHeadCache.delete(uri);
  documentGenerations.delete(uri);
  llmResultCache.delete(uri);
  scheduleEpochs.delete(uri);
  connection.sendDiagnostics({ uri, diagnostics: [] });
});

async function scheduleValidation(textDocument: TextDocument): Promise<void> {
  const uri = textDocument.uri;
  const myEpoch = bumpScheduleEpoch(uri);
  clearPendingValidation(uri);

  const settings = await getDocumentSettings(uri);
  if (scheduleEpochs.get(uri) !== myEpoch || !documents.get(uri)) {
    return;
  }

  const timer = setTimeout(() => {
    pendingValidations.delete(uri);
    const current = documents.get(uri);
    if (current) {
      validateTextDocument(current, { runLlmNow: settings.llmTrigger === 'onChange' }).catch(err =>
        connection.console.error(`Validation error: ${err?.message ?? err}`)
      );
    }
  }, settings.debounceMs);
  pendingValidations.set(uri, timer);
}

async function validateTextDocument(
  textDocument: TextDocument,
  opts: { runLlmNow: boolean }
): Promise<void> {
  const uri = textDocument.uri;
  const myGeneration = (documentGenerations.get(uri) ?? 0) + 1;
  documentGenerations.set(uri, myGeneration);

  const settings = await getDocumentSettings(uri);
  if (documentGenerations.get(uri) !== myGeneration) {
    return;
  }

  const text = textDocument.getText();
  const lines = text.split('\n');
  const diagnostics: Diagnostic[] = [];

  const filePath = uriToPath(uri);
  const config = filePath ? loadConfig(filePath) : DEFAULT_CONFIG;
  if (filePath && isFileIgnored(filePath, config)) {
    connection.sendDiagnostics({ uri, diagnostics: [] });
    return;
  }

  // package.json is the editor's slopsquat surface. It does not go through the
  // JS/TS AST pipeline. The registry check is async and fail-open.
  if (filePath && path.basename(filePath) === 'package.json') {
    await publishPackageJsonDiagnostics(textDocument, myGeneration, text, config, settings);
    return;
  }

  // 1. Deterministic layer (local, fast) — single AST parse shared with the parseability gate.
  const pkgCtx = filePath ? loadPackageContext(filePath) : undefined;
  const localAudit = auditLocal(text, {
    knownPackages: pkgCtx?.declaredPackages,
    allowPackages: config.allowPackages,
    pathAliasPrefixes: pkgCtx?.pathAliasPrefixes,
    subpathImports: pkgCtx?.subpathImports,
    filePath,
    entropyThreshold: config.secrets.entropyThreshold,
    customSecretPatterns: config.secrets.customPatterns,
  });

  const configuredLocal = applyConfigAndSuppressions(localAudit.findings, text, config);
  for (const f of configuredLocal) {
    diagnostics.push({
      severity: f.severity as DiagnosticSeverity,
      range: {
        start: { line: f.startLine, character: f.startChar },
        end: { line: f.endLine, character: f.endChar },
      },
      message: f.message,
      source: 'ai-quality-gate',
      code: f.code,
    });
  }

  let baseline: string | undefined;
  if (settings.auditMode === 'changedLines') {
    baseline = documentBaselines.get(uri);
  } else if (settings.auditMode === 'gitDiff') {
    baseline = await getGitHeadContent(uri);
  }
  const changedLines = baseline !== undefined ? computeChangedLines(baseline, text) : undefined;
  let scopedDiagnostics = applyAuditScope(diagnostics, changedLines);

  // 2. Semantic layer (LLM) — skip when syntax doesn't parse or diff scope has 0 changed lines.
  const activeApiKey = secretApiKey || settings.apiKey;
  const hasChangedLines = changedLines === undefined || changedLines.size > 0;

  if (
    opts.runLlmNow &&
    localAudit.parseable &&
    hasChangedLines &&
    settings.llmProvider !== 'none' &&
    activeApiKey
  ) {
    const logger = {
      info: (msg: string) => connection.console.info(msg),
      error: (msg: string) => connection.console.error(msg),
    };
    const cacheKey = buildLlmCacheKey(text, settings);
    const cached = llmResultCache.get(uri);
    let findings: LlmFinding[];

    if (cached && cached.cacheKey === cacheKey) {
      findings = cached.findings;
    } else {
      const result = await callLlmDetailed(
        text,
        uri,
        {
          provider: settings.llmProvider,
          apiKey: activeApiKey,
          endpointOverride: settings.cloudEndpoint,
          model: settings.llmModel,
        },
        lines.length,
        logger
      );
      if (result.ok) {
        findings = result.findings;
        llmResultCache.set(uri, { cacheKey, findings });
      } else {
        findings = [];
      }
    }

    const llmAsFindings: Finding[] = findings.map(f => ({
      severity: f.severity,
      startLine: f.startLine,
      startChar: 0,
      endLine: f.endLine,
      endChar: Number.MAX_SAFE_INTEGER,
      message: f.message,
      code: 'llm',
      ruleId: 'llm/semantic',
    }));
    const configuredLlm = applyConfigAndSuppressions(llmAsFindings, text, config);
    const llmDiagnostics = applyAuditScope(
      configuredLlm.map(f => llmFindingToDiagnostic({
        severity: f.severity,
        startLine: f.startLine,
        endLine: f.endLine,
        message: f.message,
      })),
      changedLines
    );
    scopedDiagnostics = scopedDiagnostics.concat(llmDiagnostics);
  }

  if (documentGenerations.get(uri) !== myGeneration) {
    return;
  }

  connection.sendDiagnostics({ uri, diagnostics: scopedDiagnostics });
}

/**
 * Newly added npm dependencies vs git HEAD. Does not block the editor: a
 * registry timeout or offline failure publishes no slopsquat diagnostics.
 * `changedLines` / `gitDiff` still hide findings outside the selected lines.
 */
async function publishPackageJsonDiagnostics(
  textDocument: TextDocument,
  myGeneration: number,
  text: string,
  config: CodeGateConfig,
  settings: GateSettings
): Promise<void> {
  const uri = textDocument.uri;
  if (!config.slopsquat.enabled) {
    if (documentGenerations.get(uri) === myGeneration) {
      connection.sendDiagnostics({ uri, diagnostics: [] });
    }
    return;
  }

  let findings: Finding[] = [];
  try {
    const gitBaseline = await getGitHeadContent(uri);
    if (documentGenerations.get(uri) !== myGeneration) {
      return;
    }
    const raw = await auditPackageJsonSlopsquat(gitBaseline, text, {
      minAgeDays: config.slopsquat.minAgeDays,
      minWeeklyDownloads: config.slopsquat.minWeeklyDownloads,
      flagInstallScripts: config.slopsquat.flagInstallScripts,
      allowPackages: config.allowPackages,
      logger: { warn: (msg: string) => connection.console.warn(msg) },
    });
    findings = applyConfigAndSuppressions(raw, text, config);
  } catch (err: any) {
    connection.console.warn(`[code-gate] Slopsquat check skipped (${err?.message ?? err})`);
    findings = [];
  }

  if (documentGenerations.get(uri) !== myGeneration) {
    return;
  }

  let lineBaseline: string | undefined;
  if (settings.auditMode === 'changedLines') {
    lineBaseline = documentBaselines.get(uri);
  } else if (settings.auditMode === 'gitDiff') {
    lineBaseline = await getGitHeadContent(uri);
  }
  const changedLines = lineBaseline !== undefined ? computeChangedLines(lineBaseline, text) : undefined;
  const diagnostics = applyAuditScope(
    findings.map(f => ({
      severity: f.severity as DiagnosticSeverity,
      range: {
        start: { line: f.startLine, character: f.startChar },
        end: { line: f.endLine, character: f.endChar },
      },
      message: f.message,
      source: 'ai-quality-gate',
      code: f.code,
    })),
    changedLines
  );

  if (documentGenerations.get(uri) !== myGeneration) {
    return;
  }
  connection.sendDiagnostics({ uri, diagnostics });
}

function applyAuditScope(
  diagnostics: Diagnostic[],
  changedLines: Set<number> | undefined
): Diagnostic[] {
  if (changedLines === undefined) {
    return diagnostics;
  }
  if (changedLines.size === 0) {
    return [];
  }
  return diagnostics.filter(d => {
    for (let line = d.range.start.line; line <= d.range.end.line; line++) {
      if (changedLines.has(line)) {
        return true;
      }
    }
    return false;
  });
}

function llmFindingToDiagnostic(f: LlmFinding): Diagnostic {
  return {
    severity: f.severity as DiagnosticSeverity,
    range: {
      start: { line: f.startLine, character: 0 },
      end: { line: f.endLine, character: Number.MAX_SAFE_INTEGER },
    },
    message: f.message,
    source: 'ai-quality-gate',
    code: 'llm',
  };
}

// Register Code Action Provider — context-aware quick fixes per diagnostic.
connection.onCodeAction((params) => {
  const codeActions: CodeAction[] = [];
  const uri = params.textDocument.uri;
  const document = documents.get(uri);

  for (const diagnostic of params.context.diagnostics) {
    if (diagnostic.source !== 'ai-quality-gate') {
      continue;
    }

    if (diagnostic.code === 'secret') {
      let replaceRange = diagnostic.range;
      let newText = 'process.env.YOUR_SECRET_KEY';

      if (document && diagnostic.range.start.line === diagnostic.range.end.line) {
        const line = diagnostic.range.start.line;
        const lineText = document.getText({
          start: { line, character: 0 },
          end: { line, character: Number.MAX_SAFE_INTEGER },
        });
        const edit = buildSecretQuickFixEdit(
          lineText,
          diagnostic.range.start.character,
          diagnostic.range.end.character
        );
        replaceRange = {
          start: { line, character: edit.startChar },
          end: { line, character: edit.endChar },
        };
        newText = edit.newText;
      }

      codeActions.push({
        title: 'AI Quality Gate: Replace hardcoded secret with an environment variable',
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        isPreferred: true,
        edit: {
          changes: {
            [uri]: [{ range: replaceRange, newText }],
          },
        },
      });
    } else if (diagnostic.code === 'repetition' && document) {
      const firstLine = document.getText({
        start: { line: diagnostic.range.start.line, character: 0 },
        end: { line: diagnostic.range.start.line, character: Number.MAX_SAFE_INTEGER },
      });
      codeActions.push({
        title: 'AI Quality Gate: Remove repeated lines (keep one)',
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [uri]: [{ range: diagnostic.range, newText: firstLine }],
          },
        },
      });
    }
  }

  return codeActions;
});

documents.listen(connection);
connection.listen();
