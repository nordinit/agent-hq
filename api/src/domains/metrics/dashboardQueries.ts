import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../../db/adapter/types';
import { MetricsError, intersectScopes, resolveScope, type MetricsAccess } from './access';
import { contentHash } from './catalog';
import { dashboardRangeSchema } from './dashboards';
import { getRevision } from './definitions';
import type { MetricsQuery } from './queries';

export const dashboardOptions = z.object({
  revision: z.string().max(200).optional(),
  refresh: z.boolean().optional(),
  range: dashboardRangeSchema.optional(),
  anchor: z.string().datetime().optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
}).strict().refine(o => !(o.range && (o.from || o.to)), 'Use a rolling range or fixed dates.');
type Options = z.infer<typeof dashboardOptions>;
type Binding = { binding_id: string; query: MetricsQuery; job_id?: string };
type Item = {
  binding_id: string;
  query?: MetricsQuery;
  response?: Record<string, unknown>;
  job_id?: string;
  error?: {code: string; message: string};
};
type Candidate = {
  id: string; request_hash: string; state: string; error?: Item['error'];
  input: MetricsQuery; age: number;
};

const durations = { '24h': 24, '48h': 48, '7d': 168, '30d': 720 };
const FRESH_SECONDS = 30;
const MAX_AGE_SECONDS = 300;
const MAX_PENDING = 60;

// The cache key contains the selection, not the moving endpoints. The stored
// query always contains the actual bounds used to calculate the displayed value.
function withWindow(query: MetricsQuery, current: boolean, options: Options, anchor: number): MetricsQuery {
  const { from: overrideFrom, to: overrideTo, ...base } = query;
  const from = overrideFrom ?? (options.range ? new Date(anchor - durations[options.range] * 3600000).toISOString() : options.from);
  const to = overrideTo ?? (options.range ? new Date(anchor).toISOString() : options.to);
  if (!current) return { ...base, from, to };
  if (!options.range && !options.from && !options.to) return base;
  const cohort = { all: [
    ...(from ? [{ field: 'created_at', op: 'gte', value: from }] : []),
    ...(to ? [{ field: 'created_at', op: 'lt', value: to }] : []),
  ] };
  return { ...base, filter: base.filter ? { all: [base.filter, cohort] } : cohort };
}

/** Reauthorize the entire manifest in SQL. Loading retained contributor JSON
 * and round-tripping tens of thousands of source IDs per card defeats reuse.
 * A missing, incomplete or moved source disqualifies the cached result. */
async function authorizedResults(db: Db, access: MetricsAccess, ids: string[]) {
  if (!ids.length) return new Map<string, Record<string, unknown>>();
  const rows = await db.all<{id: string; summary: Record<string,unknown>}>(`
    WITH manifest AS MATERIALIZED (
      SELECT query_id,source_type,source_id,project_id FROM telemetry_query_sources
      WHERE tenant_id=? AND query_id=ANY(?::text[])
    ), revoked AS MATERIALIZED (
      SELECT source_type,source_id,project_id FROM manifest
      EXCEPT
      SELECT source_type,source_id,project_id FROM telemetry_source_context
      WHERE tenant_id=? AND (?::bigint IS NULL OR project_id=?)
    )
    SELECT q.id, q.result - 'contributors' AS summary
    FROM telemetry_query_results q
    WHERE q.tenant_id=? AND q.id=ANY(?::text[]) AND q.actor=? AND q.state='complete'
      AND q.sources_complete AND q.source_count=(SELECT count(*) FROM manifest WHERE query_id=q.id)
      AND NOT EXISTS (SELECT 1 FROM manifest m JOIN revoked r USING(source_type,source_id)
        WHERE m.query_id=q.id AND m.project_id IS NOT DISTINCT FROM r.project_id)
      AND q.expires_at>clock_timestamp()
      AND (?::bigint IS NULL OR (q.project_id=? AND q.source_projects <@ ARRAY[?::bigint]))`,
    access.tenantId, ids, access.tenantId, access.projectId, access.projectId, access.tenantId, ids, access.actor,
    access.projectId, access.projectId, access.projectId);
  return new Map(rows.map(row => [row.id, row.summary]));
}

/** Dashboard-only entry point. Cold and stale groups use the existing durable
 * query worker. The HTTP request never waits for evaluation. Polls are read-only. */
