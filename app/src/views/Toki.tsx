import { useCallback, useEffect, useState } from 'react';
import { cnDate } from '../../../shared/format.ts';
import { intlLocale, t } from '../../../shared/i18n.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { Toggle } from '../components/inputs.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { api, run, toast } from '../store.ts';

interface TokiView {
  connected: boolean;
  enabled: boolean;
  mapping: { tool: string; title: string; due?: string; notes?: string } | null;
  tools: Array<{ name: string; description?: string }>;
  status: { ok: boolean; error?: string; at: string } | null;
  recent: Array<{ key: string; kind: string; date: string; name: string; status: string; attempts: number; error: string | null; pushed_at: string }>;
}

const when = (iso: string) =>
  new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });

/** Toki：把 3 天内要续费、试用到期的订阅推成 Toki 里的待办 */
export function TokiGroup() {
  const [view, setView] = useState<TokiView>();
  const load = useCallback(async () => {
    try {
      setView(await api<TokiView>('/api/toki'));
    } catch {
      setView(undefined);
    }
  }, []);
  useEffect(() => {
    void load();
    // 授权回来时地址上带着结果：提示一次，再把参数去掉，刷新页面不重复提示
    const u = new URL(location.href);
    const r = u.searchParams.get('toki');
    if (r) {
      toast(r === 'ok' ? t('settings.toki.connected') : t('settings.toki.connectFailed'), r === 'ok' ? undefined : 'error');
      u.searchParams.delete('toki');
      history.replaceState(history.state, '', u.toString());
    }
  }, [load]);
  if (!view) return null;

  const connect = () =>
    run(async () => {
      const { url } = await api<{ url: string }>('/api/toki/connect', { method: 'POST' });
      location.href = url;
    });
  const foot = !view.connected
    ? t('settings.toki.foot')
    : !view.mapping
      ? t('settings.toki.noTool', { tools: view.tools.map((x) => x.name).join(', ') || '—' })
      : view.status && !view.status.ok
        ? t('settings.toki.error', { error: view.status.error ?? '', at: when(view.status.at) })
        : t('settings.toki.ok', { tool: view.mapping.tool });

  return (
    <Group title={t('settings.toki.title')} foot={foot}>
      {!view.connected ? (
        <Cell label={t('settings.toki.connect')} onClick={() => void connect()} />
      ) : (
        <>
          <Cell label={t('settings.toki.enable')}>
            <Toggle
              checked={view.enabled}
              onChange={(v) =>
                void run(async () => {
                  await api('/api/toki', { method: 'PUT', body: JSON.stringify({ enabled: v }) });
                  await load();
                })
              }
            />
          </Cell>
          <Cell
            label={t('settings.toki.syncNow')}
            onClick={() =>
              void run(async () => {
                const r = await api<{ pushed: number; failed: number; skipped?: string }>('/api/toki/sync', { method: 'POST' });
                await load();
                toast(
                  r.failed ? t('settings.toki.syncFailed', { count: r.failed }) : t('settings.toki.synced', { count: r.pushed }),
                  r.failed ? 'error' : undefined,
                );
              })
            }
          />
          <Cell
            label={t('settings.toki.reloadTools')}
            onClick={() =>
              void run(async () => {
                await api('/api/toki/tools', { method: 'POST' });
                await load();
              })
            }
          />
          {view.recent.map((r) => (
            <Cell
              key={r.key}
              label={t(r.kind === 'trial' ? 'settings.toki.kind.trial' : 'settings.toki.kind.renew', { name: r.name || '—', date: cnDate(r.date) })}
              sub={r.error ?? undefined}
            >
              <span style={r.status === 'sent' ? undefined : { color: 'var(--red)' }}>
                {r.status === 'sent' ? t('settings.toki.sent') : t('settings.toki.failed', { count: r.attempts })} / {when(r.pushed_at)}
              </span>
            </Cell>
          ))}
          <Cell label={t('settings.toki.disconnect')}>
            <ConfirmButton
              hint={t('settings.toki.disconnectHint')}
              onConfirm={() =>
                void run(async () => {
                  await api('/api/toki', { method: 'DELETE' });
                  await load();
                })
              }
            >
              {t('settings.toki.disconnect')}
            </ConfirmButton>
          </Cell>
        </>
      )}
    </Group>
  );
}
