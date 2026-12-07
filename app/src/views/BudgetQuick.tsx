import { useCallback, useEffect, useState } from 'react';
import type { BudgetSettings } from '../../../shared/budget.ts';
import { intlLocale, t } from '../../../shared/i18n.ts';
import type { Channel } from '../../../shared/types.ts';
import { base } from '../base.ts';
import { writeClipboard } from '../clipboard.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { Icon } from '../components/icons.tsx';
import { Toggle } from '../components/inputs.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Picker } from '../components/Picker.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { api, run, toast } from '../store.ts';

interface QuickToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
}
interface TelegramInfo {
  supported: boolean;
  status: { ok?: boolean; error?: string; at?: string };
}

const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
const copy = (text: string) =>
  void writeClipboard(text).then(
    () => toast(t('budget.quick.copied')),
    () => toast(t('budget.quick.copyFailed'), 'error'),
  );

/** 一句话记账：Telegram 机器人（复用 Telegram 通知渠道）与 iOS 快捷指令的记账令牌 */
export function BudgetQuick({ settings, channels, onSaved }: { settings: BudgetSettings; channels: Channel[]; onSaved: () => Promise<void> }) {
  const [tokens, setTokens] = useState<QuickToken[]>();
  const [info, setInfo] = useState<TelegramInfo>();
  const [created, setCreated] = useState<string>();
  const telegrams = channels.filter((c) => c.kind === 'telegram');
  const tg = settings.telegram;
  const channelId = tg?.channelId && telegrams.some((c) => c.id === tg.channelId) ? tg.channelId : telegrams[0]?.id;

  const load = useCallback(async () => {
    try {
      const [tk, ti] = await Promise.all([api<QuickToken[]>('/api/budget/tokens'), api<TelegramInfo>('/api/budget/telegram')]);
      setTokens(tk);
      setInfo(ti);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const saveTelegram = (next: { channelId: string; enabled: boolean }) =>
    run(async () => {
      await api('/api/budget/settings', { method: 'PUT', body: JSON.stringify({ telegram: next }) });
      await onSaved();
      await load();
    });

  const tgFoot = !info
    ? undefined
    : !info.supported
      ? t('budget.quick.tgUnsupported')
      : !telegrams.length
        ? t('budget.quick.tgNoChannel')
        : tg?.enabled && info.status.at
          ? info.status.ok === false
            ? t('budget.quick.tgError', { error: info.status.error ?? '', at: when(info.status.at) })
            : t('budget.quick.tgOk', { at: when(info.status.at) })
          : t('budget.quick.tgFoot');

  return (
    <>
      <Group title={t('budget.quick.tgTitle')} foot={tgFoot}>
        {telegrams.length > 0 && (
          <>
            <Cell label={t('budget.quick.tgChannel')}>
              <Picker
                value={channelId!}
                ariaLabel={t('budget.quick.tgChannel')}
                options={telegrams.map((c) => ({ value: c.id, label: c.name }))}
                onChange={(v) => void saveTelegram({ channelId: v, enabled: !!tg?.enabled })}
              />
            </Cell>
            <Cell label={t('budget.quick.tgEnable')}>
              <Toggle checked={!!tg?.enabled} onChange={(v) => void saveTelegram({ channelId: channelId!, enabled: v })} />
            </Cell>
            {tg?.enabled && (
              <Cell label={t('budget.quick.tgTest')}>
                <button
                  className="btn sm"
                  onClick={() =>
                    void run(async () => {
                      await api('/api/budget/telegram/test', { method: 'POST' });
                    }, t('budget.quick.tgSent'))
                  }
                >
                  <Icon name="chat" /> {t('budget.quick.tgSend')}
                </button>
              </Cell>
            )}
          </>
        )}
      </Group>

      <Group
        title={t('budget.quick.tokensTitle')}
        action={
          <button
            className="btn sm"
            onClick={() =>
              void run(async () => {
                const r = await api<{ token: string }>('/api/budget/tokens', {
                  method: 'POST',
                  body: JSON.stringify({ name: t('budget.quick.tokenDefault') }),
                });
                setCreated(r.token);
                await load();
              })
            }
          >
            <Icon name="plus" /> {t('budget.quick.newToken')}
          </button>
        }
        foot={t('budget.quick.tokensFoot')}
      >
        {tokens?.length === 0 && <Cell label={t('budget.quick.noTokens')} />}
        {tokens?.map((x) => (
          <Cell key={x.id} label={x.name} sub={`${x.prefix}… / ${when(x.createdAt)}`}>
            <ConfirmButton
              hint={t('budget.quick.revokeHint')}
              onConfirm={() =>
                void run(async () => {
                  await api(`/api/budget/tokens/${x.id}`, { method: 'DELETE' });
                  await load();
                }, t('budget.quick.revoked'))
              }
            >
              {t('budget.quick.revoke')}
            </ConfirmButton>
          </Cell>
        ))}
      </Group>
      {created && <TokenSheet token={created} onClose={() => setCreated(undefined)} />}
    </>
  );
}

/** 新令牌只显示这一次，连同快捷指令要用的地址和步骤 */
function TokenSheet({ token, onClose }: { token: string; onClose: () => void }) {
  const root = `${location.origin}${base('/api/budget/quick')}`;
  const rows: Array<[string, string]> = [
    [t('budget.quick.token'), token],
    [t('budget.quick.parseUrl'), `${root}/parse`],
    [t('budget.quick.recordUrl'), `${root}/record`],
  ];
  return (
    <Sheet
      narrow
      title={t('budget.quick.tokenCreated')}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button className="btn primary" onClick={onClose}>
            {t('budget.quick.done')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group foot={t('budget.quick.tokenOnce')}>
          {rows.map(([label, value]) => (
            <Cell key={label} label={label} sub={<span style={{ wordBreak: 'break-all' }}>{value}</span>}>
              <button className="btn sm" onClick={() => copy(value)}>
                <Icon name="copy" /> {t('budget.quick.copy')}
              </button>
            </Cell>
          ))}
        </Group>
        <Group title={t('budget.quick.stepsTitle')}>
          <div style={{ padding: '12px 16px', whiteSpace: 'pre-line', lineHeight: 1.6 }}>{t('budget.quick.steps')}</div>
        </Group>
      </div>
    </Sheet>
  );
}
