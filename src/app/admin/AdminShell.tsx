"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  clearOfflineState,
  discardOperation,
  flushQueue,
  queueSize,
  readQueue,
  resolveConflict,
  retryOperation,
  type QueuedOperation,
  type QueueSummary,
} from "@/lib/offline-client";
import { roleLabel, type Permission } from "@/lib/permissions";
import ConnectionBadge from "@/components/ConnectionBadge";
import Watermark from "@/components/Watermark";
import MobileTabBar from "@/components/MobileTabBar";
import OnlineCounter from "@/components/OnlineCounter";
import { ADMIN_NAV, isActive, visibleNavItems, type NavItem } from "@/components/nav-items";

type AdminInfo = { id: number; name: string; email: string; role: string };
type PresenceAdmin = { id: number; name: string; email: string; role: string; isSelf?: boolean };
type PresenceResponse = { ok?: boolean; count?: number; admins?: PresenceAdmin[] };

function summarize(operations: QueuedOperation[]): QueueSummary {
  return {
    total: operations.length,
    pending: operations.filter((op) => op.status === "pending" || op.status === "syncing").length,
    conflicts: operations.filter((op) => op.status === "conflict").length,
    failed: operations.filter((op) => op.status === "failed").length,
    authRequired: operations.some((op) => op.authRequired),
  };
}

function operationTitle(op: QueuedOperation): string {
  if (op.kind === "import") {
    const batch = op.startBatch ? ` · resumes batch ${op.startBatch + 1}` : "";
    return `Import · ${op.fileName} · ${op.rows.length} row(s) remaining${batch}`;
  }
  if (op.kind === "create") {
    const record = op.record;
    return `New member · ${record.memberId || record.name || record.firstName || "Untitled"}`;
  }
  if (op.kind === "update") {
    const record = op.record;
    return `Edit · ${record.memberId || record.name || `record #${op.recordId}`}`;
  }
  return `Deactivate record #${op.recordId}`;
}

const STATUS_STYLE: Record<string, string> = {
  pending: "bg-amber-50 text-amber-700 ring-amber-200",
  syncing: "bg-sky-50 text-sky-700 ring-sky-200",
  failed: "bg-rose-50 text-rose-700 ring-rose-200",
  conflict: "bg-purple-50 text-purple-700 ring-purple-200",
};

