"use client";

import type { MemberRecord } from "@/lib/member-schema";
import {
  ImportProgressError,
  newOperationId,
  runImport,
  type ImportErrorDetail,
  type ImportSummary,
  type SourceFilePayload,
} from "@/lib/import-client";

const DB_NAME = "meridian-offline";
const DB_VERSION = 1;
const QUEUE_STORE = "queue";
const CACHE_STORE = "cache";

export type QueueStatus = "pending" | "syncing" | "failed" | "conflict";

type OperationBase = {
  id?: number;
  /** Stable id generated once per user change; sent to the server for idempotent replay. */
  opId: string;
  status: QueueStatus;
  attempts: number;
  queuedAt: string;
  updatedAt: string;
  lastAttemptAt?: string;
  nextRetryAt?: string;
  lastError?: string;
  errorCode?: string;
  authRequired?: boolean;
  /** Server's current record returned on a 409 conflict, used for explicit resolution. */
  conflictServerRecord?: unknown;
};

type OperationPayload =
  | { kind: "create"; record: MemberRecord }
  | { kind: "update"; recordId: number; record: MemberRecord; baseVersion?: number }
  | { kind: "delete"; recordId: number }
  | {
      kind: "import";
      fileName: string;
      fileType: string;
      source: string;
      rows: MemberRecord[];
      importId?: number | null;
      baseOpId?: string;
      startBatch?: number;
      totalBatches?: number;
      batchSize?: number;
      sourceFile?: SourceFilePayload;
    };

export type QueuedOperation = OperationBase & OperationPayload;

type NewOperationInput = OperationPayload & { opId?: string; queuedAt?: string };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("Offline storage is not available in this browser"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(QUEUE_STORE)) {
        database.createObjectStore(QUEUE_STORE, { keyPath: "id", autoIncrement: true });
      }
      if (!database.objectStoreNames.contains(CACHE_STORE)) {
        database.createObjectStore(CACHE_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Unable to open offline storage"));
  });
}

function tx<T>(store: string, mode: IDBTransactionMode, run: (objectStore: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (database) =>
      new Promise<T>((resolve, reject) => {
        const transaction = database.transaction(store, mode);
        let result: T;
        const request = run(transaction.objectStore(store));
        request.onsuccess = () => {
          result = request.result;
        };
        request.onerror = () => reject(request.error);
        transaction.oncomplete = () => {
          database.close();
          resolve(result);
        };
        transaction.onerror = () => {
          database.close();
          reject(transaction.error ?? request.error);
        };
        transaction.onabort = () => {
          database.close();
          reject(transaction.error ?? request.error ?? new Error("Storage transaction aborted"));
        };
      }),
  );
}

/** Ask the browser to make this device's storage permanent (not evictable). */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted?.()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function storageEstimate(): Promise<{ usage: number; quota: number; persisted: boolean }> {
  try {
    const estimate = (await navigator.storage?.estimate?.()) ?? {};
    const persisted = (await navigator.storage?.persisted?.()) ?? false;
    return { usage: estimate.usage ?? 0, quota: estimate.quota ?? 0, persisted };
  } catch {
    return { usage: 0, quota: 0, persisted: false };
  }
}

function notifyQueueChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("meridian:queue-changed"));
}

function normalizeOperation(raw: Partial<QueuedOperation>): QueuedOperation {
  const now = new Date().toISOString();
  const queuedAt = raw.queuedAt ?? now;
  const opId = raw.opId || `legacy-${raw.id ?? "op"}-${queuedAt}`;
  const payload = raw as OperationPayload;
  if (payload.kind === "import") {
    const baseOpId = payload.baseOpId || opId;
    return {
      ...(payload as Extract<QueuedOperation, { kind: "import" }>),
      id: raw.id,
      opId,
      baseOpId,
      status: raw.status ?? "pending",
      attempts: raw.attempts ?? 0,
      queuedAt,
      updatedAt: raw.updatedAt ?? queuedAt,
      lastAttemptAt: raw.lastAttemptAt,
      nextRetryAt: raw.nextRetryAt,
      lastError: raw.lastError,
      errorCode: raw.errorCode,
      authRequired: raw.authRequired,
      conflictServerRecord: raw.conflictServerRecord,
    };
  }
  return {
    ...(payload as Exclude<QueuedOperation, { kind: "import" }>),
    id: raw.id,
    opId,
    status: raw.status ?? "pending",
    attempts: raw.attempts ?? 0,
    queuedAt,
    updatedAt: raw.updatedAt ?? queuedAt,
    lastAttemptAt: raw.lastAttemptAt,
    nextRetryAt: raw.nextRetryAt,
    lastError: raw.lastError,
    errorCode: raw.errorCode,
    authRequired: raw.authRequired,
    conflictServerRecord: raw.conflictServerRecord,
  } as QueuedOperation;
}

