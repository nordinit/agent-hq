import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api/http';
import { useLiveRefresh } from '@/lib/useLiveRefresh';
import { decisionsApi, type DecisionPage } from './decisions';

export function useDecisionPage({ taskId, status, mine, pageSize }: {
  taskId?: number;
  status: 'pending' | 'resolved';
  mine?: boolean;
  pageSize: number;
}) {
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<{
    taskId?: number; mine?: boolean; status: typeof status; page: number; view: DecisionPage;
  }>();
  // Keep both totals visible while loading the other tab or another page.
  const current = result && result.taskId === taskId && result.mine === mine ? result : undefined;
  const data = current?.status === status && current.page === page ? current.view : undefined;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const query = new URLSearchParams({ status, limit: String(pageSize), offset: String(page * pageSize) });
    if (taskId) query.set('include_options', '1');
    if (mine) query.set('recipient', 'me');
    try {
      const view = await apiFetch<DecisionPage>(decisionsApi + (taskId ? '/task/' + taskId : '') + '?' + query, {
        cache: 'no-store', signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setError('');
      setResult({ taskId, mine, page, status, view });
      if (page && !view.decisions.length) setPage(page - 1);
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(e instanceof Error ? e.message : 'Could not load questions.');
        setResult(undefined);
      }
    }
  }, [mine, page, pageSize, status, taskId]);

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);
  useLiveRefresh(load, { intervalMs: 30000, hiddenIntervalMs: 300000 });

  function changePage(next: number) {
    setNotice('');
    setPage(next);
  }
  function resolved(message: string) {
    setNotice(message);
    void load();
  }

  return { page, data, counts: current?.view.counts, error, notice, setNotice, load, changePage, resolved };
}