export default function AdminShell({
  admin,
  org,
  permissions,
  children,
}: {
  admin: AdminInfo;
  org: { name: string; logoUrl: string; shortName: string };
  permissions: Permission[];
  children: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [presence, setPresence] = useState<PresenceResponse>({ count: 0, admins: [] });
  const [queue, setQueue] = useState<QueueSummary>({ total: 0, pending: 0, conflicts: 0, failed: 0, authRequired: false });
  const [queueItems, setQueueItems] = useState<QueuedOperation[]>([]);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [resolvingId, setResolvingId] = useState<number | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const [online, setOnline] = useState(true);
  const [updateReady, setUpdateReady] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const nav = useMemo(() => visibleNavItems(ADMIN_NAV, permissions), [permissions]);
  const pending = queue.total;
  const roleText = roleLabel(admin.role);

  const subNav = useMemo(() => {
    const map: Record<string, { href: string; label: string }[]> = {};
    if (permissions.some((p) => p === "records.import" || p === "imports.view" || p === "backups.view")) {
      map["/admin/import"] = [
        ...(permissions.includes("records.import")
          ? [{ href: "/admin/import", label: "Upload file / paste" }]
          : [{ href: "/admin/import", label: "Import history" }]),
        ...(permissions.includes("backups.view") ? [{ href: "/admin/backups", label: "Vault & backups" }] : []),
      ];
    }
    return map;
  }, [permissions]);

  const refreshQueue = useCallback(async () => {
    try {
      const operations = await readQueue();
      setQueueItems(operations);
      setQueue(summarize(operations));
    } catch {
      /* IndexedDB unavailable */
    }
  }, []);

  const doFlush = useCallback(
    async (announce: boolean) => {
      if (!navigator.onLine) return;
      const before = await queueSize();
      if (!before) {
        await refreshQueue();
        if (announce) setSyncMessage("Everything is already in sync.");
        return;
      }
      setSyncing(true);
      try {
        const result = await flushQueue();
        await refreshQueue();
        if (result.authRequired) {
          setSyncMessage("Session expired — sign in again to replay queued changes. Nothing was discarded.");
        } else if (result.conflicts > 0) {
          setSyncMessage(
            `${result.synced} change(s) synced · ${result.conflicts} conflict(s) need your review${result.failed ? ` · ${result.failed} failed` : ""}`,
          );
        } else if (result.failed > 0) {
          setSyncMessage(`${result.synced} synced · ${result.failed} change(s) failed and need attention.`);
        } else if (announce || result.synced) {
          setSyncMessage(
            result.remaining
              ? `${result.synced} change(s) synced · ${result.remaining} still queued`
              : `${result.synced} offline change(s) synced to the register`,
          );
        }
        if (result.synced) router.refresh();
      } catch {
        setSyncMessage("Sync paused — the register is unreachable. Changes stay queued on this device.");
      } finally {
        setSyncing(false);
      }
    },
    [refreshQueue, router],
  );

  const loadPresence = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/presence", { cache: "no-store" });
      if (!response.ok) return;
      const data = (await response.json()) as PresenceResponse;
      setPresence({ count: data.count ?? 0, admins: data.admins ?? [] });
    } catch {
      /* offline — keep last known presence */
    }
  }, []);

  useEffect(() => {
    loadPresence();
    refreshQueue();
    void doFlush(false);
    const heartbeat = setInterval(() => {
      if (navigator.onLine) loadPresence();
    }, 25000);
    const onOnline = () => {
      setOnline(true);
      loadPresence();
      void doFlush(false);
    };
    const onOffline = () => setOnline(false);
    const onQueue = () => {
      void refreshQueue();
    };
    const onUpdateReady = () => setUpdateReady(true);
    setOnline(navigator.onLine);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("meridian:queue-changed", onQueue);
    window.addEventListener("meridian:update-ready", onUpdateReady);
    const queuePoll = setInterval(() => {
      queueSize()
        .then((size) => {
          if (size && navigator.onLine) void doFlush(false);
          else void refreshQueue();
        })
        .catch(() => undefined);
    }, 45000);
    return () => {
      clearInterval(heartbeat);
      clearInterval(queuePoll);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("meridian:queue-changed", onQueue);
      window.removeEventListener("meridian:update-ready", onUpdateReady);
    };
  }, [doFlush, loadPresence, refreshQueue]);

  useEffect(() => {
    if (!syncMessage) return;
    const timer = setTimeout(() => setSyncMessage(""), 7000);
    return () => clearTimeout(timer);
  }, [syncMessage]);

  const initials = admin.name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");

  async function signOut() {
    if (signingOut) return;
    if (queue.conflicts + queue.pending + queue.failed > 0) {
      const confirmed = window.confirm(
        "You have unsynced changes saved on this device. Signing out will discard them and clear this device's offline copy. Sign out anyway?",
      );
      if (!confirmed) return;
    }
    setSigningOut(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* still clear local state even if the network call fails */
    }
    try {
      await clearOfflineState();
    } catch {
      /* ignore storage errors */
    }
    router.push("/login");
    router.refresh();
  }

  async function applyUpdate() {
    try {
      const registration = await navigator.serviceWorker?.getRegistration();
      const waiting = registration?.waiting;
      if (waiting) {
        let reloaded = false;
        const reload = () => {
          if (reloaded) return;
          reloaded = true;
          window.location.reload();
        };
        navigator.serviceWorker.addEventListener("controllerchange", reload, { once: true });
        waiting.postMessage({ type: "SKIP_WAITING" });
        window.setTimeout(reload, 1500);
        return;
      }
    } catch {
      /* reload below */
    }
    window.location.reload();
  }

  async function handleResolve(id: number, resolution: "keep-server" | "keep-mine") {
    setResolvingId(id);
    try {
      const ok = await resolveConflict(id, resolution);
      await refreshQueue();
      if (!ok) {
        setSyncMessage("That conflict could not be rebased automatically. Keep the server version or edit the record on the server.");
        return;
      }
      await doFlush(true);
    } finally {
      setResolvingId(null);
    }
  }

  async function handleRetry(id: number) {
    setResolvingId(id);
    try {
      await retryOperation(id);
      await refreshQueue();
      await doFlush(true);
    } finally {
      setResolvingId(null);
    }
  }

  async function handleDiscard(id: number) {
    if (!window.confirm("Discard this queued change? It will not be sent to the register.")) return;
    setResolvingId(id);
    try {
      await discardOperation(id);
      await refreshQueue();
    } finally {
      setResolvingId(null);
    }
  }

  const activeItem = nav.find((item) => isActive(item, pathname));
  const adminOnly = permissions.includes("records.export");

  return (
    <div className="relative flex min-h-screen bg-[#fdfbf9]">
      <Watermark logoUrl={org.logoUrl} />
      {mobileOpen ? (
        <button
          aria-label="Close navigation"
          className="fixed inset-0 z-30 bg-stone-900/30 backdrop-blur-sm lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      ) : null}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-[268px] shrink-0 flex-col border-r border-[#f1e7df] bg-white transition-transform lg:static lg:translate-x-0 ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[#f6eee7] px-4 py-4">
          <Link href="/admin" className="flex min-w-0 items-center gap-2.5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={org.logoUrl}
              alt={`${org.name} logo`}
              className="h-10 w-10 rounded-xl border border-brand-100 bg-white object-contain"
            />
            <span className="min-w-0">
              <span className="block truncate text-sm font-bold leading-tight text-stone-900">{org.shortName}</span>
              <span className="block text-[10px] font-semibold uppercase tracking-[0.14em] text-brand-600">Membership registry</span>
            </span>
          </Link>
          <button
            className="rounded-lg p-1.5 text-stone-400 hover:bg-stone-100 lg:hidden"
            onClick={() => setMobileOpen(false)}
            aria-label="Close menu"
          >
            ✕
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto scroll-thin px-3 py-4">
          <p className="px-2 pb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-stone-400">Workspace</p>
          <ul className="space-y-1">
            {nav.map((item) => {
              const active = isActive(item, pathname);
              const subs = subNav[item.href] ?? [];
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={() => setMobileOpen(false)}
                    className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold transition ${
                      active
                        ? "bg-brand-600 text-white shadow-sm shadow-brand-600/20"
                        : "text-stone-600 hover:bg-brand-50 hover:text-brand-700"
                    }`}
                  >
                    <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="1.7">
                      <path d={item.icon} strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    <span className="flex-1">{item.label}</span>
                    {item.href === "/admin/import" && pending > 0 ? (
                      <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-700">
                        {pending}
                      </span>
                    ) : null}
                  </Link>
                  {active && subs.length > 1 ? (
                    <ul className="mt-1 space-y-0.5 border-l border-[#f1e7df] pl-3">
                      {subs.map((sub) => (
                        <li key={sub.href}>
                          <Link
                            href={sub.href}
                            onClick={() => setMobileOpen(false)}
                            className={`block rounded-lg px-3 py-2 text-[13px] font-medium transition ${
                              pathname === sub.href || (sub.href !== "/admin/import" && pathname.startsWith(`${sub.href}/`))
                                ? "bg-brand-50 text-brand-700"
                                : "text-stone-500 hover:bg-stone-50 hover:text-brand-700"
                            }`}
                          >
                            {sub.label}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>

          <p className="mt-6 px-2 pb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-stone-400">Shortcuts</p>
          <ul className="space-y-1 text-sm">
            <li>
              <Link
                href="/guest"
                target="_blank"
                className="flex items-center gap-3 rounded-xl px-3 py-2.5 font-medium text-stone-600 hover:bg-brand-50 hover:text-brand-700"
              >
                <span className="text-base">👤</span> Guest portal
              </Link>
            </li>
            <li>
              <Link
                href="/"
                target="_blank"
                className="flex items-center gap-3 rounded-xl px-3 py-2.5 font-medium text-stone-600 hover:bg-brand-50 hover:text-brand-700"
              >
                <span className="text-base">🏠</span> Public home
              </Link>
            </li>
            {adminOnly ? (
              <li>
                {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
                <a
                  href="/api/admin/records/export"
                  className="flex items-center gap-3 rounded-xl px-3 py-2.5 font-medium text-stone-600 hover:bg-brand-50 hover:text-brand-700"
                >
                  <span className="text-base">⬇️</span> Export register
                </a>
              </li>
            ) : null}
          </ul>

          <div className="mt-6 rounded-2xl border border-[#f1e7df] bg-[#fffdfb] p-3.5">
            <div className="flex items-center justify-between">
              <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-stone-400">Team online</p>
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                {presence.count ?? 0}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {(presence.admins ?? []).slice(0, 4).map((person) => (
                <span
                  key={person.id}
                  className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-1 text-[10px] font-semibold text-stone-600 ring-1 ring-[#f1e7df]"
                  title={`${person.email} · ${roleLabel(person.role)}`}
                >
                  <span className="flex h-4 w-4 items-center justify-center rounded-full bg-brand-100 text-[8px] font-bold text-brand-700">
                    {person.name
                      .split(" ")
                      .filter(Boolean)
                      .slice(0, 2)
                      .map((part) => part[0])
                      .join("")}
                  </span>
                  {person.name.split(" ")[0]}
                </span>
              ))}
              {(presence.count ?? 0) === 0 ? <span className="text-[11px] text-stone-400">Reconnecting…</span> : null}
            </div>
          </div>

          <button
            type="button"
            onClick={() => void doFlush(true)}
            className="mt-3 flex w-full items-center justify-between rounded-xl border border-[#f1e7df] px-3 py-2.5 text-xs font-semibold text-stone-600 transition hover:border-brand-200 hover:text-brand-700"
          >
            <span className="inline-flex items-center gap-2">
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path
                  d="M4 12a8 8 0 0114-5m2 3a8 8 0 01-14 5M4 5v4h4m12 10v-4h-4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              Sync now
            </span>
            <span className="text-[10px] text-stone-400">{syncing ? "…" : pending > 0 ? `${pending} queued` : "Up to date"}</span>
          </button>

          {queue.total > 0 ? (
            <div className="mt-2 rounded-xl border border-[#f1e7df] bg-white p-2.5 text-[11px]">
              <div className="flex flex-wrap gap-1">
                {queue.pending > 0 ? (
                  <span className="badge bg-amber-50 text-amber-700 ring-amber-200">{queue.pending} pending</span>
                ) : null}
                {queue.conflicts > 0 ? (
                  <span className="badge bg-purple-50 text-purple-700 ring-purple-200">{queue.conflicts} conflict</span>
                ) : null}
                {queue.failed > 0 ? (
                  <span className="badge bg-rose-50 text-rose-700 ring-rose-200">{queue.failed} failed</span>
                ) : null}
              </div>
              {queue.authRequired ? (
                <p className="mt-2 leading-relaxed text-amber-800">
                  Session expired — <Link href="/login" className="font-semibold underline">sign in again</Link> to replay the queue. Nothing is lost.
                </p>
              ) : null}
              <button
                type="button"
                onClick={() => setReviewOpen(true)}
                className="mt-2 w-full rounded-lg bg-stone-100 px-2 py-1.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-200"
              >
                Review queued changes
              </button>
            </div>
          ) : null}
        </nav>

        <div className="border-t border-[#f6eee7] p-3">
          <div className="flex items-center gap-3 rounded-xl px-2 py-2">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-brand-600 text-xs font-bold text-white">
              {initials || "AD"}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-stone-900">{admin.name}</p>
              <p className="truncate text-[11px] uppercase tracking-wide text-brand-600">{roleText}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void signOut()}
            disabled={signingOut}
            className="mt-1 w-full rounded-lg px-2 py-2 text-left text-xs font-semibold text-stone-500 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-60"
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </aside>

      <div className="relative z-10 flex min-w-0 flex-1 flex-col">
        {!online ? (
          <div className="no-print bg-amber-500 px-4 py-2 text-center text-xs font-semibold text-white">
            Offline mode · you can still search saved records, capture changes and queue imports. Everything syncs automatically when the network returns.
          </div>
        ) : null}
        {queue.authRequired ? (
          <div className="no-print flex flex-wrap items-center justify-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-center text-xs font-medium text-amber-800">
            <span>Your session expired. Queued changes are safe on this device — sign in again to replay them.</span>
            <Link href="/login" className="font-bold underline">Sign in</Link>
          </div>
        ) : null}
        {updateReady ? (
          <div className="no-print flex flex-wrap items-center justify-center gap-3 border-b border-brand-200 bg-brand-50 px-4 py-2 text-center text-xs font-medium text-brand-900">
            <span>A new version of the registry is ready.</span>
            <button
              type="button"
              onClick={() => void applyUpdate()}
              className="rounded-lg bg-brand-600 px-3 py-1 text-[11px] font-bold text-white hover:bg-brand-500"
            >
              Reload to update
            </button>
          </div>
        ) : null}
        {syncMessage ? (
          <div className="no-print border-b border-emerald-100 bg-emerald-50 px-4 py-2 text-center text-xs font-medium text-emerald-700">
            {syncMessage}
          </div>
        ) : null}
        <header className="app-header sticky top-0 z-20 border-b border-[#f1e7df] bg-white/90 backdrop-blur">
          <div className="flex items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="flex min-w-0 items-center gap-2 sm:gap-3">
              <button
                className="shrink-0 rounded-lg border border-[#f1e7df] p-2 text-stone-500 hover:bg-brand-50 lg:hidden"
                onClick={() => setMobileOpen(true)}
                aria-label="Open menu"
              >
                <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M4 6h16M4 12h16M4 18h16" strokeLinecap="round" />
                </svg>
              </button>
              <div className="min-w-0">
                <p className="truncate text-[10px] font-semibold uppercase tracking-[0.16em] text-brand-600">
                  {admin.role === "root" ? "Root workspace" : `${roleText} workspace`}
                </p>
                <h1 className="truncate text-sm font-bold text-stone-900 sm:text-base">
                  {activeItem?.label ?? "Membership registry"}
                </h1>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <ConnectionBadge className="hidden md:inline-flex" />
              <OnlineCounter compact className="hidden sm:inline-flex" />
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setProfileOpen((value) => !value)}
                  className="flex items-center gap-2 rounded-full border border-[#f1e7df] bg-white py-1 pl-1 pr-3 text-xs font-semibold text-stone-700 hover:border-brand-200"
                >
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-brand-600 text-[10px] font-bold text-white">
                    {initials || "AD"}
                  </span>
                  <span className="hidden max-w-[120px] truncate sm:block">{admin.name}</span>
                  <span className="text-stone-400">▾</span>
                </button>
                {profileOpen ? (
                  <div className="absolute right-0 mt-2 w-60 rounded-xl border border-[#f1e7df] bg-white p-2 shadow-lg">
                    <div className="px-2 py-1.5">
                      <p className="truncate text-sm font-semibold text-stone-900">{admin.name}</p>
                      <p className="truncate text-[11px] text-stone-500">{admin.email}</p>
                      <span className="badge mt-1 bg-brand-50 text-brand-700 ring-brand-200">{roleText}</span>
                    </div>
                    {permissions.includes("settings.view") ? (
                      <Link
                        href="/admin/settings"
                        onClick={() => setProfileOpen(false)}
                        className="mt-1 block rounded-lg px-2 py-2 text-xs font-semibold text-stone-600 hover:bg-brand-50"
                      >
                        Settings
                      </Link>
                    ) : null}
                    {permissions.includes("audit.view") ? (
                      <Link
                        href="/admin/audit"
                        onClick={() => setProfileOpen(false)}
                        className="mt-1 block rounded-lg px-2 py-2 text-xs font-semibold text-stone-600 hover:bg-brand-50"
                      >
                        Audit log
                      </Link>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void signOut()}
                      className="mt-1 w-full rounded-lg px-2 py-2 text-left text-xs font-semibold text-rose-600 hover:bg-rose-50"
                    >
                      Sign out
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </header>
        <main className="flex-1 px-3 py-4 pb-24 sm:px-6 sm:py-7 lg:pb-7 print-full">{children}</main>
      </div>

      <MobileTabBar items={nav} badges={{ "/admin/import": pending }} />

      {reviewOpen ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-stone-900/40 p-0 backdrop-blur-sm sm:items-center sm:p-6">
          <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-[#f1e7df] px-5 py-4">
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-brand-600">Offline queue</p>
                <h3 className="text-lg font-bold text-stone-900">
                  Queued changes on this device {queue.total ? `(${queue.total})` : ""}
                </h3>
                <p className="mt-0.5 text-[11px] text-stone-500">
                  Changes replay with a stable operation ID so retries never apply twice. Resolve conflicts explicitly below.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReviewOpen(false)}
                className="rounded-lg p-1.5 text-stone-400 hover:bg-stone-100"
                aria-label="Close queue review"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto scroll-thin px-5 py-4">
              {queueItems.length === 0 ? (
                <p className="py-8 text-center text-sm text-stone-500">The queue is empty — everything on this device is synced.</p>
              ) : (
                <ul className="space-y-3">
                  {queueItems.map((op) => (
                    <li key={op.id} className="rounded-xl border border-[#f1e7df] p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-stone-800">{operationTitle(op)}</p>
                          <p className="mt-0.5 text-[11px] text-stone-500">
                            Queued {new Date(op.queuedAt).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}
                            {op.attempts ? ` · ${op.attempts} attempt(s)` : ""}
                          </p>
                        </div>
                        <span className={`badge ${STATUS_STYLE[op.status] ?? "bg-stone-100 text-stone-600 ring-stone-200"}`}>
                          {op.status}
                        </span>
                      </div>
                      {op.lastError ? (
                        <p className="mt-2 rounded-lg bg-stone-50 px-2.5 py-1.5 text-[11px] leading-relaxed text-stone-600">
                          {op.lastError}
                        </p>
                      ) : null}
                      {op.authRequired ? (
                        <p className="mt-2 text-[11px] font-medium text-amber-800">
                          Sign in again to replay this change; it stays queued until then.
                        </p>
                      ) : null}
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {op.status === "conflict" && op.id ? (
                          <>
                            <button
                              type="button"
                              disabled={resolvingId === op.id}
                              onClick={() => void handleResolve(op.id!, "keep-server")}
                              className="rounded-lg bg-stone-100 px-2.5 py-1.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-200 disabled:opacity-50"
                            >
                              Keep server version
                            </button>
                            {op.kind === "update" || op.kind === "delete" ? (
                              <button
                                type="button"
                                disabled={resolvingId === op.id}
                                onClick={() => void handleResolve(op.id!, "keep-mine")}
                                className="rounded-lg bg-brand-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-brand-500 disabled:opacity-50"
                              >
                                Keep my change
                              </button>
                            ) : null}
                            <button
                              type="button"
                              disabled={resolvingId === op.id}
                              onClick={() => void handleDiscard(op.id!)}
                              className="rounded-lg px-2.5 py-1.5 text-[11px] font-semibold text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                            >
                              Discard
                            </button>
                          </>
                        ) : null}
                        {op.status === "failed" && op.id ? (
                          <>
                            <button
                              type="button"
                              disabled={resolvingId === op.id}
                              onClick={() => void handleRetry(op.id!)}
                              className="rounded-lg bg-brand-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-brand-500 disabled:opacity-50"
                            >
                              Retry
                            </button>
                            <button
                              type="button"
                              disabled={resolvingId === op.id}
                              onClick={() => void handleDiscard(op.id!)}
                              className="rounded-lg px-2.5 py-1.5 text-[11px] font-semibold text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                            >
                              Discard
                            </button>
                          </>
                        ) : null}
                        {op.status === "pending" && op.id ? (
                          <button
                            type="button"
                            disabled={resolvingId === op.id}
                            onClick={() => void handleDiscard(op.id!)}
                            className="rounded-lg px-2.5 py-1.5 text-[11px] font-semibold text-stone-500 hover:bg-stone-100 disabled:opacity-50"
                          >
                            Discard
                          </button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#f1e7df] px-5 py-4">
              <p className="text-[11px] text-stone-500">
                {queue.authRequired ? "Sign in again before syncing." : "Conflicts must be resolved before they replay."}
              </p>
              <div className="flex gap-2">
                <button type="button" className="btn-secondary text-xs" onClick={() => setReviewOpen(false)}>
                  Close
                </button>
                <button
                  type="button"
                  className="btn-primary text-xs"
                  disabled={syncing || queue.total === 0}
                  onClick={() => void doFlush(true)}
                >
                  {syncing ? "Syncing…" : "Sync now"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
