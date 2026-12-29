import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { members } from "@/db/schema";
import { logAudit } from "@/lib/auth";
import { capDiffs, diffFieldNames, diffMemberRecord, summarizeMemberDiff } from "@/lib/audit";
import { authorize, denyWithAudit } from "@/lib/guard";
import { claimOperation, normalizeOpId, operationInProgressResponse } from "@/lib/idempotency";
import { sanitizeRecord, toMemberColumns } from "@/lib/members";
import { roleHasPermission } from "@/lib/permissions";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  const gate = await authorize("records.view", "View member record");
  if (!gate.ok) return gate.response;
  const { id } = await params;
  const rows = await db.select().from(members).where(eq(members.id, Number(id))).limit(1);
  if (!rows[0]) return Response.json({ ok: false, error: "Record not found" }, { status: 404 });
  return Response.json({ ok: true, record: rows[0] });
}

export async function PATCH(request: Request, { params }: Params) {
  const gate = await authorize("records.update", "Update member record");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;
  const { id } = await params;
  const recordId = Number(id);
  const body = (await request.json().catch(() => ({}))) as {
    record?: Record<string, unknown>;
    opId?: string;
    clientRef?: string;
    version?: number | string | null;
  };
  const opId = normalizeOpId(body.opId ?? body.clientRef ?? request.headers.get("Idempotency-Key"));
  const claim = await claimOperation(opId, admin.id, `record.update:${recordId}`);
  if (claim.state === "done") {
    return Response.json({ ok: true, ...claim.result, replayed: true });
  }
  if (claim.state === "busy") return operationInProgressResponse();

  const record = sanitizeRecord(body.record);
  if (!record.memberId) {
    await claim.release();
    return Response.json({ ok: false, error: "Membership number is required", code: "VALIDATION" }, { status: 400 });
  }

  const existing = (await db.select().from(members).where(eq(members.id, recordId)).limit(1))[0];
  if (!existing) {
    await claim.release();
    return Response.json({ ok: false, error: "Record not found", code: "NOT_FOUND" }, { status: 404 });
  }

  if (existing.memberId !== record.memberId) {
    if (!roleHasPermission(gate.role, "records.changeMemberId")) {
      await claim.release();
      return denyWithAudit(
        admin,
        "records.changeMemberId",
        `Change membership number for record #${recordId}`,
        "Only the root admin can change a membership/registration number.",
        { type: "member", id: existing.memberId },
      );
    }
    const clash = await db.select({ id: members.id }).from(members).where(eq(members.memberId, record.memberId)).limit(1);
    if (clash[0] && clash[0].id !== recordId) {
      await claim.release();
      await logAudit(admin, "Update member record failed", `${record.memberId} already exists`, {
        result: "failed",
        resourceType: "member",
        resourceId: recordId,
        metadata: { reason: "duplicate_member_id" },
      });
      return Response.json({ ok: false, error: "Another member already uses that ID", conflict: true, code: "DUPLICATE_MEMBER_ID" }, { status: 409 });
    }
  }

  const versionProvided = body.version !== undefined && body.version !== null && body.version !== "";
  const expectedVersion = versionProvided ? Number(body.version) : existing.version;
  if (versionProvided && Number.isFinite(expectedVersion) && expectedVersion !== existing.version) {
    await claim.release();
    await logAudit(admin, "Update member record conflict", `${existing.memberId} · expected v${expectedVersion}, server v${existing.version}`, {
      result: "failed",
      resourceType: "member",
      resourceId: existing.id,
      metadata: { reason: "version_conflict", expectedVersion, serverVersion: existing.version },
    });
    return Response.json(
      {
        ok: false,
        error: "This record was changed on another device. Reload the latest version before saving again.",
        conflict: true,
        code: "VERSION_CONFLICT",
        record: existing,
      },
      { status: 409 },
    );
  }

  const diffs = diffMemberRecord(existing.data, record);
  try {
    const updated = await db
      .update(members)
      .set({
        memberId: record.memberId,
        ...toMemberColumns(record),
        version: sql`${members.version} + 1`,
        updatedAt: new Date(),
      })
      .where(sql`${members.id} = ${recordId} AND ${members.version} = ${existing.version}`)
      .returning();

    if (!updated[0]) {
      const latest = (await db.select().from(members).where(eq(members.id, recordId)).limit(1))[0] ?? null;
      await claim.release();
      await logAudit(admin, "Update member record conflict", `${existing.memberId} · concurrent change`, {
        result: "failed",
        resourceType: "member",
        resourceId: recordId,
        metadata: { reason: "version_conflict", expectedVersion: existing.version },
      });
      return Response.json(
        {
          ok: false,
          error: "This record was changed on another device. Reload the latest version before saving again.",
          conflict: true,
          code: "VERSION_CONFLICT",
          record: latest,
        },
        { status: 409 },
      );
    }

    const saved = updated[0];
    await logAudit(admin, "Updated member record", `${saved.memberId} · ${summarizeMemberDiff(diffs)}`, {
      result: "success",
      resourceType: "member",
      resourceId: saved.id,
      metadata: {
        changedFields: diffFieldNames(diffs),
        diffs: capDiffs(diffs),
        versionFrom: existing.version,
        versionTo: saved.version,
        offline: !versionProvided,
      },
    });
    const result = { record: saved };
    await claim.finish(result, saved.id);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    await claim.release();
    const message = (error as Error).message ?? "Unable to update record";
    await logAudit(admin, "Update member record failed", `${existing.memberId} · ${message}`, {
      result: "failed",
      resourceType: "member",
      resourceId: recordId,
      metadata: { reason: "server_error" },
    });
    if ((error as { code?: string }).code === "23505") {
      return Response.json({ ok: false, error: "Another member already uses that ID", conflict: true, code: "DUPLICATE_MEMBER_ID" }, { status: 409 });
    }
    return Response.json({ ok: false, error: "Unable to update record" }, { status: 500 });
  }
}