export async function queueOperation(input: NewOperationInput): Promise<QueuedOperation> {
  const now = new Date().toISOString();
  const opId = input.opId || newOperationId(input.kind === "import" ? "import" : "op");
  const operation = normalizeOperation({
    ...input,
    opId,
    queuedAt: input.queuedAt ?? now,
    status: "pending",
    attempts: 0,
    updatedAt: now,
  } as Partial<QueuedOperation>);
  try {
    const key = await tx<IDBValidKey>(QUEUE_STORE, "readwrite", (store) => store.add(operation));
    operation.id = typeof key === "number" ? key : undefined;
    notifyQueueChanged();
  } catch {
    /* storage unavailable (private mode) — caller still shows an error toast */
  }
  return operation;
}

export async function readQueue(): Promise<QueuedOperation[]> {
  try {
    const raw = await tx<Partial<QueuedOperation>[]>(
      QUEUE_STORE,
      "readonly",
      (store) => store.getAll() as IDBRequest<Partial<QueuedOperation>[]>,
    );
    return raw
      .map(normalizeOperation)
      .sort((a, b) => (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER));
  } catch {
    return [];
  }
}

export async function queueSize(): Promise<number> {
  try {
    return await tx<number>(QUEUE_STORE, "readonly", (store) => store.count());
  } catch {
    return 0;
  }
}

export type QueueSummary = {
  total: number;
  pending: number;
  conflicts: number;
  failed: number;
  authRequired: boolean;
};

export async function queueSummary(): Promise<QueueSummary> {
  const operations = await readQueue();
  return {
    total: operations.length,
    pending: operations.filter((op) => op.status === "pending" || op.status === "syncing").length,
    conflicts: operations.filter((op) => op.status === "conflict").length,
    failed: operations.filter((op) => op.status === "failed").length,
    authRequired: operations.some((op) => op.authRequired),
  };
}

async function putOperation(operation: QueuedOperation): Promise<void> {
  await tx(QUEUE_STORE, "readwrite", (store) => store.put(operation));
  notifyQueueChanged();
}

async function removeOperation(id: number): Promise<void> {
  await tx(QUEUE_STORE, "readwrite", (store) => store.delete(id));
  notifyQueueChanged();
}

/** Re-queue a failed operation after the user has reviewed/fixed the cause. */
export async function retryOperation(id: number): Promise<boolean> {
  const operations = await readQueue();
  const operation = operations.find((op) => op.id === id);
  if (!operation) return false;
  const next: QueuedOperation = {
    ...operation,
    status: "pending",
    attempts: 0,
    updatedAt: new Date().toISOString(),
    nextRetryAt: undefined,
    lastError: undefined,
    errorCode: undefined,
    authRequired: false,
  };
  await putOperation(next);
  return true;
}

export async function discardOperation(id: number): Promise<void> {
  await removeOperation(id);
}

/**
 * Resolve a 409 conflict explicitly:
 *  - "keep-server": discard the queued local change and accept the server state.
 *  - "keep-mine": for updates, rebase on the server's current version and retry.
 */
export async function resolveConflict(id: number, resolution: "keep-server" | "keep-mine"): Promise<boolean> {
  const operations = await readQueue();
  const operation = operations.find((op) => op.id === id);
  if (!operation) return false;
  if (resolution === "keep-server") {
    await removeOperation(id);
    return true;
  }
  if (operation.kind === "update") {
    const server = operation.conflictServerRecord as { version?: number } | null | undefined;
    if (!server || typeof server.version !== "number") return false;
    const next: QueuedOperation = {
      ...operation,
      baseVersion: server.version,
      status: "pending",
      attempts: 0,
      updatedAt: new Date().toISOString(),
      nextRetryAt: undefined,
      lastError: undefined,
      errorCode: undefined,
      authRequired: false,
      conflictServerRecord: undefined,
    };
    await putOperation(next);
    return true;
  }
  if (operation.kind === "delete") {
    const next: QueuedOperation = {
      ...operation,
      status: "pending",
      attempts: 0,
      updatedAt: new Date().toISOString(),
      nextRetryAt: undefined,
      lastError: undefined,
      errorCode: undefined,
      authRequired: false,
    };
    await putOperation(next);
    return true;
  }
  return false;
}

export async function cacheSet(key: string, value: unknown): Promise<void> {
  if (value === null || value === undefined) {
    try {
      await tx(CACHE_STORE, "readwrite", (store) => store.delete(key));
    } catch {
      /* ignore unavailable storage */
    }
    return;
  }
  try {
    await tx(CACHE_STORE, "readwrite", (store) =>
      store.put({ key, value, savedAt: new Date().toISOString() }),
    );
  } catch {
    /* ignore unavailable storage */
  }
}

