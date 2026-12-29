import { desc, inArray } from "drizzle-orm";
import { db } from "@/db";
import { importSources, imports } from "@/db/schema";
import { authorize } from "@/lib/guard";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const gate = await authorize("imports.view", "View import history");
  if (!gate.ok) return gate.response;

  const url = new URL(request.url);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
  const rows = await db.select().from(imports).orderBy(desc(imports.createdAt)).limit(limit);
  const ids = rows.map((row) => row.id);
  const sourceRows = ids.length
    ? await db
        .select({ importId: importSources.importId })
        .from(importSources)
        .where(inArray(importSources.importId, ids))
    : [];
  const withSource = new Set(sourceRows.map((row) => row.importId));

  return Response.json({
    ok: true,
    imports: rows.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      fileType: row.fileType,
      source: row.source,
      status: row.status,
      rowsTotal: row.rowsTotal,
      rowsImported: row.rowsImported,
      rowsUpdated: row.rowsUpdated,
      rowsSkipped: row.rowsSkipped,
      rowsFailed: row.rowsFailed,
      columnCount: row.columnCount,
      fileHash: row.fileHash,
      fileSize: row.fileSize,
      mimeType: row.mimeType,
      hasSource: withSource.has(row.id),
      errorCount: Array.isArray(row.errorDetails) ? row.errorDetails.length : 0,
      createdBy: row.createdBy,
      createdByName: row.createdByName,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
    })),
  });
}
