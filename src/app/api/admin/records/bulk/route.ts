import { eq, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db } from "@/db";
import { importSources, imports, members, type ImportErrorDetail } from "@/db/schema";
import { logAudit } from "@/lib/auth";
import { authorize } from "@/lib/guard";
import { claimOperation, normalizeOpId, operationInProgressResponse } from "@/lib/idempotency";
import { MAX_SOURCE_BYTES } from "@/lib/import-limits";
import { generateMemberId, sanitizeRecord, toMemberColumns } from "@/lib/members";
import { DuplicateIndex, fingerprintOf, splitDuplicates } from "@/lib/duplicates";
import type { MemberRecord } from "@/lib/member-schema";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type SourceFileInput = {
  name?: string;
  type?: string;
  mimeType?: string;
  size?: number;
  sha256?: string;
  base64?: string;
  contentBase64?: string;
};

type BulkBody = {
  opId?: string;
  batchKey?: string;
  importId?: number | null;
  fileName?: string;
  fileType?: string;
  source?: string;
  rows?: MemberRecord[];
  batchIndex?: number;
  totalBatches?: number;
  startIndex?: number;
  sourceFile?: SourceFileInput;
};

const INSERT_CHUNK = 400;
const SCAN_PAGE = 5000;
const MAX_STORED_ERRORS = 200;
const MAX_RESPONSE_ERRORS = 50;

/** Build an index of every existing member so duplicates can be ignored. */
async function loadExistingIndex(): Promise<DuplicateIndex> {
  const index = new DuplicateIndex();
  let offset = 0;
  for (;;) {
    const page = await db
      .select({
        memberId: members.memberId,
        name: members.name,
        firstName: members.firstName,
        secondName: members.secondName,
        thirdName: members.thirdName,
        phone: members.phone,
        email: members.email,
      })
      .from(members)
      .orderBy(members.id)
      .limit(SCAN_PAGE)
      .offset(offset);
    for (const row of page) index.add(fingerprintOf(row));
    if (page.length < SCAN_PAGE) break;
    offset += SCAN_PAGE;
  }
  return index;
}

function decodeSourceFile(input: SourceFileInput): {
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  base64: string;
  sha256: string;
} | { error: string; status: number } {
  const raw = input.contentBase64 ?? input.base64 ?? "";
  if (!raw || typeof raw !== "string") return { error: "Source file payload is empty", status: 400 };
  const cleanBase64 = raw.includes(",") && raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(cleanBase64)) {
    return { error: "Source file payload is not valid base64", status: 400 };
  }
  const bytes = Buffer.from(cleanBase64, "base64");
  if (!bytes.length) return { error: "Source file payload is empty", status: 400 };
  if (bytes.length > MAX_SOURCE_BYTES) {
    return {
      error: `The original file is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the maximum kept source size is ${MAX_SOURCE_BYTES / 1024 / 1024} MB. Split the workbook and import in parts.`,
      status: 413,
    };
  }
  const canonicalBase64 = bytes.toString("base64");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (input.sha256 && input.sha256.toLowerCase() !== sha256) {
    return { error: "Source file checksum did not match the uploaded bytes", status: 400 };
  }
  return {
    fileName: (input.name || "Untitled source").slice(0, 180),
    mimeType: (input.mimeType || input.type || "application/octet-stream").slice(0, 120),
    bytes,
    base64: canonicalBase64,
    sha256,
  };
}