export async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const row = await tx<{ key: string; value: T } | undefined>(CACHE_STORE, "readonly", (store) => store.get(key));
    return row?.value ?? null;
  } catch {
    return null;
  }
}

/**
 * Remove all private/local state on sign-out: the IndexedDB queue + cached
 * register copy, Cache Storage (app shell/pages), and service-worker caches.
 */
export async function clearOfflineState(): Promise<void> {
  try {
    if (typeof indexedDB !== "undefined") {
      await new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(DB_NAME);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      });
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    /* ignore */
  }
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "CLEAR_CACHES" });
  } catch {
    /* ignore */
  }
  try {
    if (typeof localStorage !== "undefined") {
      const remove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && (key.startsWith("meridian") || key.startsWith("cilrmng"))) remove.push(key);
      }
      for (const key of remove) localStorage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
  notifyQueueChanged();
  if (typeof window !== "undefined") window.dispatchEvent(new Event("meridian:cache-cleared"));
}

export type FlushResult = {
  synced: number;
  remaining: number;
  failed: number;
  conflicts: number;
  authRequired: boolean;
  blocked: boolean;
};

type OperationOutcome =
  | { kind: "ok"; result?: unknown }
  | { kind: "auth"; message: string; patch?: Partial<Extract<QueuedOperation, { kind: "import" }>> }
  | { kind: "retryable"; message: string; code?: string; patch?: Partial<Extract<QueuedOperation, { kind: "import" }>> }
  | { kind: "failed"; message: string; code?: string; patch?: Partial<Extract<QueuedOperation, { kind: "import" }>> }
  | { kind: "conflict"; message: string; code?: string; serverRecord?: unknown };

type ImportPatch = Partial<Extract<QueuedOperation, { kind: "import" }>>;

function interpretResponse(
  response: Response,
  data: Record<string, unknown>,
  options: { allowNotFoundAsSuccess?: boolean } = {},
): OperationOutcome {
  const message =
    (typeof data.error === "string" && data.error) ||
    (response.status === 401 ? "Session expired — sign in again to sync" : `Server returned ${response.status}`);
  const code = typeof data.code === "string" ? data.code : undefined;

  if (response.status === 401) return { kind: "auth", message };
  if (response.ok && data.ok !== false) return { kind: "ok", result: data };
  if (response.status === 404 && options.allowNotFoundAsSuccess) return { kind: "ok", result: data };
  if (response.status === 409) {
    if (code === "OPERATION_IN_PROGRESS" || data.retryable === true) {
      return { kind: "retryable", message, code: code ?? "OPERATION_IN_PROGRESS", patch: undefined };
    }
    const serverRecord = data.record ?? data.current ?? null;
    return { kind: "conflict", message, code: code ?? "CONFLICT", serverRecord };
  }
  if (response.status === 403) return { kind: "failed", message, code: code ?? "FORBIDDEN" };
  if (response.status >= 500 || response.status === 429) {
    return { kind: "retryable", message, code: code ?? `HTTP_${response.status}` };
  }
  return { kind: "failed", message, code: code ?? `HTTP_${response.status}` };
}

