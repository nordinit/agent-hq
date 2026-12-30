'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ToggleLeft, ToggleRight } from 'lucide-react';
import { formatDateTime } from '@/lib/date';
import {
  action,
  control,
  Notice,
  Refresh,
  SearchBox,
  Sections,
  SettingsHeader,
  State,
  surface,
  useDebouncedSearch,
} from './SettingsUI';
import { NotificationLinks } from '@/components/NotificationToasts';
import TelegramSettings from '@/components/TelegramSettings';

interface NotificationPreferences {
  enabled: boolean;
  liveEnabled: boolean;
  outlets: {
    telegram: boolean;
  };
}

interface NotificationRecord {
  id: number;
  type: string;
  title: string;
  body: string;
  source: string | null;
  outlet: string | null;
  created_at: string;
  metadata_json?: string;
  delivery?: { state: string; last_error: string | null } | null;
}

interface NotificationsResponse {
  ok: boolean;
  preferences: NotificationPreferences;
  outlets: {
    telegram: {
      supported: boolean;
      configured: boolean;
      enabled: boolean;
      chatId: string | null;
      botTokenSet: boolean;
    };
  };
  records: NotificationRecord[];
  pagination?: {
    limit: number;
    next_cursor: string | null;
  };
  unread_count?: number;
  error?: string;
}

const DEFAULT_PREFERENCES: NotificationPreferences = {
  enabled: true,
  liveEnabled: true,
  outlets: {
    telegram: true,
  },
};

function ToggleButton({
  checked,
  disabled,
  label,
  description,
  onClick,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:border-slate-600 disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-white">{label}</span>
        <span className="mt-0.5 block text-xs leading-5 text-slate-400">{description}</span>
      </span>
      {checked ? (
        <ToggleRight className="h-7 w-7 shrink-0 text-emerald-400" />
      ) : (
        <ToggleLeft className="h-7 w-7 shrink-0 text-slate-500" />
      )}
    </button>
  );
}