export async function POST(request: Request) {
  const gate = await authorize("records.import", "Import membership file");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;

  let body: BulkBody;
  try {
    body = (await request.json()) as BulkBody;
  } catch {
    return Response.json({ ok: false, error: "Invalid batch payload", code: "VALIDATION" }, { status: 400 });
  }

  const opId = normalizeOpId(body.opId ?? body.batchKey ?? request.headers.get("Idempotency-Key"));
  const batchKey = normalizeOpId(body.batchKey ?? opId);
  const claim = await claimOperation(opId, admin.id, "import.batch");
  if (claim.state === "done") {
    return Response.json({ ok: true, ...claim.result, replayed: true });
  }
  if (claim.state === "busy") return operationInProgressResponse();

  try {
    const rawRows = Array.isArray(body.rows) ? body.rows : [];
    if (!rawRows.length) {
      await claim.release();
      return Response.json({ ok: false, error: "Batch contains no rows", code: "VALIDATION" }, { status: 400 });
    }
    const batchIndex = body.batchIndex ?? 0;
    const totalBatches = Math.max(1, body.totalBatches ?? 1);
    const startIndex = body.startIndex ?? 0;

    // Validate/preserve the original source file before creating anything.
    let sourceFile:
      | { fileName: string; mimeType: string; bytes: Buffer; base64: string; sha256: string }
      | null = null;
    if (body.sourceFile && typeof body.sourceFile === "object") {
      const decoded = decodeSourceFile(body.sourceFile);
      if ("error" in decoded) {
        await claim.release();
        await logAudit(admin, "Import batch failed", decoded.error, {
          result: "failed",
          resourceType: "import",
          resourceId: batchKey ?? null,
          metadata: { reason: "source_file_rejected", status: decoded.status },
        });
        return Response.json({ ok: false, error: decoded.error, code: "SOURCE_REJECTED" }, { status: decoded.status });
      }
      sourceFile = decoded;
    }

    let importId = body.importId ?? null;
    let existingImport =
      importId !== null
        ? (await db.select().from(imports).where(eq(imports.id, importId)).limit(1))[0]
        : undefined;
    if (importId !== null && !existingImport) {
      await claim.release();
      return Response.json({ ok: false, error: "Import not found", code: "NOT_FOUND" }, { status: 404 });
    }
    if (!existingImport && batchKey) {
      existingImport = (await db.select().from(imports).where(eq(imports.batchKey, batchKey)).limit(1))[0];
      if (existingImport) importId = existingImport.id;
    }
    if (!existingImport) {
      const created = await db
        .insert(imports)
        .values({
          batchKey,
          fileName: body.fileName?.slice(0, 180) || "Untitled import",
          fileType: body.fileType ?? "csv",
          source: body.source ?? "upload",
          status: "processing",
          fileHash: sourceFile?.sha256 ?? "",
          fileSize: sourceFile?.bytes.length ?? 0,
          mimeType: sourceFile?.mimeType ?? "",
          createdBy: admin.id,
          createdByName: admin.name,
        })
        .returning();
      existingImport = created[0];
      importId = existingImport.id;
    }
    if (importId === null) {
      await claim.release();
      return Response.json({ ok: false, error: "Import could not be resolved", code: "SERVER" }, { status: 500 });
    }

    // Preserve the original uploaded bytes once per import (immutable).
    let sourceStored = false;
    if (sourceFile && importId !== null) {
      const insertedSource = await db
        .insert(importSources)
        .values({
          importId,
          fileName: sourceFile.fileName,
          mimeType: sourceFile.mimeType,
          sizeBytes: sourceFile.bytes.length,
          sha256: sourceFile.sha256,
          contentBase64: sourceFile.base64,
        })
        .onConflictDoNothing()
        .returning({ id: importSources.id });
      sourceStored = Boolean(insertedSource[0]);
      await db
        .update(imports)
        .set({ fileHash: sourceFile.sha256, fileSize: sourceFile.bytes.length, mimeType: sourceFile.mimeType })
        .where(eq(imports.id, importId));
    }

    // Normalise rows and capture per-row rejection details.
    const prepared: MemberRecord[] = [];
    const rowNumbers = new Map<MemberRecord, number>();
    const rowErrors: ImportErrorDetail[] = [];
    let failed = 0;

    for (let i = 0; i < rawRows.length; i += 1) {
      const record = sanitizeRecord(rawRows[i]);
      const rowNumber = startIndex + i + 1;
      const hasName = record.name || record.firstName || record.thirdName;
      if (!hasName && !record.memberId) {
        failed += 1;
        if (rowErrors.length < MAX_STORED_ERRORS) {
          rowErrors.push({
            row: rowNumber,
            memberId: record.memberId || undefined,
            name: record.name || [record.firstName, record.secondName, record.thirdName].filter(Boolean).join(" ") || undefined,
            reason: "Missing name and registration number",
            kind: "invalid",
          });
        }
        continue;
      }
      if (!record.memberId) record.memberId = generateMemberId(startIndex + i);
      if (!record.status) record.status = "Active";
      rowNumbers.set(record, rowNumber);
      prepared.push(record);
    }

    // Ignore anything that already exists (reg number, name, phone or e-mail),
    // and anything repeated inside this same file.
    const index = await loadExistingIndex();
    const { unique, duplicates } = splitDuplicates(prepared, index);

    for (const entry of duplicates) {
      if (rowErrors.length >= MAX_STORED_ERRORS) break;
      rowErrors.push({
        row: rowNumbers.get(entry.record),
        memberId: entry.record.memberId,
        name: [entry.record.firstName, entry.record.secondName, entry.record.thirdName].filter(Boolean).join(" ") || entry.record.name,
        reason: `Duplicate — matches existing ${entry.reason}`,
        kind: "duplicate",
      });
    }

    const duplicateSamples = duplicates.slice(0, 20).map((entry) => ({
      memberId: entry.record.memberId,
      name: [entry.record.firstName, entry.record.secondName, entry.record.thirdName].filter(Boolean).join(" ") || entry.record.name,
      reason: entry.reason,
    }));

    let insertedCount = 0;
    for (let offset = 0; offset < unique.length; offset += INSERT_CHUNK) {
      const chunk = unique.slice(offset, offset + INSERT_CHUNK);
      const values = chunk.map((record) => ({ memberId: record.memberId, importId, ...toMemberColumns(record) }));
      if (!values.length) continue;
      // onConflictDoNothing is a final safety net for the unique member_id index.
      const inserted = await db.insert(members).values(values).onConflictDoNothing().returning({ id: members.id });
      insertedCount += inserted.length;
    }

    const skippedCount = duplicates.length + Math.max(0, unique.length - insertedCount);
    const isFinal = batchIndex + 1 >= totalBatches;

    // Append per-row errors to the import report (capped).
    const existingErrors = Array.isArray(existingImport.errorDetails) ? existingImport.errorDetails : [];
    const combinedErrors = [...existingErrors, ...rowErrors].slice(-MAX_STORED_ERRORS);

    const updatedImport = (
      await db
        .update(imports)
        .set({
          status: isFinal ? (failed > 0 ? "completed_with_errors" : "completed") : "processing",
          rowsTotal: sql`${imports.rowsTotal} + ${rawRows.length}`,
          rowsImported: sql`${imports.rowsImported} + ${insertedCount}`,
          rowsSkipped: sql`${imports.rowsSkipped} + ${skippedCount}`,
          rowsFailed: sql`${imports.rowsFailed} + ${failed}`,
          columnCount: sql`greatest(${imports.columnCount}, 7)`,
          errorDetails: combinedErrors.length ? combinedErrors : null,
          completedAt: isFinal ? new Date() : existingImport.completedAt,
        })
        .where(eq(imports.id, importId))
        .returning()
    )[0];

    if (isFinal) {
      const finalImport = updatedImport ?? existingImport;
      await logAudit(
        admin,
        "Uploaded membership file",
        `${body.fileName ?? finalImport.fileName} · ${finalImport.rowsImported} new / ${finalImport.rowsSkipped} skipped / ${finalImport.rowsFailed} failed${finalImport.fileHash ? ` · sha256 ${finalImport.fileHash.slice(0, 12)}…` : ""}`,
        {
          result: finalImport.rowsFailed > 0 ? "failed" : "success",
          resourceType: "import",
          resourceId: finalImport.id,
          metadata: {
            importId: finalImport.id,
            fileName: finalImport.fileName,
            fileHash: finalImport.fileHash || null,
            fileSize: finalImport.fileSize || null,
            rowsTotal: finalImport.rowsTotal,
            rowsImported: finalImport.rowsImported,
            rowsSkipped: finalImport.rowsSkipped,
            rowsFailed: finalImport.rowsFailed,
          },
        },
      );
    }

    const result = {
      importId,
      processed: rawRows.length,
      inserted: insertedCount,
      updated: 0,
      skipped: skippedCount,
      failed,
      duplicates: duplicates.length,
      duplicateSamples,
      errors: rowErrors.slice(0, MAX_RESPONSE_ERRORS),
      batchIndex,
      totalBatches,
      done: isFinal,
      sourceStored,
      fileHash: sourceFile?.sha256 ?? existingImport.fileHash ?? "",
      fileSize: sourceFile?.bytes.length ?? existingImport.fileSize ?? 0,
    };
    await claim.finish(result, importId);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    await claim.release();
    const message = (error as Error).message ?? "Import batch failed";
    await logAudit(admin, "Import batch failed", message, {
      result: "failed",
      resourceType: "import",
      resourceId: batchKey ?? null,
      metadata: { reason: "server_error" },
    });
    return Response.json({ ok: false, error: "Import batch failed — please retry." }, { status: 500 });
  }
}
