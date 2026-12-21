import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  commands,
  ConfigurationTarget,
  DiagnosticSeverity,
  env,
  ExtensionContext,
  languages,
  ProgressLocation,
  QuickPickItem,
  Uri,
  window,
  workspace,
} from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from 'vscode-languageclient/node';
import {
  createManagedBillingSession,
  LlmErrorCode,
  LlmProvider,
  ManagedQuotaSnapshot,
  resolveManagedBaseUrl,
  updateManagedPaygSettings,
} from '../../server/src/llm';
import {
  AgentPromptDiagnostic,
  buildAgentFixPrompt,
  buildAllowPackageConfigEdit,
} from '../../server/src/quickFix';
import { formatMicrosAsUsd, GateAuditState, GateStatusBar } from './statusBar';

const SECRET_BYOK_KEY = 'aiQualityGate.apiKey';
const SECRET_MANAGED_TOKEN = 'aiQualityGate.managedToken';
const LSP_SET_API_METHOD = 'aiQualityGate/setApiKey';
const LSP_SET_MANAGED_TOKEN_METHOD = 'aiQualityGate/setManagedToken';

let client: LanguageClient | undefined;
let statusBar: GateStatusBar | undefined;
let pendingOAuthState: string | undefined;
let lastQuotaToastAt = 0;

interface ServerStatusUpdate {
  state: GateAuditState;
  message?: string;
  quota?: ManagedQuotaSnapshot;
  errorCode?: LlmErrorCode;
  upgradeUrl?: string;
  billingPortalUrl?: string;
}

function getGateConfig() {
  return workspace.getConfiguration('aiQualityGate');
}

function getManagedBaseUrl(): string {
  const override = getGateConfig().get<string>('cloudEndpoint', '');
  return resolveManagedBaseUrl(override);
}

async function syncStatusBarFromConfig(context: ExtensionContext): Promise<void> {
  if (!statusBar) {
    return;
  }
  const cfg = getGateConfig();
  const auditMode = cfg.get<string>('auditMode', 'fullDocument');
  const llmProvider = cfg.get<LlmProvider>('llmProvider', 'none');
  const legacyKey = cfg.get<string>('apiKey', '').trim();
  const [byokKey, managedToken] = await Promise.all([
    context.secrets.get(SECRET_BYOK_KEY),
    context.secrets.get(SECRET_MANAGED_TOKEN),
  ]);
  statusBar.update({
    auditMode,
    llmProvider,
    hasByokKey: Boolean((byokKey ?? '').trim() || legacyKey),
    hasManagedToken: Boolean((managedToken ?? '').trim()),
  });
}

async function pushSecretsToServer(context: ExtensionContext): Promise<void> {
  if (!client) {
    return;
  }
  const [apiKey, managedToken] = await Promise.all([
    context.secrets.get(SECRET_BYOK_KEY),
    context.secrets.get(SECRET_MANAGED_TOKEN),
  ]);
  await client.sendNotification(LSP_SET_API_METHOD, { apiKey: apiKey ?? '' });
  await client.sendNotification(LSP_SET_MANAGED_TOKEN_METHOD, { token: managedToken ?? '' });
  await syncStatusBarFromConfig(context);
}

async function migratePlaintextApiKey(context: ExtensionContext): Promise<void> {
  const existingSecret = await context.secrets.get(SECRET_BYOK_KEY);
  if (existingSecret) {
    return;
  }
  const config = getGateConfig();
  const inspected = config.inspect<string>('apiKey');
  const legacyKey = (inspected?.workspaceValue || inspected?.globalValue || '').trim();
  if (!legacyKey) {
    return;
  }

  const choice = await window.showWarningMessage(
    'AI Quality Gate found a plaintext API key in your VS Code settings. Move it to secure SecretStorage?',
    'Move to Secure Storage',
    'Dismiss'
  );
  if (choice !== 'Move to Secure Storage') {
    return;
  }

  await context.secrets.store(SECRET_BYOK_KEY, legacyKey);
  if (inspected?.globalValue) {
    await config.update('apiKey', undefined, ConfigurationTarget.Global);
  }
  if (inspected?.workspaceValue) {
    await config.update('apiKey', undefined, ConfigurationTarget.Workspace);
  }
  void window.showInformationMessage('AI Quality Gate: API key moved to secure SecretStorage.');
}

