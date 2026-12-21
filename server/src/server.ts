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
import {
  callLlmDetailed,
  fetchManagedQuota,
  LlmErrorCode,
  LlmProvider,
  ManagedQuotaSnapshot,
} from './llm';
import { loadPackageContext } from './packageInfo';
import {
  buildAiCheatQuickFix,
  buildFileSuppressionEdit,
  buildLineSuppressionEdit,
  buildRemovePackageJsonDepEdit,
  buildSecretQuickFixEdit,
} from './quickFix';
import { auditPackageJsonSlopsquat } from './slopsquat';
import { auditWorkspaceAllFiles, auditWorkspaceGitDiff } from './workspaceAudit';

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
type LlmTrigger = 'onSave' | 'onChange' | 'manual';

interface GateSettings {
  llmProvider: LlmProvider;
  apiKey: string;
  llmModel: string;
  cloudEndpoint: string;
  auditMode: AuditMode;
  debounceMs: number;
  llmTrigger: LlmTrigger;
  minChangedLinesForAutoLlm: number;
}

interface StatusUpdatePayload {
  state: 'idle' | 'auditing' | 'error' | 'quota_exceeded';
  message?: string;
  quota?: ManagedQuotaSnapshot;
  errorCode?: LlmErrorCode;
  upgradeUrl?: string;
  billingPortalUrl?: string;
}

interface DiagnosticData {
  ruleId?: string;
  packageName?: string;
}

const defaultSettings: GateSettings = {
  llmProvider: 'none',
  apiKey: '',
  llmModel: '',
  cloudEndpoint: '',
  auditMode: 'fullDocument',
  debounceMs: 400,
  llmTrigger: 'onSave',
  minChangedLinesForAutoLlm: 3,
};
let globalSettings: GateSettings = defaultSettings;
// SecretStorage keys pushed from the VS Code client extension host.
let secretApiKey = '';
let managedToken = '';
let lastKnownQuota: ManagedQuotaSnapshot | undefined;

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
// LLM findings keyed by document URI + composite config/content/scope cache key.
const llmResultCache: Map<string, { cacheKey: string; findings: LlmFinding[] }> = new Map();
// Unopened file URIs that currently hold diagnostics published by workspace / git-diff scans.
const unopenedDiagnosticUris: Set<string> = new Set();

function emitStatus(payload: StatusUpdatePayload): void {
  if (payload.quota) {
    lastKnownQuota = payload.quota;
  }
  connection.sendNotification('aiQualityGate/statusUpdate', {
    ...payload,
    quota: payload.quota ?? lastKnownQuota,
  });
}

