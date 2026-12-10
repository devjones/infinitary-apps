import * as m from "@shared/i18n/messages.generated";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { type QuotaProviderView, type QuotaSnapshotView, servedProviderOf } from "@shared/quota";

/**
 * What a panel, a card and the published views call each account
 * (`QuotaProviderView.panelAccountLabel`; docs/personal-panels.md, "The
 * app's own data: the reads a panel declares"). The vault renames a Claude account to the email its
 * client reports on every read (`AccountVault.noteCredentialRead`), so a
 * Claude row is named by its place among the vault's Claude accounts, in the
 * order Settings lists them, paused ones counted: the second stays
 * "Account 2" while the first is paused. Every other row keeps its
 * `accountLabel`, the name the person gave or kept. A Claude row whose
 * account the vault no longer lists gets no name rather than its email.
 */
export function stampPanelAccountLabels(
  snapshot: QuotaSnapshotView,
  claudeAccountIds: readonly string[],
): QuotaSnapshotView {
  return {
    ...snapshot,
    providers: snapshot.providers.map((row) => stampRow(row, claudeAccountIds)),
  };
}

function stampRow(row: QuotaProviderView, claudeAccountIds: readonly string[]): QuotaProviderView {
  const { panelAccountLabel: _was, ...rest } = row;
  if (servedProviderOf(row.provider) !== CLAUDE_PROVIDER_ID) {
    return row.accountLabel === undefined ? rest : { ...rest, panelAccountLabel: row.accountLabel };
  }
  const place = row.accountId === undefined ? -1 : claudeAccountIds.indexOf(row.accountId);
  if (place < 0) return rest;
  return { ...rest, panelAccountLabel: m.accountsPanelPlace({ number: String(place + 1) }) };
}