/** Deactivate (soft delete) a member — records are marked Inactive, never erased by routine use. */
export async function DELETE(request: Request, { params }: Params) {
  const gate = await authorize("records.deactivate", "Deactivate member record");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;
  const { id } = await params;
  const recordId = Number(id);
  const url = new URL(request.url);
  const opId = normalizeOpId(url.searchParams.get("opId") ?? request.headers.get("Idempotency-Key"));
  const claim = await claimOperation(opId, admin.id, `record.deactivate:${recordId}`);
  if (claim.state === "done") {
    return Response.json({ ok: true, ...claim.result, replayed: true });
  }
  if (claim.state === "busy") return operationInProgressResponse();

  const existing = (await db.select().from(members).where(eq(members.id, recordId)).limit(1))[0];
  if (!existing) {
    await claim.release();
    return Response.json({ ok: false, error: "Record not found", code: "NOT_FOUND" }, { status: 404 });
  }
  if (existing.status === "Inactive") {
    const result = { record: existing, deactivated: true, alreadyInactive: true };
    await claim.finish(result, existing.id);
    return Response.json({ ok: true, ...result });
  }

  try {
    const updated = await db
      .update(members)
      .set({
        status: "Inactive",
        data: sql`${existing.data} || '{"status":"Inactive"}'::jsonb`,
        version: sql`${members.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(members.id, recordId))
      .returning();
    const saved = updated[0];
    await logAudit(admin, "Deactivated member record", `${saved.memberId} · marked Inactive`, {
      result: "success",
      resourceType: "member",
      resourceId: saved.id,
      metadata: { memberId: saved.memberId, previousStatus: existing.status, versionTo: saved.version },
    });
    const result = { record: saved, deactivated: true };
    await claim.finish(result, saved.id);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    await claim.release();
    const message = (error as Error).message ?? "Unable to deactivate record";
    await logAudit(admin, "Deactivate member record failed", `${existing.memberId} · ${message}`, {
      result: "failed",
      resourceType: "member",
      resourceId: recordId,
      metadata: { reason: "server_error" },
    });
    return Response.json({ ok: false, error: "Unable to deactivate record" }, { status: 500 });
  }
}
