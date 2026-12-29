import { and, desc, eq, gte, ilike, lte, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs } from "@/db/schema";
import { logAudit } from "@/lib/auth";
import { authorize } from "@/lib/guard";

export const dynamic = "force-dynamic";

const RESULTS = new Set(["success", "denied", "failed"]);
const MAX_EXPORT_ROWS = 20000;

const escapeCsv = (value: unknown) => {
  const text = value == null ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

function buildFilters(url: URL): SQL | undefined {
  const conditions: SQL[] = [];
  const q = (url.searchParams.get("q") ?? "").trim();
  const result = (url.searchParams.get("result") ?? "").trim();
  const resourceType = (url.searchParams.get("resourceType") ?? "").trim();
  const actor = (url.searchParams.get("actor") ?? "").trim();
  const action = (url.searchParams.get("action") ?? "").trim();
  const from = (url.searchParams.get("from") ?? "").trim();
  const to = (url.searchParams.get("to") ?? "").trim();

  if (q) {
    const pattern = `%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`;
    conditions.push(
      or(
        ilike(auditLogs.action, pattern),
        ilike(auditLogs.detail, pattern),
        ilike(auditLogs.actorName, pattern),
        ilike(auditLogs.actorEmail, pattern),
        ilike(auditLogs.resourceId, pattern),
      ) as SQL,
    );
  }
  if (result && RESULTS.has(result)) conditions.push(eq(auditLogs.result, result));
  if (resourceType) conditions.push(eq(auditLogs.resourceType, resourceType));
  if (action) conditions.push(ilike(auditLogs.action, `%${action.replace(/[%_]/g, (m) => `\\${m}`)}%`));
  if (actor) {
    const pattern = `%${actor.replace(/[%_]/g, (m) => `\\${m}`)}%`;
    conditions.push(or(ilike(auditLogs.actorName, pattern), ilike(auditLogs.actorEmail, pattern)) as SQL);
  }
  const fromDate = from ? new Date(from) : null;
  if (fromDate && !Number.isNaN(fromDate.getTime())) conditions.push(gte(auditLogs.createdAt, fromDate));
  const toDate = to ? new Date(to) : null;
  if (toDate && !Number.isNaN(toDate.getTime())) conditions.push(lte(auditLogs.createdAt, toDate));
  return conditions.length ? and(...conditions) : undefined;
}

export async function GET(request: Request) {
  const gate = await authorize("audit.view", "View audit log");
  if (!gate.ok) return gate.response;

  const url = new URL(request.url);
  const format = (url.searchParams.get("format") ?? "").toLowerCase();
  const where = buildFilters(url);

  if (format === "csv" || format === "json") {
    if (!gate.permissions.includes("audit.export")) {
      await logAudit(gate.admin, "Permission denied", `Export audit log (${format}) · requires audit.export`, {
        result: "denied",
        resourceType: "permission",
        resourceId: "audit.export",
      });
      return Response.json({ ok: false, error: "You do not have permission to export the audit log.", code: "FORBIDDEN" }, { status: 403 });
    }
    const rows = await db.select().from(auditLogs).where(where).orderBy(desc(auditLogs.createdAt)).limit(MAX_EXPORT_ROWS);
    const stamp = new Date().toISOString().slice(0, 10);
    await logAudit(gate.admin, "Exported audit log", `${rows.length} entries as ${format.toUpperCase()}`, {
      result: "success",
      resourceType: "audit_log",
      resourceId: "export",
      metadata: { format, rows: rows.length, filters: url.search.slice(0, 400) },
    });
    if (format === "json") {
      return new Response(
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            exportedBy: { name: gate.admin.name, email: gate.admin.email, role: gate.role },
            count: rows.length,
            logs: rows,
          },
          null,
          2,
        ),
        {
          headers: {
            "Content-Type": "application/json",
            "Content-Disposition": `attachment; filename="audit-log-${stamp}.json"`,
            "Cache-Control": "no-store",
          },
        },
      );
    }
    const header = [
      "id",
      "created_at",
      "actor_name",
      "actor_email",
      "actor_role",
      "action",
      "detail",
      "result",
      "resource_type",
      "resource_id",
      "metadata",
    ];
    const lines = [header.join(",")];
    for (const row of rows) {
      lines.push(
        [
          row.id,
          row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
          row.actorName,
          row.actorEmail,
          row.actorRole,
          row.action,
          row.detail,
          row.result,
          row.resourceType,
          row.resourceId,
          row.metadata ? JSON.stringify(row.metadata) : "",
        ]
          .map(escapeCsv)
          .join(","),
      );
    }
    return new Response(lines.join("\r\n"), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="audit-log-${stamp}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
  const pageSize = Math.min(200, Math.max(10, Number(url.searchParams.get("pageSize") ?? 50)));
  const [rows, totals] = await Promise.all([
    db
      .select()
      .from(auditLogs)
      .where(where)
      .orderBy(desc(auditLogs.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ total: sql<number>`count(*)` }).from(auditLogs).where(where),
  ]);
  const resourceTypes = await db
    .selectDistinct({ resourceType: auditLogs.resourceType })
    .from(auditLogs)
    .limit(100);

  return Response.json({
    ok: true,
    logs: rows,
    total: Number(totals[0]?.total ?? 0),
    page,
    pageSize,
    resourceTypes: resourceTypes.map((row) => row.resourceType).filter(Boolean).sort(),
    canExport: gate.permissions.includes("audit.export"),
  });
}