export async function dashboardBatch(db: Db, access: MetricsAccess, bindings: Binding[], options: Options, signal?: AbortSignal) {
  const started = Date.now();
  const poll = bindings.every(b => b.job_id);
  if (!poll && bindings.some(b => b.job_id)) throw new MetricsError('invalid_definition', 'Poll jobs separately from new requests.');
  const anchor = options.anchor ? Date.parse(options.anchor) : started;
  if (options.range && !poll && Math.abs(anchor - started) > 60000) throw new MetricsError('invalid_definition', 'Reload the dashboard to update its time range.');
  const { range, from, to, revision } = options;
  const results: Item[] = [];
  const requests = new Map<string, { input: MetricsQuery; project: number | null; items: Item[]; job?: string }>();
  const check = () => {
    if (signal?.aborted || Date.now() - started > 3000) throw new MetricsError('dashboard_timeout', 'Dashboard request timed out. Please retry.', 503);
  };
  await db.withTransaction(async tx => {
    check();
    await tx.exec("SET LOCAL statement_timeout='2500ms'; SET LOCAL lock_timeout='750ms'");
    for (const binding of bindings) {
      check();
      const {query, job_id} = binding;
      const item: Item = { binding_id: binding.binding_id };
      results.push(item);
      try {
        if (query.as_of) throw new MetricsError('invalid_definition', 'Dashboard queries use the current evaluation time.');
        const metric = await getRevision(tx, access, query.metric_revision_id!, 'metric');
        const scope = await resolveScope(tx, access, intersectScopes(query.scope ?? {}, metric.scope));
        const key = contentHash({kind:'dashboard-v1', access, revision, range, from, to, query});
        const input = withWindow(query, metric.definition.time_basis === 'current', options, anchor);
        const prior = requests.get(key);
        if (prior) prior.items.push(item);
        else requests.set(key, { input, project: scope.project_id ?? null, items: [item], job: job_id });
      } catch (error) {
        if (!(error instanceof MetricsError)) throw error;
        item.error = { code: error.code, message: error.message };
      }
    }
    if (!requests.size) return;
    const keys = [...requests.keys()];
    check();
    const rows = await tx.all<Candidate>(`SELECT DISTINCT ON (request_hash,state)
        id,request_hash,state,error,request->'input' AS input,extract(epoch FROM clock_timestamp()-created_at) AS age
      FROM telemetry_query_results WHERE tenant_id=? AND actor=? AND request_hash=ANY(?::text[])
        AND expires_at>clock_timestamp() AND ${poll ? 'id=ANY(?::text[])' : "(state IN ('queued','running') OR (state='complete' AND created_at>clock_timestamp()-interval '5 minutes'))"}
      ORDER BY request_hash,state,created_at DESC`, access.tenantId, access.actor, keys, ...(poll ? [bindings.map(b => b.job_id)] : []));
    const verified = await authorizedResults(tx, access, rows.filter(r => r.state === 'complete' && r.age <= MAX_AGE_SECONDS).map(r => r.id));
    const group = randomUUID();
    let capacity: number | undefined;
    let retentionHours = 1;
    for (const [key, {input, project, items, job}] of requests) {
      check();
      const candidates = rows.filter(row => row.request_hash === key && (!job || row.id === job));
      const prior = candidates.find(row => verified.has(row.id));
      const pending = candidates.find(row => row.state === 'queued' || row.state === 'running');
      const value: Omit<Item,'binding_id'> = {query: prior?.input ?? input};
      if (prior) value.response = verified.get(prior.id);
      if (pending) value.job_id = pending.id;
      else if (poll) {
        if (!prior) value.error = candidates[0]?.error ?? {code:'result_unavailable',message:'The calculation is no longer available. Retry this card.'};
      } else if (!prior || options.refresh || prior.age > FRESH_SECONDS) {
        if (capacity === undefined) {
          // Verify cached results before locking. Only queue admission is
          // serialized, so concurrent warm visits never wait for one another.
          await tx.get('SELECT pg_advisory_xact_lock(hashtextextended(?,0))', 'dashboard-queue:' + access.tenantId);
          check();
          const queue = await tx.get<{pending:number; hours:number | null}>(`SELECT count(*) AS pending,
            (SELECT query_retention_hours FROM telemetry_settings WHERE tenant_id=?) AS hours
            FROM telemetry_query_results WHERE tenant_id=? AND state IN ('queued','running')
              AND expires_at>clock_timestamp() AND request->>'dashboardGroup' IS NOT NULL`, access.tenantId, access.tenantId);
          capacity = MAX_PENDING - Number(queue!.pending);
          retentionHours = queue!.hours ?? retentionHours;
        }
        // A concurrent visitor may have admitted this work while we checked
        // the old proof. Join its job instead of starting another calculation.
        const active = await tx.get<{id:string}>(`SELECT id FROM telemetry_query_results
          WHERE tenant_id=? AND request_hash=? AND expires_at>clock_timestamp() AND state IN ('queued','running')`,
          access.tenantId, key);
        if (active) value.job_id = active.id;
        else if (capacity <= 0) value.error = {code:'dashboard_busy',message:'Dashboard queue is full. Try again shortly.'};
        else {
          const id = randomUUID();
          await tx.run(`UPDATE telemetry_query_results SET state='cancelled' WHERE tenant_id=? AND request_hash=?
            AND state IN ('queued','running') AND expires_at<=clock_timestamp()`, access.tenantId, key);
          await tx.run(`INSERT INTO telemetry_query_results(id,tenant_id,project_id,scope,request,request_hash,state,actor,expires_at)
            VALUES (?,?,?,?::jsonb,?::jsonb,?,'queued',?,clock_timestamp()+make_interval(hours=>?::int))`,
            id, access.tenantId, project, JSON.stringify(input.scope ?? {}), JSON.stringify({dashboardGroup:group,input,access}), key, access.actor, retentionHours);
          value.job_id = id;
          capacity--;
        }
      }
      for (const item of items) Object.assign(item, value);
    }
    check();
  });
  return { as_of: new Date(started).toISOString(), results };
}