export default function NotificationsSettingsPage() {
  const [preferences, setPreferences] = useState<NotificationPreferences>(DEFAULT_PREFERENCES);
  const [outletConfigured, setOutletConfigured] = useState(false);
  const [chatId, setChatId] = useState<string | null>(null);
  const [records, setRecords] = useState<NotificationRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [section, setSection] = useState<'Channels' | 'History'>('Channels');
  const [manage, setManage] = useState(false);
  const [query, setQuery] = useState('');
  const [channel, setChannel] = useState('');
  const [delivery, setDelivery] = useState('');
  const search = useDebouncedSearch(query);
  const request = useRef(0);
  const fetchSettings = useCallback(
    async (cursor?: string | null) => {
      const version = ++request.current;
      const loadingNextPage = Boolean(cursor);
      if (loadingNextPage) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setLoadingMore(false);
      }
      setError(null);
      try {
        const params = new URLSearchParams({ limit: '50' });
        if (cursor) params.set('cursor', cursor);
        if (search) params.set('q', search);
        if (channel) params.set('channel', channel);
        if (delivery) params.set('delivery', delivery);
        const res = await fetch(`/api/v1/settings/notifications?${params.toString()}`);
        const data = (await res.json()) as NotificationsResponse;
        if (!res.ok || data.error) throw new Error(data.error ?? `API error ${res.status}`);
        if (version !== request.current) return;
        setPreferences(data.preferences);
        setOutletConfigured(data.outlets.telegram.configured);
        setChatId(data.outlets.telegram.chatId);
        setRecords((current) => (loadingNextPage ? [...current, ...data.records] : data.records));
        setNextCursor(data.pagination?.next_cursor ?? null);
        setUnreadCount(data.unread_count ?? data.records.length);
      } catch (err) {
        if (version === request.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (version === request.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [search, channel, delivery],
  );

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const savePreferences = async (next: NotificationPreferences) => {
    setSaving(true);
    setError(null);
    setPreferences(next);
    try {
      const res = await fetch('/api/v1/settings/notifications/preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      const data = (await res.json()) as { ok?: boolean; preferences?: NotificationPreferences; error?: string };
      if (!res.ok || data.error || !data.preferences) throw new Error(data.error ?? `API error ${res.status}`);
      setPreferences(data.preferences);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      fetchSettings();
    } finally {
      setSaving(false);
    }
  };

  const busy = loading || saving || loadingMore;
  return (
    <div className="space-y-5">
      <SettingsHeader
        title="Notifications"
        description="Choose how to receive updates and check delivery history."
      >
        <Refresh busy={busy} onClick={() => void fetchSettings()} />
      </SettingsHeader>
      <Sections items={['Channels', 'History'] as const} current={section} onChange={setSection} />
      {error && <Notice error>{error}</Notice>}
      {section === 'Channels' ? (
        <>
          <div className={surface + ' divide-y divide-zinc-800'}>
            <ToggleButton
              checked={preferences.enabled}
              disabled={busy}
              label="Enable delivery"
              description="Send updates to connected channels. History remains available when paused."
              onClick={() => savePreferences({ ...preferences, enabled: !preferences.enabled })}
            />
            <ToggleButton
              checked={preferences.liveEnabled}
              disabled={busy}
              label="In-app notifications"
              description="Show dismissible alerts while Agent HQ is open."
              onClick={() => savePreferences({ ...preferences, liveEnabled: !preferences.liveEnabled })}
            />
            <div className="flex flex-wrap items-center gap-2 pr-4">
              <div className="min-w-48 flex-1">
                <ToggleButton
                  checked={preferences.outlets.telegram && outletConfigured}
                  disabled={busy || !outletConfigured}
                  label="Telegram"
                  description={
                    outletConfigured
                      ? preferences.enabled
                        ? 'Connected to chat ' + chatId
                        : 'Delivery paused'
                      : 'Connect a Telegram bot to receive messages.'
                  }
                  onClick={() =>
                    savePreferences({ ...preferences, outlets: { telegram: !preferences.outlets.telegram } })
                  }
                />
              </div>
              <button
                className="mb-3 ml-4 text-sm font-medium text-amber-300 sm:mb-0"
                aria-expanded={manage}
                onClick={() => setManage((v) => !v)}
              >
                {manage ? 'Close' : outletConfigured ? 'Manage' : 'Connect'}
              </button>
            </div>
          </div>
          {manage && <TelegramSettings onChange={() => void fetchSettings()} />}
        </>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <SearchBox label="Search notifications" value={query} onChange={setQuery} />
            <select
              aria-label="Channel"
              value={channel}
              className={control}
              onChange={(e) => setChannel(e.target.value)}
            >
              <option value="">All channels</option>
              <option value="agent_hq">In-app</option>
              <option value="telegram">Telegram</option>
            </select>
            <select
              aria-label="Delivery status"
              value={delivery}
              className={control}
              onChange={(e) => setDelivery(e.target.value)}
            >
              <option value="">All delivery states</option>
              <option value="sent">Sent</option>
              <option value="pending">Pending</option>
              <option value="sending">Sending</option>
              <option value="disabled">Disabled</option>
              <option value="error">With errors</option>
            </select>
          </div>
          <p className="text-xs text-zinc-400">
            {records.length} loaded · {unreadCount} total in history
          </p>
          {loading ? (
            <Notice>Loading history…</Notice>
          ) : !records.length ? (
            <Notice>No notifications match these filters.</Notice>
          ) : (
            <div className={surface + ' divide-y divide-zinc-800'}>
              {records.map((r) => (
                <details key={r.id} className="px-4 py-3 text-sm">
                  <summary className="cursor-pointer text-zinc-200">
                    <span className="inline-grid w-[calc(100%-1.5rem)] items-center gap-2 align-middle md:grid-cols-[1fr_6rem_8rem_10rem]">
                      <span className="truncate font-medium">{r.title}</span>
                      <span className="text-xs text-zinc-400">
                        {r.outlet === 'telegram' ? 'Telegram' : 'In-app'}
                      </span>
                      <State
                        tone={r.delivery?.last_error ? 'bad' : r.delivery?.state === 'sent' ? 'good' : 'muted'}
                      >
                        {r.delivery?.last_error ? 'Delivery error' : (r.delivery?.state ?? 'Recorded')}
                      </State>
                      <time className="text-xs text-zinc-400">{formatDateTime(r.created_at)}</time>
                    </span>
                  </summary>
                  <div className="mt-3 space-y-2 break-words pl-4 text-zinc-300">
                    <p className="whitespace-pre-wrap">{r.body}</p>
                    {r.source && <p className="text-xs text-zinc-400">Source · {r.source}</p>}
                    {r.delivery?.last_error && (
                      <Notice error>
                        {r.delivery.state} · {r.delivery.last_error}
                      </Notice>
                    )}
                    <NotificationLinks metadata={r.metadata_json} />
                  </div>
                </details>
              ))}
            </div>
          )}
          {nextCursor && !loading && (
            <button disabled={busy} className={action} onClick={() => void fetchSettings(nextCursor)}>
              Load more
            </button>
          )}
        </>
      )}
    </div>
  );
}