async function executeOperation(operation: QueuedOperation): Promise<OperationOutcome> {
  if (operation.kind === "import") {
    try {
      const summary: ImportSummary = await runImport({
        rows: operation.rows,
        fileName: operation.fileName,
        fileType: operation.fileType,
        source: operation.source,
        batchSize: operation.batchSize ?? 500,
        opId: operation.baseOpId || operation.opId,
        importId: operation.importId ?? null,
        startBatch: operation.startBatch ?? 0,
        totalBatches: operation.totalBatches,
        sourceFile: operation.sourceFile,
      });
      return { kind: "ok", result: { summary, importId: summary.importId } };
    } catch (error) {
      if (error instanceof ImportProgressError) {
        const patch: ImportPatch = {
          importId: error.importId,
          baseOpId: error.baseOpId,
          startBatch: error.nextBatch,
          totalBatches: error.totalBatches,
          rows: error.remainingRows,
        };
        if (error.code === "AUTH") return { kind: "auth", message: error.message, patch };
        if (error.retryable) return { kind: "retryable", message: error.message, code: error.code, patch };
        return { kind: "failed", message: error.message, code: error.code, patch };
      }
      return { kind: "retryable", message: error instanceof Error ? error.message : "Import interrupted" };
    }
  }

  let response: Response;
  try {
    if (operation.kind === "create") {
      response = await fetch("/api/admin/records", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": operation.opId },
        body: JSON.stringify({ record: operation.record, opId: operation.opId, clientRef: operation.opId }),
      });
    } else if (operation.kind === "update") {
      response = await fetch(`/api/admin/records/${operation.recordId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "Idempotency-Key": operation.opId },
        body: JSON.stringify({
          record: operation.record,
          opId: operation.opId,
          version: operation.baseVersion,
        }),
      });
    } else {
      response = await fetch(
        `/api/admin/records/${operation.recordId}?opId=${encodeURIComponent(operation.opId)}`,
        {
          method: "DELETE",
          headers: { "Idempotency-Key": operation.opId },
        },
      );
    }
  } catch (error) {
    return {
      kind: "retryable",
      message: error instanceof Error && error.message ? `Server unreachable (${error.message})` : "Server unreachable",
      code: "NETWORK",
    };
  }

  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (operation.kind === "delete" && response.status === 404) return { kind: "ok", result: data };
  if (operation.kind === "update" && response.status === 404) {
    return {
      kind: "conflict",
      message: "This record no longer exists on the server (it may have been removed on another device).",
      code: "NOT_FOUND",
      serverRecord: null,
    };
  }
  return interpretResponse(response, data);
}

function backoffDelay(attempts: number): number {
  const base = Math.min(5 * 60 * 1000, 5000 * 2 ** Math.max(0, attempts - 1));
  return base + Math.floor(Math.random() * 1000);
}

let currentFlush: Promise<FlushResult> | null = null;

/**
 * Replay queued operations in order with stable operation IDs.
 *  - 401 pauses the queue until the admin signs in again (nothing is dropped).
 *  - 409 marks the op as a conflict for explicit user resolution.
 *  - 4xx validation/permission errors mark the op as failed (kept, never dropped).
 *  - 5xx/network errors defer with exponential backoff.
 */
export function flushQueue(options: { force?: boolean } = {}): Promise<FlushResult> {
  if (currentFlush) return currentFlush;
  const run = performFlush(options).finally(() => {
    currentFlush = null;
  });
  currentFlush = run;
  return run;
}

async function performFlush(options: { force?: boolean }): Promise<FlushResult> {
  const operations = await readQueue();
  let synced = 0;
  let authRequired = false;
  let blocked = false;
  const nowMs = Date.now();

  for (const operation of operations) {
    if (!operation.id) continue;
    if (operation.status === "conflict" || operation.status === "failed") continue;
    if (!options.force && operation.nextRetryAt && Date.parse(operation.nextRetryAt) > nowMs) continue;

    const attempts = operation.attempts + 1;
    const nowIso = new Date().toISOString();
    const inFlight: QueuedOperation = {
      ...operation,
      status: "syncing",
      attempts,
      updatedAt: nowIso,
      lastAttemptAt: nowIso,
      nextRetryAt: undefined,
      authRequired: false,
    };
    try {
      await putOperation(inFlight);
    } catch {
      continue;
    }

    const outcome = await executeOperation(inFlight);

    if (outcome.kind === "ok") {
      await removeOperation(operation.id);
      synced += 1;
      continue;
    }

    if (outcome.kind === "auth") {
      const updated: QueuedOperation = {
        ...inFlight,
        ...(outcome.patch ?? {}),
        status: "pending",
        updatedAt: new Date().toISOString(),
        authRequired: true,
        lastError: outcome.message,
        errorCode: "AUTH_REQUIRED",
      } as QueuedOperation;
      try {
        await putOperation(updated);
      } catch {
        /* storage unavailable */
      }
      authRequired = true;
      break;
    }

    if (outcome.kind === "retryable") {
      const nextRetryAt = new Date(Date.now() + backoffDelay(attempts)).toISOString();
      const updated: QueuedOperation = {
        ...inFlight,
        ...(outcome.patch ?? {}),
        status: "pending",
        updatedAt: new Date().toISOString(),
        nextRetryAt,
        lastError: outcome.message,
        errorCode: outcome.code,
      } as QueuedOperation;
      try {
        await putOperation(updated);
      } catch {
        /* storage unavailable */
      }
      blocked = true;
      break;
    }

    if (outcome.kind === "conflict") {
      const updated: QueuedOperation = {
        ...inFlight,
        status: "conflict",
        updatedAt: new Date().toISOString(),
        lastError: outcome.message,
        errorCode: outcome.code,
        conflictServerRecord: outcome.serverRecord,
      } as QueuedOperation;
      try {
        await putOperation(updated);
      } catch {
        /* storage unavailable */
      }
      continue;
    }

    const updated: QueuedOperation = {
      ...inFlight,
      ...(outcome.patch ?? {}),
      status: "failed",
      updatedAt: new Date().toISOString(),
      lastError: outcome.message,
      errorCode: outcome.code,
    } as QueuedOperation;
    try {
      await putOperation(updated);
    } catch {
      /* storage unavailable */
    }
  }

  notifyQueueChanged();
  const summary = await queueSummary();
  return {
    synced,
    remaining: summary.total,
    failed: summary.failed,
    conflicts: summary.conflicts,
    authRequired,
    blocked,
  };
}

/** Re-exported so UI components can show import error + duplicate details. */
export type { ImportErrorDetail };
