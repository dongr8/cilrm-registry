"use client";

import type { MemberRecord } from "@/lib/member-schema";

export type DuplicateSample = { memberId: string; name: string; reason: string };
export type ImportErrorDetail = {
  row?: number;
  memberId?: string;
  name?: string;
  reason: string;
  kind?: "invalid" | "duplicate" | "failed";
};

/** Original workbook/paste bytes preserved verbatim alongside the import row. */
export type SourceFilePayload = {
  name: string;
  type: string;
  size: number;
  sha256?: string;
  base64: string;
};

export type ImportSummary = {
  importId: number | null;
  inserted: number;
  updated: number;
  skipped: number;
  failed: number;
  processed: number;
  duplicates: number;
  duplicateSamples: DuplicateSample[];
  errors: ImportErrorDetail[];
  done: boolean;
};

export type RunImportProgress = {
  batch: number;
  totalBatches: number;
  processed: number;
  inserted: number;
  skipped: number;
  duplicates: number;
  failed: number;
};

export type RunImportOptions = {
  rows: MemberRecord[];
  fileName: string;
  fileType: string;
  source: string;
  batchSize?: number;
  /** Stable operation id; batch keys are derived from it so retries are idempotent. */
  opId?: string;
  importId?: number | null;
  startBatch?: number;
  totalBatches?: number;
  sourceFile?: SourceFilePayload;
  onProgress?: (progress: RunImportProgress) => void;
};

