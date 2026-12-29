"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

type AuditRow = {
  id: number;
  createdAt: string;
  actorName: string;
  actorEmail: string;
  actorRole: string;
  action: string;
  detail: string;
  result: string;
  resourceType: string;
  resourceId: string;
  metadata: Record<string, unknown> | null;
};

type AuditResponse = {
  ok?: boolean;
  error?: string;
  logs?: AuditRow[];
  total?: number;
  page?: number;
  pageSize?: number;
  resourceTypes?: string[];
  canExport?: boolean;
};

const nf = new Intl.NumberFormat("en-US");
const PAGE_SIZES = [25, 50, 100, 200];

const RESULT_STYLE: Record<string, string> = {
  success: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  denied: "bg-amber-50 text-amber-800 ring-amber-200",
  failed: "bg-rose-50 text-rose-700 ring-rose-200",
};

function formatWhen(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function summarizeMetadata(metadata: Record<string, unknown> | null): string {
  if (!metadata || typeof metadata !== "object") return "";
  try {
    const json = JSON.stringify(metadata, null, 2);
    return json.length > 4000 ? `${json.slice(0, 4000)}\n… (truncated)` : json;
  } catch {
    return "";
  }
}

export default function AuditClient({ canExport }: { canExport: boolean }) {
  const [filters, setFilters] = useState({
    q: "",
    result: "",
    resourceType: "",
    action: "",
    actor: "",
    from: "",
    to: "",
  });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [resourceTypes, setResourceTypes] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<number | null>(null);

  const queryString = useMemo(() => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value.trim()) params.set(key, value.trim());
    }
    return params;
  }, [filters]);

  const load = useCallback(async (nextPage: number, nextPageSize: number) => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams(queryString);
      params.set("page", String(nextPage));
      params.set("pageSize", String(nextPageSize));
      const response = await fetch(`/api/admin/audit?${params.toString()}`, { cache: "no-store" });
      const data = (await response.json()) as AuditResponse;
      if (!response.ok || !data.ok) throw new Error(data.error ?? "Unable to load the audit log");
      setRows(data.logs ?? []);
      setTotal(data.total ?? 0);
      setResourceTypes(data.resourceTypes ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load the audit log");
    } finally {
      setLoading(false);
    }
  }, [queryString]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void load(page, pageSize);
    }, 200);
    return () => clearTimeout(timer);
  }, [load, page, pageSize]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  function updateFilter(key: keyof typeof filters, value: string) {
    setFilters((current) => ({ ...current, [key]: value }));
    setPage(1);
  }

  function clearFilters() {
    setFilters({ q: "", result: "", resourceType: "", action: "", actor: "", from: "", to: "" });
    setPage(1);
  }

  const exportBase = useMemo(() => {
    const params = new URLSearchParams(queryString);
    return params;
  }, [queryString]);

  return (
    <div className="mx-auto max-w-[1400px] space-y-4">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-brand-600">Accountability</p>
          <h2 className="mt-1 text-2xl font-black tracking-tight text-stone-900">Audit log</h2>
          <p className="mt-1 text-sm text-stone-500">
            Every import, record change, permission denial and admin action is recorded with the actor, role, outcome and field-level details.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary text-xs" onClick={() => void load(page, pageSize)} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
          {canExport ? (
            <>
              <a
                href={`/api/admin/audit?${new URLSearchParams({ ...Object.fromEntries(exportBase), format: "csv" }).toString()}`}
                className="btn-secondary text-xs"
              >
                Export CSV
              </a>
              <a
                href={`/api/admin/audit?${new URLSearchParams({ ...Object.fromEntries(exportBase), format: "json" }).toString()}`}
                className="btn-secondary text-xs"
              >
                Export JSON
              </a>
            </>
          ) : null}
        </div>
      </div>

      <div className="card card-pad">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="lg:col-span-2">
            <label className="label" htmlFor="audit-q">Search</label>
            <input
              id="audit-q"
              className="input"
              value={filters.q}
              onChange={(event) => updateFilter("q", event.target.value)}
              placeholder="Action, detail, actor email, resource id…"
            />
          </div>
          <div>
            <label className="label" htmlFor="audit-result">Outcome</label>
            <select id="audit-result" className="input" value={filters.result} onChange={(event) => updateFilter("result", event.target.value)}>
              <option value="">All outcomes</option>
              <option value="success">Success</option>
              <option value="denied">Denied</option>
              <option value="failed">Failed</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="audit-resource">Resource</label>
            <select id="audit-resource" className="input" value={filters.resourceType} onChange={(event) => updateFilter("resourceType", event.target.value)}>
              <option value="">All resources</option>
              {resourceTypes.map((type) => (
                <option key={type} value={type}>{type}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="audit-action">Action contains</label>
            <input id="audit-action" className="input" value={filters.action} onChange={(event) => updateFilter("action", event.target.value)} placeholder="e.g. Deactivated" />
          </div>
          <div>
            <label className="label" htmlFor="audit-actor">Actor</label>
            <input id="audit-actor" className="input" value={filters.actor} onChange={(event) => updateFilter("actor", event.target.value)} placeholder="Name or email" />
          </div>
          <div>
            <label className="label" htmlFor="audit-from">From</label>
            <input id="audit-from" type="date" className="input" value={filters.from} onChange={(event) => updateFilter("from", event.target.value)} />
          </div>
          <div>
            <label className="label" htmlFor="audit-to">To</label>
            <input id="audit-to" type="date" className="input" value={filters.to} onChange={(event) => updateFilter("to", event.target.value)} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500">
          <span>{nf.format(total)} entr{total === 1 ? "y" : "ies"} match the current filters</span>
          <div className="flex items-center gap-2">
            <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={clearFilters}>
              Clear filters
            </button>
            <span className="text-stone-300">·</span>
            <span>{canExport ? "Export includes every matching entry (up to 20,000 rows)." : "Export requires audit export permission."}</span>
          </div>
        </div>
      </div>

      {error ? <p className="rounded-xl border border-rose-100 bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-700">{error}</p> : null}

      <div className="card overflow-hidden">
        <div className="overflow-x-auto scroll-thin">
          <table className="w-full min-w-[960px]">
            <thead>
              <tr className="border-b border-[#f1e7df] bg-[#fffdfb]">
                <th className="th">When</th>
                <th className="th">Actor</th>
                <th className="th">Action</th>
                <th className="th">Detail</th>
                <th className="th">Resource</th>
                <th className="th">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const metadataText = summarizeMetadata(row.metadata);
                const isOpen = expanded === row.id;
                return (
                  <tr key={row.id} className="border-t border-stone-100 align-top">
                    <td className="td whitespace-nowrap text-[11px] text-stone-500">{formatWhen(row.createdAt)}</td>
                    <td className="td text-xs">
                      <span className="block font-semibold text-stone-800">{row.actorName || "system"}</span>
                      <span className="block text-[11px] text-stone-500">{row.actorEmail || "—"}</span>
                      {row.actorRole ? <span className="block text-[10px] uppercase tracking-wide text-stone-400">{row.actorRole}</span> : null}
                    </td>
                    <td className="td text-xs font-semibold text-stone-800">{row.action}</td>
                    <td className="td max-w-[360px] text-xs text-stone-600">
                      <span className="block break-words">{row.detail || "—"}</span>
                      {metadataText ? (
                        <button
                          type="button"
                          className="mt-1 text-[11px] font-semibold text-brand-700 hover:underline"
                          onClick={() => setExpanded(isOpen ? null : row.id)}
                        >
                          {isOpen ? "Hide details" : "View details"}
                        </button>
                      ) : null}
                      {isOpen && metadataText ? (
                        <pre className="mt-1 max-h-64 overflow-auto rounded-lg bg-stone-50 p-2 font-mono text-[10px] leading-relaxed text-stone-700">
                          {metadataText}
                        </pre>
                      ) : null}
                    </td>
                    <td className="td text-xs text-stone-600">
                      {row.resourceType ? <span className="block">{row.resourceType}</span> : null}
                      {row.resourceId ? <span className="block font-mono text-[10px] text-stone-400">{row.resourceId}</span> : null}
                    </td>
                    <td className="td">
                      <span className={`badge ${RESULT_STYLE[row.result] ?? "bg-stone-100 text-stone-600 ring-stone-200"}`}>{row.result || "success"}</span>
                    </td>
                  </tr>
                );
              })}
              {!rows.length && !loading ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center text-sm text-stone-500">
                    No audit entries match these filters.
                  </td>
                </tr>
              ) : null}
              {loading && !rows.length ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center text-sm text-stone-500">
                    Loading audit trail…
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#f1e7df] bg-[#fffdfb] p-3 text-xs">
          <span className="text-stone-500">
            Page {page} of {totalPages} · {nf.format(total)} total
          </span>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-[11px] text-stone-500">
              Rows
              <select
                className="rounded-lg border border-[#e6d9ce] bg-white px-2 py-1 text-[11px]"
                value={pageSize}
                onChange={(event) => {
                  setPageSize(Number(event.target.value));
                  setPage(1);
                }}
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>{size}</option>
                ))}
              </select>
            </label>
            <button type="button" className="btn-secondary px-3 py-1.5 text-xs" disabled={page <= 1 || loading} onClick={() => setPage((value) => Math.max(1, value - 1))}>
              Previous
            </button>
            <button type="button" className="btn-secondary px-3 py-1.5 text-xs" disabled={page >= totalPages || loading} onClick={() => setPage((value) => Math.min(totalPages, value + 1))}>
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
