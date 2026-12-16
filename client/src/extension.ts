import * as path from 'path';
import {
  commands,
  ConfigurationTarget,
  ExtensionContext,
  window,
  workspace,
} from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from 'vscode-languageclient/node';

const SECRET_KEY = 'aiQualityGate.apiKey';
const LSP_SET_API_METHOD = 'aiQualityGate/setApiKey';

let client: LanguageClient | undefined;

async function pushApiKeyToServer(context: ExtensionContext): Promise<void> {
  if (!client) {
    return;
  }
  const apiKey = (await context.secrets.get(SECRET_KEY)) ?? '';
  await client.sendNotification(LSP_SET_API_METHOD, { apiKey });
}

async function migratePlaintextApiKey(context: ExtensionContext): Promise<void> {
  const existingSecret = await context.secrets.get(SECRET_KEY);
  if (existingSecret) {
    return;
  }
  const config = workspace.getConfiguration('aiQualityGate');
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

  await context.secrets.store(SECRET_KEY, legacyKey);
  if (inspected?.globalValue) {
    await config.update('apiKey', undefined, ConfigurationTarget.Global);
  }
  if (inspected?.workspaceValue) {
    await config.update('apiKey', undefined, ConfigurationTarget.Workspace);
  }
  void window.showInformationMessage('AI Quality Gate: API key moved to secure SecretStorage.');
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

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'typescript' },
      { scheme: 'file', language: 'javascript' },
      { scheme: 'file', language: 'typescriptreact' },
      { scheme: 'file', language: 'javascriptreact' },
      { scheme: 'file', language: 'json', pattern: '**/package.json' },
      { scheme: 'file', language: 'jsonc', pattern: '**/package.json' },
    ],
  };

  client = new LanguageClient(
    'aiQualityGate',
    'AI Quality Gate Server',
    serverOptions,
    clientOptions
  );

  context.subscriptions.push(
    commands.registerCommand('aiQualityGate.setApiKey', async () => {
      const value = await window.showInputBox({
        prompt: 'Enter API key for AI Quality Gate LLM provider',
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
      await context.secrets.store(SECRET_KEY, trimmed);
      void window.showInformationMessage('AI Quality Gate: API key saved securely.');
    }),

    commands.registerCommand('aiQualityGate.clearApiKey', async () => {
      await context.secrets.delete(SECRET_KEY);
      void window.showInformationMessage('AI Quality Gate: Stored API key cleared.');
    }),

    context.secrets.onDidChange((e) => {
      if (e.key === SECRET_KEY) {
        void pushApiKeyToServer(context);
      }
    })
  );

  await client.start();
  await pushApiKeyToServer(context);
  void migratePlaintextApiKey(context);
}

export function deactivate(): Thenable<void> | undefined {
  if (!client) {
    return undefined;
  }
  return client.stop();
}