async function handleQuotaOrBillingAlert(
  context: ExtensionContext,
  update: ServerStatusUpdate
): Promise<void> {
  const now = Date.now();
  // Throttle repeated alerts when saving multiple times while at quota limit.
  if (now - lastQuotaToastAt < 60_000) {
    return;
  }
  lastQuotaToastAt = now;

  if (update.errorCode === 'quota_exceeded') {
    const choice = await window.showWarningMessage(
      'AI Quality Gate Pro: Monthly $10 included AI credits used. Local checks remain active.',
      'Enable Pay-As-You-Go ($25 cap)',
      'Manage Billing',
      'Local Checks Only'
    );
    if (choice === 'Enable Pay-As-You-Go ($25 cap)') {
      await enablePaygWithCap(context, 25_000_000);
    } else if (choice === 'Manage Billing') {
      await commands.executeCommand('aiQualityGate.manageBilling');
    } else if (choice === 'Local Checks Only') {
      await getGateConfig().update('llmProvider', 'none', ConfigurationTarget.Global);
    }
  } else if (update.errorCode === 'payg_cap_reached') {
    const choice = await window.showWarningMessage(
      'AI Quality Gate Pro: Monthly Pay-As-You-Go spend cap reached. Local checks remain active.',
      'Raise Spend Cap',
      'Manage Billing'
    );
    if (choice === 'Raise Spend Cap') {
      await promptForPaygCap(context);
    } else if (choice === 'Manage Billing') {
      await commands.executeCommand('aiQualityGate.manageBilling');
    }
  } else if (update.errorCode === 'subscription_required') {
    const choice = await window.showInformationMessage(
      'AI Quality Gate Pro ($10/mo with Gemini 4 Neon High) requires an active subscription.',
      'Subscribe ($10/mo)',
      'Use BYOK / Local'
    );
    if (choice === 'Subscribe ($10/mo)') {
      await openCheckoutOrPortal(context, 'checkout');
    }
  } else if (update.errorCode === 'auth_required') {
    const choice = await window.showWarningMessage(
      'AI Quality Gate Pro session expired or not signed in.',
      'Sign In'
    );
    if (choice === 'Sign In') {
      await commands.executeCommand('aiQualityGate.signInManaged');
    }
  }
}

async function enablePaygWithCap(context: ExtensionContext, capMicros: number): Promise<void> {
  const token = (await context.secrets.get(SECRET_MANAGED_TOKEN)) ?? '';
  if (!token) {
    void window.showWarningMessage('AI Quality Gate: Sign in to Managed Pro first.');
    return;
  }
  const res = await updateManagedPaygSettings(
    token,
    { paygEnabled: true, paygCapMicros: capMicros },
    getManagedBaseUrl()
  );
  if (res.ok) {
    statusBar?.update({ state: 'idle', quota: res.quota, statusMessage: undefined });
    void window.showInformationMessage(
      `AI Quality Gate Pro: Pay-As-You-Go enabled with a ${formatMicrosAsUsd(res.quota.paygCapMicros)} monthly cap.`
    );
  } else {
    void window.showErrorMessage(`AI Quality Gate: ${res.error}`);
  }
}

async function promptForPaygCap(context: ExtensionContext): Promise<void> {
  const token = (await context.secrets.get(SECRET_MANAGED_TOKEN)) ?? '';
  if (!token) {
    void window.showWarningMessage('AI Quality Gate: Sign in to Managed Pro first.');
    return;
  }
  const input = await window.showInputBox({
    prompt: 'Monthly Pay-As-You-Go spend cap in USD (enter 0 to disable PAYG overage)',
    value: '25',
    validateInput: (val) => {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0 || n > 1000) {
        return 'Enter a dollar amount between 0 and 1000';
      }
      return undefined;
    },
  });
  if (input === undefined) {
    return;
  }
  const dollars = Number(input);
  const paygEnabled = dollars > 0;
  const paygCapMicros = Math.round(dollars * 1_000_000);
  const res = await updateManagedPaygSettings(
    token,
    { paygEnabled, paygCapMicros },
    getManagedBaseUrl()
  );
  if (res.ok) {
    statusBar?.update({ state: 'idle', quota: res.quota, statusMessage: undefined });
    void window.showInformationMessage(
      paygEnabled
        ? `AI Quality Gate Pro: PAYG cap set to ${formatMicrosAsUsd(paygCapMicros)}/month.`
        : 'AI Quality Gate Pro: Pay-As-You-Go overage disabled (safe $10/mo cap).'
    );
  } else {
    void window.showErrorMessage(`AI Quality Gate: ${res.error}`);
  }
}

