import {
  Disposable,
  MarkdownString,
  StatusBarAlignment,
  StatusBarItem,
  ThemeColor,
  window,
} from 'vscode';
import type { LlmErrorCode, LlmProvider, ManagedQuotaSnapshot } from '../../server/src/llm';

export type GateAuditState = 'idle' | 'auditing' | 'error' | 'quota_exceeded';

export interface StatusBarViewModel {
  auditMode: string;
  llmProvider: LlmProvider;
  hasManagedToken: boolean;
  hasByokKey: boolean;
  state: GateAuditState;
  statusMessage?: string;
  quota?: ManagedQuotaSnapshot;
  errorCode?: LlmErrorCode;
}

export function formatMicrosAsUsd(micros: number): string {
  const dollars = Math.max(0, micros) / 1_000_000;
  return `$${dollars.toFixed(2)}`;
}

function shortAuditMode(mode: string): string {
  switch (mode) {
    case 'changedLines':
      return 'Diff';
    case 'gitDiff':
      return 'Git';
    default:
      return 'Full';
  }
}

export class GateStatusBar implements Disposable {
  private readonly item: StatusBarItem;
  private model: StatusBarViewModel = {
    auditMode: 'fullDocument',
    llmProvider: 'none',
    hasManagedToken: false,
    hasByokKey: false,
    state: 'idle',
  };

  constructor() {
    this.item = window.createStatusBarItem(StatusBarAlignment.Right, 100);
    this.item.command = 'aiQualityGate.openMenu';
    this.render();
    this.item.show();
  }

  public update(patch: Partial<StatusBarViewModel>): void {
    this.model = { ...this.model, ...patch };
    this.render();
  }

  public getSnapshot(): StatusBarViewModel {
    return this.model;
  }

  private render(): void {
    const m = this.model;
    const modeTag = shortAuditMode(m.auditMode);
    this.item.backgroundColor = undefined;

    if (m.state === 'auditing') {
      this.item.text = `$(sync~spin) Gate: Reviewing…`;
    } else if (m.llmProvider === 'managed') {
      if (!m.hasManagedToken) {
        this.item.text = `$(shield) Gate: Sign In (${modeTag})`;
      } else if (m.state === 'quota_exceeded') {
        this.item.text = `$(warning) Gate Pro: Limit Reached`;
        this.item.backgroundColor = new ThemeColor('statusBarItem.warningBackground');
      } else if (m.quota) {
        if (m.quota.plan !== 'pro' || m.quota.status !== 'active') {
          this.item.text = `$(shield) Gate: Upgrade ($10/mo)`;
        } else {
          const remaining = Math.max(
            0,
            m.quota.includedGrantMicros - m.quota.includedUsedMicros
          );
          if (remaining > 0) {
            this.item.text = `$(shield) Gate Pro: ${formatMicrosAsUsd(remaining)} left`;
          } else if (m.quota.paygEnabled) {
            this.item.text = `$(shield) Gate PAYG: ${formatMicrosAsUsd(m.quota.paygUsedMicros)} / ${formatMicrosAsUsd(m.quota.paygCapMicros)}`;
          } else {
            this.item.text = `$(warning) Gate Pro: $0.00 left`;
            this.item.backgroundColor = new ThemeColor('statusBarItem.warningBackground');
          }
        }
      } else {
        this.item.text = `$(shield) Gate Pro (${modeTag})`;
      }
    } else if (m.llmProvider !== 'none') {
      const label = m.hasByokKey ? m.llmProvider : `${m.llmProvider} (no key)`;
      this.item.text = `$(shield) Gate: ${modeTag} · ${label}`;
    } else {
      this.item.text = `$(shield) Gate: ${modeTag}`;
    }

    if (m.state === 'error' && m.statusMessage) {
      this.item.backgroundColor = new ThemeColor('statusBarItem.errorBackground');
    }

    const md = new MarkdownString(undefined, true);
    md.isTrusted = true;
    md.appendMarkdown(`**AI Quality Gate**\n\n`);
    md.appendMarkdown(`- **Audit Scope:** \`${m.auditMode}\`\n`);
    md.appendMarkdown(`- **AI Provider:** \`${m.llmProvider}\`\n`);

    if (m.llmProvider === 'managed' && m.quota) {
      const remaining = Math.max(0, m.quota.includedGrantMicros - m.quota.includedUsedMicros);
      md.appendMarkdown(`- **Plan:** ${m.quota.plan === 'pro' ? 'Pro ($10/mo · Gemini 4 Neon High)' : 'Free (Local Checks)'} (${m.quota.status})\n`);
      if (m.quota.plan === 'pro') {
        md.appendMarkdown(
          `- **Monthly Credits:** ${formatMicrosAsUsd(remaining)} remaining of ${formatMicrosAsUsd(m.quota.includedGrantMicros)}\n`
        );
        md.appendMarkdown(
          `- **Pay-As-You-Go Overage:** ${
            m.quota.paygEnabled
              ? `Enabled (${formatMicrosAsUsd(m.quota.paygUsedMicros)} / ${formatMicrosAsUsd(m.quota.paygCapMicros)} cap)`
              : 'Off (falls back to local checks at $0.00)'
          }\n`
        );
        if (m.quota.periodEnd) {
          md.appendMarkdown(`- **Cycle Resets:** ${m.quota.periodEnd.slice(0, 10)}\n`);
        }
      }
    }

    if (m.statusMessage && (m.state === 'error' || m.state === 'quota_exceeded')) {
      md.appendMarkdown(`\n$(warning) ${m.statusMessage}\n`);
    }

    md.appendMarkdown(`\n_Click to open AI Quality Gate controls_`);
    this.item.tooltip = md;
  }

  public dispose(): void {
    this.item.dispose();
  }
}