function hashText(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function buildLlmCacheKey(
  text: string,
  settings: GateSettings,
  scopeTag: string
): string {
  return `${hashText(text)}|${settings.llmProvider}|${settings.llmModel}|${settings.cloudEndpoint}|${scopeTag}`;
}

function resolveCredential(settings: GateSettings): string {
  if (settings.llmProvider === 'managed') {
    return managedToken;
  }
  return secretApiKey || settings.apiKey;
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

connection.onNotification('aiQualityGate/setManagedToken', (params: { token?: string } | undefined) => {
  managedToken = typeof params?.token === 'string' ? params.token : '';
  llmResultCache.clear();
  if (!managedToken) {
    lastKnownQuota = undefined;
    emitStatus({ state: 'idle', quota: undefined });
  } else {
    void refreshQuotaInternal();
  }
  documents.all().forEach(doc => {
    void scheduleValidation(doc);
  });
});

connection.onDidChangeWatchedFiles(() => {
  // `.codegate.json` changed — re-validate open documents immediately.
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

const VALID_PROVIDERS: LlmProvider[] = ['managed', 'claude', 'openai', 'gemini', 'none'];

function normalizeSettings(raw: unknown): GateSettings {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<GateSettings>;
  const debounceMs = Number(s.debounceMs);
  const minChanged = Number(s.minChangedLinesForAutoLlm);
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
    llmTrigger:
      s.llmTrigger === 'onChange'
        ? 'onChange'
        : s.llmTrigger === 'manual'
          ? 'manual'
          : 'onSave',
    minChangedLinesForAutoLlm: Number.isFinite(minChanged)
      ? Math.max(0, Math.floor(minChanged))
      : defaultSettings.minChangedLinesForAutoLlm,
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

async function getPrimarySettings(): Promise<GateSettings> {
  const firstDoc = documents.all()[0];
  if (firstDoc) {
    return getDocumentSettings(firstDoc.uri);
  }
  if (hasConfigurationCapability) {
    const raw = await connection.workspace.getConfiguration({ section: 'aiQualityGate' });
    return normalizeSettings(raw);
  }
  return globalSettings;
}

async function refreshQuotaInternal(): Promise<ManagedQuotaSnapshot | undefined> {
  if (!managedToken) {
    lastKnownQuota = undefined;
    emitStatus({ state: 'idle' });
    return undefined;
  }
  const settings = await getPrimarySettings();
  const res = await fetchManagedQuota(managedToken, settings.cloudEndpoint);
  if (res.ok) {
    lastKnownQuota = res.quota;
    emitStatus({
      state: 'idle',
      quota: res.quota,
      billingPortalUrl: res.billingPortalUrl,
      upgradeUrl: res.upgradeUrl,
    });
    return res.quota;
  }
  emitStatus({
    state: 'error',
    message: res.error,
    errorCode: res.errorCode,
  });
  return undefined;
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

function findingToDiagnostic(f: Finding): Diagnostic {
  return {
    severity: f.severity as DiagnosticSeverity,
    range: {
      start: { line: f.startLine, character: f.startChar },
      end: { line: f.endLine, character: f.endChar },
    },
    message: f.message,
    source: 'ai-quality-gate',
    code: f.code,
    data: {
      ruleId: f.ruleId ?? f.code,
      ...(f.packageName ? { packageName: f.packageName } : {}),
    } satisfies DiagnosticData,
  };
}

documents.onDidOpen(e => {
  const uri = e.document.uri;
  unopenedDiagnosticUris.delete(uri);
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

interface ValidateOutcome {
  ok: boolean;
  findingsCount: number;
  llmFindingsCount: number;
  error?: string;
  errorCode?: LlmErrorCode;
}

async function validateTextDocument(
  textDocument: TextDocument,
  opts: {
    runLlmNow: boolean;
    manual?: boolean;
    selectionRange?: { startLine: number; endLine: number };
  }
): Promise<ValidateOutcome> {
  const uri = textDocument.uri;
  const myGeneration = (documentGenerations.get(uri) ?? 0) + 1;
  documentGenerations.set(uri, myGeneration);

  const settings = await getDocumentSettings(uri);
  if (documentGenerations.get(uri) !== myGeneration) {
    return { ok: true, findingsCount: 0, llmFindingsCount: 0 };
  }

  const text = textDocument.getText();
  const lines = text.split('\n');

  const filePath = uriToPath(uri);
  const config = filePath ? loadConfig(filePath) : DEFAULT_CONFIG;
  if (filePath && isFileIgnored(filePath, config)) {
    connection.sendDiagnostics({ uri, diagnostics: [] });
    return { ok: true, findingsCount: 0, llmFindingsCount: 0 };
  }

  // package.json is the editor's slopsquat surface. It does not go through the
  // JS/TS AST pipeline. The registry check is async and fail-open.
  if (filePath && path.basename(filePath) === 'package.json') {
    const count = await publishPackageJsonDiagnostics(textDocument, myGeneration, text, config, settings);
    return { ok: true, findingsCount: count, llmFindingsCount: 0 };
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
  const diagnostics: Diagnostic[] = configuredLocal.map(findingToDiagnostic);

  let baseline: string | undefined;
  if (settings.auditMode === 'changedLines') {
    baseline = documentBaselines.get(uri);
  } else if (settings.auditMode === 'gitDiff') {
    baseline = await getGitHeadContent(uri);
  }
  const changedLines = baseline !== undefined ? computeChangedLines(baseline, text) : undefined;
  let scopedDiagnostics = applyAuditScope(diagnostics, changedLines);

  // Publish deterministic local diagnostics immediately so the user never waits on the LLM.
  if (documentGenerations.get(uri) === myGeneration) {
    connection.sendDiagnostics({ uri, diagnostics: scopedDiagnostics });
  }

  // 2. Semantic layer (LLM) — skip when syntax doesn't parse or diff scope has 0 changed lines.
  const activeCredential = resolveCredential(settings);
  const hasChangedLines = changedLines === undefined || changedLines.size > 0;
  const meetsAutoThreshold =
    opts.manual ||
    settings.llmProvider !== 'managed' ||
    changedLines === undefined ||
    changedLines.size >= settings.minChangedLinesForAutoLlm;

  const triggerAllowsAuto = opts.manual || (opts.runLlmNow && settings.llmTrigger !== 'manual');

  let llmFindingsCount = 0;
  let llmError: string | undefined;
  let llmErrorCode: LlmErrorCode | undefined;

  if (
    triggerAllowsAuto &&
    localAudit.parseable &&
    (opts.manual || hasChangedLines) &&
    meetsAutoThreshold &&
    settings.llmProvider !== 'none' &&
    activeCredential
  ) {
    const logger = {
      info: (msg: string) => connection.console.info(msg),
      error: (msg: string) => connection.console.error(msg),
    };

    // For LLM prompt scoping, prefer explicit selection -> auditMode diff -> git HEAD diff
    // so fullDocument mode still benefits from diff-scoped prompts on modified files when automatic.
    let promptChangedLines: Set<number> | undefined = changedLines;
    if (!opts.selectionRange && !opts.manual && promptChangedLines === undefined) {
      const headText = await getGitHeadContent(uri);
      if (headText !== undefined) {
        const gitChanged = computeChangedLines(headText, text);
        if (gitChanged.size > 0) {
          promptChangedLines = gitChanged;
        }
      }
    }

    const scopeTag = opts.selectionRange
      ? `sel:${opts.selectionRange.startLine}-${opts.selectionRange.endLine}`
      : promptChangedLines
        ? `diff:${Array.from(promptChangedLines).sort((a, b) => a - b).join(',')}`
        : 'full';

    const cacheKey = buildLlmCacheKey(text, settings, scopeTag);
    const cached = llmResultCache.get(uri);
    let findings: LlmFinding[];

    if (!opts.manual && cached && cached.cacheKey === cacheKey) {
      findings = cached.findings;
    } else {
      emitStatus({ state: 'auditing', message: `Reviewing ${path.basename(filePath ?? uri)}...` });
      const result = await callLlmDetailed(
        text,
        uri,
        {
          provider: settings.llmProvider,
          apiKey: activeCredential,
          endpointOverride: settings.cloudEndpoint,
          model: settings.llmModel,
          changedLines: opts.selectionRange ? undefined : promptChangedLines,
          selectionRange: opts.selectionRange,
          thinkingLevel: settings.llmProvider === 'managed' ? 'high' : undefined,
        },
        lines.length,
        logger
      );
      if (result.ok) {
        findings = result.findings;
        llmResultCache.set(uri, { cacheKey, findings });
        emitStatus({ state: 'idle', quota: result.quota });
      } else {
        findings = [];
        llmError = result.error;
        llmErrorCode = result.errorCode;
        emitStatus({
          state:
            result.errorCode === 'quota_exceeded' || result.errorCode === 'payg_cap_reached'
              ? 'quota_exceeded'
              : 'error',
          message: result.error,
          quota: result.quota,
          errorCode: result.errorCode,
          upgradeUrl: result.upgradeUrl,
          billingPortalUrl: result.billingPortalUrl,
        });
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
    const llmDiagnostics = opts.manual
      ? configuredLlm.map(findingToDiagnostic)
      : applyAuditScope(configuredLlm.map(findingToDiagnostic), changedLines);
    llmFindingsCount = llmDiagnostics.length;
    scopedDiagnostics = scopedDiagnostics.concat(llmDiagnostics);
  }

  if (documentGenerations.get(uri) !== myGeneration) {
    return { ok: !llmError, findingsCount: scopedDiagnostics.length, llmFindingsCount, error: llmError, errorCode: llmErrorCode };
  }

  connection.sendDiagnostics({ uri, diagnostics: scopedDiagnostics });
  return {
    ok: !llmError,
    findingsCount: scopedDiagnostics.length,
    llmFindingsCount,
    error: llmError,
    errorCode: llmErrorCode,
  };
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
): Promise<number> {
  const uri = textDocument.uri;
  if (!config.slopsquat.enabled) {
    if (documentGenerations.get(uri) === myGeneration) {
      connection.sendDiagnostics({ uri, diagnostics: [] });
    }
    return 0;
  }

  let findings: Finding[] = [];
  try {
    const gitBaseline = await getGitHeadContent(uri);
    if (documentGenerations.get(uri) !== myGeneration) {
      return 0;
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
    return 0;
  }

  let lineBaseline: string | undefined;
  if (settings.auditMode === 'changedLines') {
    lineBaseline = documentBaselines.get(uri);
  } else if (settings.auditMode === 'gitDiff') {
    lineBaseline = await getGitHeadContent(uri);
  }
  const changedLines = lineBaseline !== undefined ? computeChangedLines(lineBaseline, text) : undefined;
  const diagnostics = applyAuditScope(findings.map(findingToDiagnostic), changedLines);

  if (documentGenerations.get(uri) !== myGeneration) {
    return 0;
  }
  connection.sendDiagnostics({ uri, diagnostics });
  return diagnostics.length;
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

function clearUnopenedDiagnostics(): number {
  let cleared = 0;
  for (const uri of unopenedDiagnosticUris) {
    if (!documents.get(uri)) {
      connection.sendDiagnostics({ uri, diagnostics: [] });
      cleared++;
    }
  }
  unopenedDiagnosticUris.clear();
  return cleared;
}

// Custom LSP request handlers for on-demand AI reviews & unopened-file workspace audits.
connection.onRequest(
  'aiQualityGate/reviewDocument',
  async (params: { uri: string; selectionRange?: { startLine: number; endLine: number } }) => {
    const doc = documents.get(params.uri);
    if (!doc) {
      return { ok: false, findingsCount: 0, llmFindingsCount: 0, error: 'Document is not open in editor.' };
    }
    const settings = await getDocumentSettings(params.uri);
    if (settings.llmProvider === 'none') {
      return {
        ok: false,
        findingsCount: 0,
        llmFindingsCount: 0,
        error: 'No LLM provider configured. Sign in to Managed Pro or select a BYOK provider.',
      };
    }
    const credential = resolveCredential(settings);
    if (!credential) {
      return {
        ok: false,
        findingsCount: 0,
        llmFindingsCount: 0,
        error:
          settings.llmProvider === 'managed'
            ? 'Not signed in to AI Quality Gate Pro.'
            : 'No API key set for the configured BYOK provider.',
        errorCode: settings.llmProvider === 'managed' ? 'auth_required' : undefined,
      };
    }
    return validateTextDocument(doc, {
      runLlmNow: true,
      manual: true,
      selectionRange: params.selectionRange,
    });
  }
);

connection.onRequest(
  'aiQualityGate/auditGitDiff',
  async (params: { workspaceRoot: string; includeLlm?: boolean }) => {
    const settings = await getPrimarySettings();
    const openDocumentTexts = new Map<string, string>();
    for (const doc of documents.all()) {
      openDocumentTexts.set(doc.uri, doc.getText());
    }

    const activeCredential = resolveCredential(settings);
    const shouldUseLlm = Boolean(
      params.includeLlm && settings.llmProvider !== 'none' && activeCredential
    );

    emitStatus({
      state: 'auditing',
      message: shouldUseLlm ? 'Auditing git diff with AI...' : 'Auditing git diff...',
    });

    const result = await auditWorkspaceGitDiff(params.workspaceRoot, {
      openDocumentTexts,
      includeLlm: shouldUseLlm,
      llmConfig: shouldUseLlm
        ? {
            provider: settings.llmProvider,
            apiKey: activeCredential,
            endpointOverride: settings.cloudEndpoint,
            model: settings.llmModel,
            thinkingLevel: settings.llmProvider === 'managed' ? 'high' : undefined,
          }
        : undefined,
      logger: {
        info: (m: string) => connection.console.info(m),
        error: (m: string) => connection.console.error(m),
        warn: (m: string) => connection.console.warn(m),
      },
    });

    // Clear stale unopened diagnostics before publishing fresh results.
    clearUnopenedDiagnostics();
    for (const entry of result.entries) {
      const diags = entry.findings.map(findingToDiagnostic);
      if (!documents.get(entry.uri)) {
        if (diags.length > 0) {
          unopenedDiagnosticUris.add(entry.uri);
          connection.sendDiagnostics({ uri: entry.uri, diagnostics: diags });
        }
      } else {
        connection.sendDiagnostics({ uri: entry.uri, diagnostics: diags });
      }
    }

    if (result.llmError) {
      emitStatus({
        state:
          result.llmErrorCode === 'quota_exceeded' || result.llmErrorCode === 'payg_cap_reached'
            ? 'quota_exceeded'
            : 'error',
        message: result.llmError,
        quota: result.quota,
        errorCode: result.llmErrorCode,
        upgradeUrl: result.upgradeUrl,
        billingPortalUrl: result.billingPortalUrl,
      });
    } else {
      emitStatus({ state: 'idle', quota: result.quota });
    }

    return {
      filesScanned: result.filesScanned,
      filesWithFindings: result.filesWithFindings,
      totalFindings: result.totalFindings,
      llmError: result.llmError,
      llmErrorCode: result.llmErrorCode,
    };
  }
);

connection.onRequest(
  'aiQualityGate/auditWorkspace',
  async (params: { workspaceRoot: string }) => {
    const openDocumentTexts = new Map<string, string>();
    for (const doc of documents.all()) {
      openDocumentTexts.set(doc.uri, doc.getText());
    }

    emitStatus({ state: 'auditing', message: 'Scanning workspace...' });
    const result = await auditWorkspaceAllFiles(params.workspaceRoot, {
      openDocumentTexts,
      logger: {
        info: (m: string) => connection.console.info(m),
        error: (m: string) => connection.console.error(m),
        warn: (m: string) => connection.console.warn(m),
      },
    });

    clearUnopenedDiagnostics();
    for (const entry of result.entries) {
      const diags = entry.findings.map(findingToDiagnostic);
      if (!documents.get(entry.uri)) {
        if (diags.length > 0) {
          unopenedDiagnosticUris.add(entry.uri);
          connection.sendDiagnostics({ uri: entry.uri, diagnostics: diags });
        }
      } else {
        connection.sendDiagnostics({ uri: entry.uri, diagnostics: diags });
      }
    }

    emitStatus({ state: 'idle' });
    return {
      filesScanned: result.filesScanned,
      filesWithFindings: result.filesWithFindings,
      totalFindings: result.totalFindings,
    };
  }
);

connection.onRequest('aiQualityGate/clearUnopenedDiagnostics', () => {
  return { cleared: clearUnopenedDiagnostics() };
});

connection.onRequest('aiQualityGate/refreshQuota', async () => {
  const quota = await refreshQuotaInternal();
  return { quota };
});

// Register Code Action Provider — context-aware quick fixes per diagnostic.
connection.onCodeAction((params) => {
  const codeActions: CodeAction[] = [];
  const uri = params.textDocument.uri;
  const document = documents.get(uri);
  const fullText = document?.getText() ?? '';
  const filePath = uriToPath(uri);
  const isPackageJsonDoc = filePath ? path.basename(filePath) === 'package.json' : false;

  const gateDiagnostics = params.context.diagnostics.filter(d => d.source === 'ai-quality-gate');

  for (const diagnostic of gateDiagnostics) {
    const data = (diagnostic.data ?? {}) as DiagnosticData;
    const ruleId = data.ruleId || String(diagnostic.code ?? 'all');
    const packageName = data.packageName;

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
    } else if (diagnostic.code === 'ai-cheat' && document && diagnostic.range.start.line === diagnostic.range.end.line) {
      const line = diagnostic.range.start.line;
      const lineText = document.getText({
        start: { line, character: 0 },
        end: { line, character: Number.MAX_SAFE_INTEGER },
      });
      const fix = buildAiCheatQuickFix(
        lineText,
        ruleId,
        diagnostic.range.start.character,
        diagnostic.range.end.character
      );
      if (fix) {
        codeActions.push({
          title: fix.title,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: {
                    start: { line, character: fix.edit.startChar },
                    end: { line, character: fix.edit.endChar },
                  },
                  newText: fix.edit.newText,
                },
              ],
            },
          },
        });
      }
    }

    // Slopsquat / package.json dependency removal quick fix.
    if (diagnostic.code === 'slopsquat' && isPackageJsonDoc && document) {
      const removeEdit = buildRemovePackageJsonDepEdit(fullText, diagnostic.range.start.line);
      if (removeEdit) {
        codeActions.push({
          title: packageName
            ? `AI Quality Gate: Remove suspicious dependency '${packageName}'`
            : 'AI Quality Gate: Remove suspicious dependency',
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [
                {
                  range: {
                    start: { line: removeEdit.startLine, character: removeEdit.startChar },
                    end: { line: removeEdit.endLine, character: removeEdit.endChar },
                  },
                  newText: removeEdit.newText,
                },
              ],
            },
          },
        });
      }
    }

    // Allow package in `.codegate.json` for slopsquat and unknown import findings.
    if ((diagnostic.code === 'slopsquat' || diagnostic.code === 'import') && packageName) {
      codeActions.push({
        title: `AI Quality Gate: Allow '${packageName}' in .codegate.json`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        command: {
          title: `Allow '${packageName}' in .codegate.json`,
          command: 'aiQualityGate.allowPackageInConfig',
          arguments: [uri, packageName],
        },
      });
    }

    // Reason-required inline & file suppression quick fixes (not valid inside JSON files).
    if (document && !isPackageJsonDoc) {
      const lineSuppress = buildLineSuppressionEdit(fullText, diagnostic.range.start.line, ruleId);
      codeActions.push({
        title: `AI Quality Gate: Suppress '${ruleId}' on this line (add justification)`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [uri]: [
              {
                range: {
                  start: { line: lineSuppress.startLine, character: lineSuppress.startChar },
                  end: { line: lineSuppress.endLine, character: lineSuppress.endChar },
                },
                newText: lineSuppress.newText,
              },
            ],
          },
        },
      });

      const fileSuppress = buildFileSuppressionEdit(fullText, ruleId);
      codeActions.push({
        title: `AI Quality Gate: Suppress '${ruleId}' in this file (add justification)`,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        edit: {
          changes: {
            [uri]: [
              {
                range: {
                  start: { line: fileSuppress.startLine, character: fileSuppress.startChar },
                  end: { line: fileSuppress.endLine, character: fileSuppress.endChar },
                },
                newText: fileSuppress.newText,
              },
            ],
          },
        },
      });
    }
  }

  // Offer "Copy Fix Prompt for Coding Agent" whenever any AI Quality Gate diagnostic is selected.
  if (gateDiagnostics.length > 0) {
    codeActions.push({
      title: 'AI Quality Gate: Copy fix prompt for coding agent',
      kind: CodeActionKind.QuickFix,
      diagnostics: gateDiagnostics,
      command: {
        title: 'Copy fix prompt for coding agent',
        command: 'aiQualityGate.copyAgentPrompt',
        arguments: [uri],
      },
    });
  }

  return codeActions;
});

documents.listen(connection);
connection.listen();