async function openCheckoutOrPortal(
  context: ExtensionContext,
  kind: 'checkout' | 'portal'
): Promise<void> {
  const token = (await context.secrets.get(SECRET_MANAGED_TOKEN)) ?? '';
  if (!token) {
    void window.showWarningMessage('AI Quality Gate: Sign in first to manage your subscription.');
    await commands.executeCommand('aiQualityGate.signInManaged');
    return;
  }
  const res = await createManagedBillingSession(token, kind, getManagedBaseUrl());
  if (res.ok) {
    await env.openExternal(Uri.parse(res.url));
  } else {
    void window.showErrorMessage(`AI Quality Gate: ${res.error}`);
  }
}

function resolveWorkspaceRoot(uri?: Uri): string | undefined {
  if (uri) {
    const folder = workspace.getWorkspaceFolder(uri);
    if (folder) {
      return folder.uri.fsPath;
    }
  }
  const activeUri = window.activeTextEditor?.document.uri;
  if (activeUri) {
    const folder = workspace.getWorkspaceFolder(activeUri);
    if (folder) {
      return folder.uri.fsPath;
    }
  }
  return workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export async function activate(context: ExtensionContext): Promise<void> {
  const serverModule = context.asAbsolutePath(path.join('dist', 'server.js'));

  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ['--nolazy', '--inspect=6009'] },
    },
  };

  const configWatcher = workspace.createFileSystemWatcher('**/.codegate.json');

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'typescript' },
      { scheme: 'file', language: 'javascript' },
      { scheme: 'file', language: 'typescriptreact' },
      { scheme: 'file', language: 'javascriptreact' },
      { scheme: 'file', language: 'json', pattern: '**/package.json' },
      { scheme: 'file', language: 'jsonc', pattern: '**/package.json' },
    ],
    synchronize: {
      fileEvents: configWatcher,
    },
  };

  client = new LanguageClient(
    'aiQualityGate',
    'AI Quality Gate Server',
    serverOptions,
    clientOptions
  );

  statusBar = new GateStatusBar();

  context.subscriptions.push(
    configWatcher,
    statusBar,

    // OAuth / token callback URI handler (`vscode://friedcode.ai-quality-gate/auth-callback?token=...&state=...`).
    window.registerUriHandler({
      async handleUri(uri: Uri) {
        if (uri.path !== '/auth-callback') {
          return;
        }
        const params = new URLSearchParams(uri.query);
        const token = (params.get('token') ?? '').trim();
        const state = params.get('state') ?? '';
        if (!token || !token.startsWith('cg_live_')) {
          void window.showErrorMessage('AI Quality Gate: Invalid authentication callback token.');
          return;
        }
        if (pendingOAuthState && state !== pendingOAuthState) {
          void window.showErrorMessage(
            'AI Quality Gate: Authentication state mismatch — please retry signing in.'
          );
          return;
        }
        pendingOAuthState = undefined;
        await context.secrets.store(SECRET_MANAGED_TOKEN, token);
        await getGateConfig().update('llmProvider', 'managed', ConfigurationTarget.Global);
        void window.showInformationMessage(
          'AI Quality Gate: Signed in to Managed Pro! Active provider set to managed.'
        );
      },
    }),

    workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aiQualityGate')) {
        void syncStatusBarFromConfig(context);
      }
    }),

    commands.registerCommand('aiQualityGate.openMenu', async () => {
      const snap = statusBar?.getSnapshot();
      const items: Array<QuickPickItem & { action: () => Promise<void> }> = [
        {
          label: '$(sparkle) Deep Review Current File (AI)',
          description: 'Run semantic review on the active file now',
          action: async () => {
            await commands.executeCommand('aiQualityGate.reviewFile');
          },
        },
        {
          label: '$(selection) Deep Review Selection (AI)',
          description: 'Review only the highlighted lines + surrounding context',
          action: async () => {
            await commands.executeCommand('aiQualityGate.reviewSelection');
          },
        },
        {
          label: '$(git-compare) Audit Changed Files (Git Diff)',
          description: 'Scan all modified/untracked files including unopened files',
          action: async () => {
            await commands.executeCommand('aiQualityGate.auditGitDiff');
          },
        },
        {
          label: '$(folder-opened) Audit Entire Workspace',
          description: 'Run local AST, secret & slopsquat checks across all files',
          action: async () => {
            await commands.executeCommand('aiQualityGate.auditWorkspace');
          },
        },
        {
          label: '$(copy) Copy Fix Prompt for Coding Agent',
          description: 'Copy current file findings formatted for Claude Code / Cursor / Copilot',
          action: async () => {
            await commands.executeCommand('aiQualityGate.copyAgentPrompt');
          },
        },
        {
          label: `$(settings-gear) Switch Audit Scope (Current: ${snap?.auditMode ?? 'fullDocument'})`,
          description: 'Toggle between fullDocument, changedLines, and gitDiff',
          action: async () => {
            const picked = await window.showQuickPick(
              [
                { label: 'fullDocument', description: 'Audit the entire open document' },
                { label: 'changedLines', description: 'Only surface findings on lines changed since open/save' },
                { label: 'gitDiff', description: 'Only surface findings on lines differing from git HEAD' },
              ],
              { placeHolder: 'Select AI Quality Gate audit scope' }
            );
            if (picked) {
              await getGateConfig().update('auditMode', picked.label, ConfigurationTarget.Global);
            }
          },
        },
        {
          label: '$(clear-all) Clear Unopened File Diagnostics',
          description: 'Remove Problems entries from background workspace/git scans',
          action: async () => {
            await commands.executeCommand('aiQualityGate.clearUnopenedDiagnostics');
          },
        },
      ];

      if (snap?.hasManagedToken) {
        items.push(
          {
            label: '$(credit-card) Manage Pro Billing & Pay-As-You-Go Cap',
            description: 'Subscribe ($10/mo), toggle PAYG cap, or open Stripe portal',
            action: async () => {
              await commands.executeCommand('aiQualityGate.manageBilling');
            },
          },
          {
            label: '$(refresh) Refresh Pro Credit Balance',
            description: 'Fetch latest monthly quota from api.codegate.friedcode.au',
            action: async () => {
              await client?.sendRequest('aiQualityGate/refreshQuota');
            },
          },
          {
            label: '$(sign-out) Sign Out of Managed Pro',
            action: async () => {
              await commands.executeCommand('aiQualityGate.signOutManaged');
            },
          }
        );
      } else {
        items.push({
          label: '$(account) Sign In / Subscribe to Managed Pro ($10/mo)',
          description: 'Zero-setup Gemini 4 Neon High reviews + opt-in PAYG',
          action: async () => {
            await commands.executeCommand('aiQualityGate.signInManaged');
          },
        });
      }

      items.push({
        label: '$(key) Set BYOK API Key',
        description: 'Store your own Claude, OpenAI, or Gemini API key in SecretStorage',
        action: async () => {
          await commands.executeCommand('aiQualityGate.setApiKey');
        },
      });

      const chosen = await window.showQuickPick(items, {
        title: 'AI Quality Gate Controls',
        placeHolder: 'Choose an action',
      });
      if (chosen) {
        await chosen.action();
      }
    }),

    commands.registerCommand('aiQualityGate.reviewFile', async () => {
      const editor = window.activeTextEditor;
      if (!editor || !client) {
        void window.showInformationMessage('AI Quality Gate: Open a JS/TS file to review.');
        return;
      }
      const res: any = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: `AI Quality Gate: Deep reviewing ${path.basename(editor.document.fileName)}…`,
          cancellable: false,
        },
        () => client!.sendRequest('aiQualityGate/reviewDocument', { uri: editor.document.uri.toString() })
      );
      if (res?.ok) {
        void window.showInformationMessage(
          `AI Quality Gate: Review complete — ${res.llmFindingsCount} AI finding(s), ${res.findingsCount} total.`
        );
      } else if (res?.error) {
        void window.showWarningMessage(`AI Quality Gate: ${res.error}`);
      }
    }),

    commands.registerCommand('aiQualityGate.reviewSelection', async () => {
      const editor = window.activeTextEditor;
      if (!editor || !client) {
        void window.showInformationMessage('AI Quality Gate: Select code in an open file first.');
        return;
      }
      const sel = editor.selection;
      if (sel.isEmpty) {
        await commands.executeCommand('aiQualityGate.reviewFile');
        return;
      }
      const res: any = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: `AI Quality Gate: Deep reviewing lines ${sel.start.line + 1}-${sel.end.line + 1}…`,
          cancellable: false,
        },
        () =>
          client!.sendRequest('aiQualityGate/reviewDocument', {
            uri: editor.document.uri.toString(),
            selectionRange: { startLine: sel.start.line, endLine: sel.end.line },
          })
      );
      if (res?.ok) {
        void window.showInformationMessage(
          `AI Quality Gate: Selection review complete — ${res.llmFindingsCount} AI finding(s).`
        );
      } else if (res?.error) {
        void window.showWarningMessage(`AI Quality Gate: ${res.error}`);
      }
    }),

    commands.registerCommand('aiQualityGate.auditGitDiff', async () => {
      const root = resolveWorkspaceRoot();
      if (!root || !client) {
        void window.showWarningMessage('AI Quality Gate: Open a workspace folder first.');
        return;
      }
      const provider = getGateConfig().get<LlmProvider>('llmProvider', 'none');
      let includeLlm = false;
      if (provider !== 'none') {
        const mode = await window.showQuickPick(
          [
            {
              label: 'Local + AI Deep Review (Diff-Scoped)',
              description: `Run deterministic checks plus ${provider} semantic review on changed hunks`,
              llm: true,
            },
            {
              label: 'Local Checks Only (Fast & Free)',
              description: 'Run AST, secret, AI-cheat, and slopsquat checks across changed files',
              llm: false,
            },
          ],
          { placeHolder: 'Choose git diff audit depth' }
        );
        if (!mode) {
          return;
        }
        includeLlm = mode.llm;
      }

      const summary: any = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: includeLlm
            ? 'AI Quality Gate: Auditing changed files (local + AI)…'
            : 'AI Quality Gate: Auditing changed files (git diff)…',
          cancellable: false,
        },
        () =>
          client!.sendRequest('aiQualityGate/auditGitDiff', {
            workspaceRoot: root,
            includeLlm,
          })
      );
      if (summary) {
        void window.showInformationMessage(
          `AI Quality Gate: Scanned ${summary.filesScanned} changed file(s) — ${summary.totalFindings} finding(s) across ${summary.filesWithFindings} file(s).`
        );
        if (summary.totalFindings > 0) {
          void commands.executeCommand('workbench.actions.view.problems');
        }
      }
    }),

    commands.registerCommand('aiQualityGate.auditWorkspace', async () => {
      const root = resolveWorkspaceRoot();
      if (!root || !client) {
        void window.showWarningMessage('AI Quality Gate: Open a workspace folder first.');
        return;
      }
      const summary: any = await window.withProgress(
        {
          location: ProgressLocation.Notification,
          title: 'AI Quality Gate: Scanning workspace files…',
          cancellable: false,
        },
        () => client!.sendRequest('aiQualityGate/auditWorkspace', { workspaceRoot: root })
      );
      if (summary) {
        void window.showInformationMessage(
          `AI Quality Gate: Workspace scan complete — ${summary.totalFindings} finding(s) across ${summary.filesWithFindings}/${summary.filesScanned} file(s).`
        );
        if (summary.totalFindings > 0) {
          void commands.executeCommand('workbench.actions.view.problems');
        }
      }
    }),

    commands.registerCommand('aiQualityGate.clearUnopenedDiagnostics', async () => {
      if (!client) {
        return;
      }
      const res: any = await client.sendRequest('aiQualityGate/clearUnopenedDiagnostics');
      void window.showInformationMessage(
        `AI Quality Gate: Cleared diagnostics for ${res?.cleared ?? 0} unopened file(s).`
      );
    }),

    commands.registerCommand('aiQualityGate.copyAgentPrompt', async (targetUriArg?: string) => {
      const targetUri = targetUriArg
        ? Uri.parse(targetUriArg)
        : window.activeTextEditor?.document.uri;
      if (!targetUri) {
        void window.showInformationMessage('AI Quality Gate: Open a file with diagnostics first.');
        return;
      }
      const diags = languages
        .getDiagnostics(targetUri)
        .filter((d) => d.source === 'ai-quality-gate');
      if (diags.length === 0) {
        void window.showInformationMessage('AI Quality Gate: No findings in this file.');
        return;
      }
      const doc = await workspace.openTextDocument(targetUri);
      const items: AgentPromptDiagnostic[] = diags.map((d) => ({
        line: d.range.start.line,
        endLine: d.range.end.line,
        ruleId: String(typeof d.code === 'object' ? d.code.value : d.code ?? 'code-gate'),
        severity:
          d.severity === DiagnosticSeverity.Error
            ? 1
            : d.severity === DiagnosticSeverity.Warning
              ? 2
              : 3,
        message: d.message,
      }));
      const root = resolveWorkspaceRoot(targetUri);
      const displayPath = root
        ? path.relative(root, targetUri.fsPath).split(path.sep).join('/')
        : path.basename(targetUri.fsPath);
      const prompt = buildAgentFixPrompt(displayPath, doc.getText(), items);
      await env.clipboard.writeText(prompt);
      void window.showInformationMessage(
        `AI Quality Gate: Copied fix prompt for ${items.length} finding(s) to clipboard.`
      );
    }),

    commands.registerCommand(
      'aiQualityGate.allowPackageInConfig',
      async (targetUriArg?: string, packageName?: string) => {
        if (!packageName) {
          return;
        }
        const targetUri = targetUriArg ? Uri.parse(targetUriArg) : undefined;
        const root = resolveWorkspaceRoot(targetUri) ?? (targetUri ? path.dirname(targetUri.fsPath) : undefined);
        if (!root) {
          void window.showErrorMessage('AI Quality Gate: Could not locate workspace folder for .codegate.json.');
          return;
        }
        const configPath = path.join(root, '.codegate.json');
        const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : undefined;
        const updated = buildAllowPackageConfigEdit(existing, packageName);
        fs.writeFileSync(configPath, updated, 'utf8');
        void window.showInformationMessage(
          `AI Quality Gate: Added '${packageName}' to allowPackages in .codegate.json.`
        );
      }
    ),

    commands.registerCommand('aiQualityGate.signInManaged', async () => {
      const choice = await window.showQuickPick(
        [
          {
            label: '$(globe) Sign In in Browser (Recommended)',
            description: `Authenticate via ${getManagedBaseUrl()} and return automatically`,
            mode: 'browser' as const,
          },
          {
            label: '$(key) Paste Access Token Manually',
            description: 'For headless/remote editors or existing CLI tokens (cg_live_...)',
            mode: 'manual' as const,
          },
        ],
        { title: 'AI Quality Gate Pro ($10/mo + Opt-In PAYG)', placeHolder: 'Select sign-in method' }
      );
      if (!choice) {
        return;
      }
      if (choice.mode === 'browser') {
        pendingOAuthState = crypto.randomBytes(16).toString('hex');
        const authUrl = `${getManagedBaseUrl()}/auth/start?scheme=${encodeURIComponent(env.uriScheme)}&state=${encodeURIComponent(pendingOAuthState)}`;
        await env.openExternal(Uri.parse(authUrl));
      } else {
        const token = await window.showInputBox({
          prompt: 'Paste your AI Quality Gate Pro token (cg_live_...)',
          password: true,
          ignoreFocusOut: true,
        });
        if (!token?.trim()) {
          return;
        }
        await context.secrets.store(SECRET_MANAGED_TOKEN, token.trim());
        await getGateConfig().update('llmProvider', 'managed', ConfigurationTarget.Global);
        void window.showInformationMessage('AI Quality Gate: Managed Pro token saved securely.');
      }
    }),

    commands.registerCommand('aiQualityGate.signOutManaged', async () => {
      await context.secrets.delete(SECRET_MANAGED_TOKEN);
      statusBar?.update({ hasManagedToken: false, quota: undefined, state: 'idle', statusMessage: undefined });
      if (getGateConfig().get<string>('llmProvider') === 'managed') {
        await getGateConfig().update('llmProvider', 'none', ConfigurationTarget.Global);
      }
      void window.showInformationMessage('AI Quality Gate: Signed out of Managed Pro.');
    }),

    commands.registerCommand('aiQualityGate.manageBilling', async () => {
      const snap = statusBar?.getSnapshot();
      const isPro = snap?.quota?.plan === 'pro' && snap.quota.status === 'active';
      const items: Array<QuickPickItem & { run: () => Promise<void> }> = [];

      if (!isPro) {
        items.push({
          label: '$(star-full) Subscribe to Pro ($10/month)',
          description: 'Includes $10/mo of Gemini 4 Neon High reviews (diff-scoped)',
          run: () => openCheckoutOrPortal(context, 'checkout'),
        });
      }

      items.push(
        {
          label: '$(dashboard) Configure Pay-As-You-Go Overage & Monthly Spend Cap',
          description: snap?.quota?.paygEnabled
            ? `Currently ON (${formatMicrosAsUsd(snap.quota.paygCapMicros)} cap)`
            : 'Currently OFF (safe $10/mo limit)',
          run: () => promptForPaygCap(context),
        },
        {
          label: '$(credit-card) Open Stripe Billing Portal',
          description: 'Update payment method, view invoices, or cancel anytime',
          run: () => openCheckoutOrPortal(context, 'portal'),
        }
      );

      const pick = await window.showQuickPick(items, {
        title: 'AI Quality Gate Pro Billing',
        placeHolder: 'Choose a billing action',
      });
      if (pick) {
        await pick.run();
      }
    }),

    commands.registerCommand('aiQualityGate.setApiKey', async () => {
      const value = await window.showInputBox({
        prompt: 'Enter BYOK API key for AI Quality Gate LLM provider (Claude, OpenAI, or Gemini)',
        password: true,
        ignoreFocusOut: true,
      });
      if (value === undefined) {
        return;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        void window.showWarningMessage(
          'AI Quality Gate: Empty key ignored. Use "AI Quality Gate: Clear API Key" to remove a saved key.'
        );
        return;
      }
      await context.secrets.store(SECRET_BYOK_KEY, trimmed);
      void window.showInformationMessage('AI Quality Gate: BYOK API key saved securely.');
    }),

    commands.registerCommand('aiQualityGate.clearApiKey', async () => {
      await context.secrets.delete(SECRET_BYOK_KEY);
      void window.showInformationMessage('AI Quality Gate: Stored BYOK API key cleared.');
    }),

    context.secrets.onDidChange((e) => {
      if (e.key === SECRET_BYOK_KEY || e.key === SECRET_MANAGED_TOKEN) {
        void pushSecretsToServer(context);
      }
    })
  );

  await client.start();

  client.onNotification('aiQualityGate/statusUpdate', (update: ServerStatusUpdate) => {
    statusBar?.update({
      state: update.state,
      statusMessage: update.message,
      quota: update.quota,
      errorCode: update.errorCode,
    });
    if (
      update.errorCode === 'quota_exceeded' ||
      update.errorCode === 'payg_cap_reached' ||
      update.errorCode === 'subscription_required' ||
      update.errorCode === 'auth_required'
    ) {
      void handleQuotaOrBillingAlert(context, update);
    }
  });

  await pushSecretsToServer(context);
  void migratePlaintextApiKey(context);
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) {
    return undefined;
  }
  return client.stop();
}