export function newOperationId(prefix = "op"): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch {
    /* fall through */
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Thrown when an import stops part-way (network drop, server error, session
 * expiry). Carries everything needed to queue/resume from the exact batch that
 * did not complete, reusing the same base op id so earlier batches are not
 * re-applied.
 */
export class ImportProgressError extends Error {
  code: "NETWORK" | "SERVER" | "AUTH" | "FORBIDDEN" | "FAILED";
  retryable: boolean;
  authRequired: boolean;
  status: number;
  importId: number | null;
  baseOpId: string;
  nextBatch: number;
  totalBatches: number;
  remainingRows: MemberRecord[];
  totals: ImportSummary;
  fileName: string;
  fileType: string;
  source: string;
  batchSize: number;
  sourceFile?: SourceFilePayload;

  constructor(
    message: string,
    info: {
      code: ImportProgressError["code"];
      status?: number;
      importId: number | null;
      baseOpId: string;
      nextBatch: number;
      totalBatches: number;
      remainingRows: MemberRecord[];
      totals: ImportSummary;
      fileName: string;
      fileType: string;
      source: string;
      batchSize: number;
      sourceFile?: SourceFilePayload;
    },
  ) {
    super(message);
    this.name = "ImportProgressError";
    this.code = info.code;
    this.status = info.status ?? 0;
    this.retryable = info.code === "NETWORK" || info.code === "SERVER" || info.code === "AUTH";
    this.authRequired = info.code === "AUTH";
    this.importId = info.importId;
    this.baseOpId = info.baseOpId;
    this.nextBatch = info.nextBatch;
    this.totalBatches = info.totalBatches;
    this.remainingRows = info.remainingRows;
    this.totals = info.totals;
    this.fileName = info.fileName;
    this.fileType = info.fileType;
    this.source = info.source;
    this.batchSize = info.batchSize;
    this.sourceFile = info.sourceFile;
  }
}

type BulkResponse = {
  ok?: boolean;
  code?: string;
  error?: string;
  importId?: number;
  inserted?: number;
  updated?: number;
  skipped?: number;
  failed?: number;
  processed?: number;
  duplicates?: number;
  duplicateSamples?: DuplicateSample[];
  errors?: ImportErrorDetail[];
  done?: boolean;
};

export async function runImport({
  rows,
  fileName,
  fileType,
  source,
  batchSize = 500,
  opId,
  importId: initialImportId = null,
  startBatch: initialStartBatch = 0,
  totalBatches: providedTotalBatches,
  sourceFile,
  onProgress,
}: RunImportOptions): Promise<ImportSummary> {
  const baseOpId = opId || newOperationId("import");
  const startBatch = Math.max(0, initialStartBatch);
  const totalBatches =
    providedTotalBatches ?? startBatch + Math.max(1, Math.ceil(rows.length / batchSize));
  let importId: number | null = initialImportId ?? null;
  const totals: ImportSummary = {
    importId: null,
    inserted: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    processed: 0,
    duplicates: 0,
    duplicateSamples: [],
    errors: [],
    done: false,
  };

  for (let batch = startBatch; batch < totalBatches; batch += 1) {
    const localIndex = batch - startBatch;
    const slice = rows.slice(localIndex * batchSize, (localIndex + 1) * batchSize);
    if (!slice.length && batch > startBatch) {
      // Nothing left in a resumed import; let the final marker settle below.
      break;
    }
    const batchKey = `${baseOpId}:b${batch}`;
    let response: Response;
    try {
      response = await fetch("/api/admin/records/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": batchKey },
        body: JSON.stringify({
          opId: batchKey,
          batchKey,
          importId,
          fileName,
          fileType,
          source,
          rows: slice,
          batchIndex: batch,
          totalBatches,
          startIndex: batch * batchSize,
          sourceFile: batch === 0 ? sourceFile : undefined,
        }),
      });
    } catch {
      throw buildProgressError("Network unavailable", "NETWORK", 0, {
        importId,
        baseOpId,
        nextBatch: batch,
        totalBatches,
        rows,
        startBatch,
        totals,
        fileName,
        fileType,
        source,
        batchSize,
        sourceFile,
      });
    }

    const data = (await response.json().catch(() => ({}))) as BulkResponse;
    if (response.status === 401) {
      throw buildProgressError(data.error || "Session expired — sign in again to finish the import", "AUTH", 401, {
        importId,
        baseOpId,
        nextBatch: batch,
        totalBatches,
        rows,
        startBatch,
        totals,
        fileName,
        fileType,
        source,
        batchSize,
        sourceFile,
      });
    }
    if (!response.ok || !data.ok) {
      const retryable =
        response.status >= 500 ||
        response.status === 429 ||
        data.code === "OPERATION_IN_PROGRESS" ||
        data.code === "RETRYABLE";
      const code = response.status === 403 ? "FORBIDDEN" : retryable ? "SERVER" : "FAILED";
      throw buildProgressError(data.error ?? `Import batch failed (${response.status})`, code, response.status, {
        importId,
        baseOpId,
        nextBatch: batch,
        totalBatches,
        rows,
        startBatch,
        totals,
        fileName,
        fileType,
        source,
        batchSize,
        sourceFile,
      });
    }

    if (importId === null && typeof data.importId === "number") importId = data.importId;
    totals.inserted += data.inserted ?? 0;
    totals.updated += data.updated ?? 0;
    totals.skipped += data.skipped ?? 0;
    totals.failed += data.failed ?? 0;
    totals.processed += data.processed ?? slice.length;
    totals.duplicates += data.duplicates ?? 0;
    if (data.duplicateSamples?.length && totals.duplicateSamples.length < 20) {
      totals.duplicateSamples.push(...data.duplicateSamples.slice(0, 20 - totals.duplicateSamples.length));
    }
    if (data.errors?.length && totals.errors.length < 50) {
      totals.errors.push(...data.errors.slice(0, 50 - totals.errors.length));
    }
    totals.done = Boolean(data.done);
    onProgress?.({
      batch: batch + 1,
      totalBatches,
      processed: totals.processed,
      inserted: totals.inserted,
      skipped: totals.skipped,
      duplicates: totals.duplicates,
      failed: totals.failed,
    });
  }

  totals.importId = importId;
  totals.done = true;
  return totals;
}

function buildProgressError(
  message: string,
  code: ImportProgressError["code"],
  status: number,
  args: {
    importId: number | null;
    baseOpId: string;
    nextBatch: number;
    totalBatches: number;
    rows: MemberRecord[];
    startBatch: number;
    totals: ImportSummary;
    fileName: string;
    fileType: string;
    source: string;
    batchSize: number;
    sourceFile?: SourceFilePayload;
  },
): ImportProgressError {
  const remainingRows = args.rows.slice((args.nextBatch - args.startBatch) * args.batchSize);
  return new ImportProgressError(message, {
    code,
    status,
    importId: args.importId,
    baseOpId: args.baseOpId,
    nextBatch: args.nextBatch,
    totalBatches: args.totalBatches,
    remainingRows,
    totals: { ...args.totals, importId: args.importId, done: false },
    fileName: args.fileName,
    fileType: args.fileType,
    source: args.source,
    batchSize: args.batchSize,
    sourceFile: args.sourceFile,
  });
}
