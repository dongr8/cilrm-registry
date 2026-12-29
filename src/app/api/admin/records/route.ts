import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { members } from "@/db/schema";
import { logAudit } from "@/lib/auth";
import { authorize, permissionDenied } from "@/lib/guard";
import { claimOperation, normalizeOpId, operationInProgressResponse } from "@/lib/idempotency";
import { buildSearchConditions, generateMemberId, sanitizeRecord, toMemberColumns } from "@/lib/members";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const gate = await authorize("records.view", "List member records");
  if (!gate.ok) return gate.response;

  const url = new URL(request.url);
  const q = url.searchParams.get("q") ?? "";
  const status = url.searchParams.get("status") ?? "";
  const category = url.searchParams.get("category") ?? "";
  const region = url.searchParams.get("region") ?? "";
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
  const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get("pageSize") ?? 25)));
  const sort = url.searchParams.get("sort") ?? "recent";

  const where = buildSearchConditions(q, { status, category, region });

  const [rows, totalRows, facets] = await Promise.all([
    db
      .select()
      .from(members)
      .where(where)
      .orderBy(sort === "name" ? members.name : sort === "memberId" ? members.memberId : desc(members.updatedAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ total: sql<number>`count(*)` }).from(members).where(where),
    db
      .select({ category: members.category, status: members.status, region: members.region })
      .from(members)
      .groupBy(members.category, members.status, members.region)
      .limit(5000),
  ]);

  const categories = [...new Set(facets.map((f) => f.category).filter(Boolean))].sort();
  const statuses = [...new Set(facets.map((f) => f.status).filter(Boolean))].sort();
  const regions = [...new Set(facets.map((f) => f.region).filter(Boolean))].sort();

  return Response.json({
    ok: true,
    records: rows,
    total: Number(totalRows[0]?.total ?? 0),
    page,
    pageSize,
    facets: { categories, statuses, regions },
  });
}

export async function POST(request: Request) {
  const gate = await authorize("records.create", "Create member record");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;

  const body = (await request.json().catch(() => ({}))) as {
    record?: Record<string, unknown>;
    opId?: string;
    clientRef?: string;
  };
  const opId = normalizeOpId(body.opId ?? body.clientRef ?? request.headers.get("Idempotency-Key"));
  const claim = await claimOperation(opId, admin.id, "record.create");
  if (claim.state === "done") {
    return Response.json({ ok: true, ...claim.result, replayed: true });
  }
  if (claim.state === "busy") return operationInProgressResponse();

  const record = sanitizeRecord(body.record);
  if (!record.name && !record.firstName && !record.thirdName && !record.memberId) {
    await claim.release();
    await logAudit(admin, "Create member record failed", "Missing name and registration number", {
      result: "failed",
      resourceType: "member",
      resourceId: record.memberId || null,
      metadata: { reason: "validation" },
    });
    return Response.json({ ok: false, error: "Provide at least a name or registration number", code: "VALIDATION" }, { status: 400 });
  }
  if (!record.memberId) record.memberId = generateMemberId(Math.floor(Math.random() * 99999));

  const duplicate = await db.select({ id: members.id }).from(members).where(eq(members.memberId, record.memberId)).limit(1);
  if (duplicate[0]) {
    await claim.release();
    await logAudit(admin, "Create member record failed", `${record.memberId} already exists`, {
      result: "failed",
      resourceType: "member",
      resourceId: record.memberId,
      metadata: { reason: "duplicate_member_id" },
    });
    return Response.json(
      { ok: false, error: `Member ID ${record.memberId} already exists`, conflict: true, code: "DUPLICATE_MEMBER_ID" },
      { status: 409 },
    );
  }

  try {
    const inserted = await db
      .insert(members)
      .values({ memberId: record.memberId, ...toMemberColumns(record) })
      .returning();
    const created = inserted[0];
    await logAudit(admin, "Created member record", record.memberId, {
      result: "success",
      resourceType: "member",
      resourceId: created.id,
      metadata: { memberId: created.memberId, name: created.fullName || created.name, importId: created.importId },
    });
    const result = { record: created, clientRef: opId ?? undefined };
    await claim.finish(result, created.id);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    await claim.release();
    const message = (error as Error).message ?? "Unable to create record";
    await logAudit(admin, "Create member record failed", `${record.memberId} · ${message}`, {
      result: "failed",
      resourceType: "member",
      resourceId: record.memberId,
      metadata: { reason: "server_error" },
    });
    if ((error as { code?: string }).code === "23505") {
      return Response.json(
        { ok: false, error: `Member ID ${record.memberId} already exists`, conflict: true, code: "DUPLICATE_MEMBER_ID" },
        { status: 409 },
      );
    }
    return Response.json({ ok: false, error: "Unable to create record" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const body = (await request.json().catch(() => ({}))) as { ids?: number[]; all?: boolean; opId?: string; clientRef?: string };

  if (body.all) {
    const gate = await authorize("records.clearAll", "Deactivate entire register");
    if (!gate.ok) return gate.response;
    const admin = gate.admin;
    if (gate.role !== "root") {
      return permissionDenied("records.clearAll", "Only the root admin can deactivate the entire register");
    }
    // Soft operation: every active record is marked Inactive instead of being erased.
    const deactivated = await db
      .update(members)
      .set({
        status: "Inactive",
        data: sql`${members.data} || '{"status":"Inactive"}'::jsonb`,
        version: sql`${members.version} + 1`,
        updatedAt: new Date(),
      })
      .where(sql`${members.status} <> 'Inactive'`)
      .returning({ id: members.id, memberId: members.memberId });
    await logAudit(admin, "Deactivated entire register", `${deactivated.length} record(s) marked Inactive`, {
      result: "success",
      resourceType: "register",
      resourceId: "all",
      metadata: { deactivated: deactivated.length },
    });
    return Response.json({ ok: true, cleared: true, deactivated: deactivated.length });
  }

  const gate = await authorize("records.deactivate", "Deactivate member records");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;

  const ids = (body.ids ?? []).map(Number).filter((id) => Number.isFinite(id));
  if (!ids.length) return Response.json({ ok: false, error: "No records selected", code: "VALIDATION" }, { status: 400 });

  const existing = await db
    .select({ id: members.id, memberId: members.memberId, status: members.status })
    .from(members)
    .where(inArray(members.id, ids));
  const toDeactivate = existing.filter((row) => row.status !== "Inactive").map((row) => row.id);

  let updated: { id: number; memberId: string; status: string }[] = [];
  if (toDeactivate.length) {
    updated = await db
      .update(members)
      .set({
        status: "Inactive",
        version: sql`${members.version} + 1`,
        updatedAt: new Date(),
        data: sql`${members.data} || '{"status":"Inactive"}'::jsonb`,
      })
      .where(and(inArray(members.id, toDeactivate)))
      .returning({ id: members.id, memberId: members.memberId, status: members.status });
  }
  await logAudit(admin, "Deactivated member records", `${updated.length} record(s) marked Inactive`, {
    result: "success",
    resourceType: "member",
    resourceId: updated.map((row) => row.memberId).slice(0, 20).join(", "),
    metadata: { ids: updated.map((row) => row.id), memberIds: updated.map((row) => row.memberId).slice(0, 50) },
  });
  return Response.json({ ok: true, deactivated: updated.length, records: updated });
}
