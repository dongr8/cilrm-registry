import { eq } from "drizzle-orm";
import { db } from "@/db";
import { backups } from "@/db/schema";
import { getSettings, logAudit } from "@/lib/auth";
import { backupStats, createBackup, restoreBackup } from "@/lib/backups";
import { authorize } from "@/lib/guard";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  const gate = await authorize("backups.view", "View backup vault");
  if (!gate.ok) return gate.response;
  const [stats, current] = await Promise.all([backupStats(), getSettings()]);
  return Response.json({
    ok: true,
    ...stats,
    engine: {
      autoBackup: current.autoBackup,
      backupFrequency: current.backupFrequency,
      lastAutoBackupAt: current.lastAutoBackupAt,
      storage: "Encrypted vault (PostgreSQL snapshots) + offline mirror",
    },
  });
}

export async function POST(request: Request) {
  const gate = await authorize("backups.create", "Create backup snapshot");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;
  const body = (await request.json().catch(() => ({}))) as { action?: string; id?: number; label?: string };

  if (body.action === "restore") {
    if (!gate.permissions.includes("backups.restore")) {
      await logAudit(admin, "Permission denied", "Restore snapshot · requires backups.restore", {
        result: "denied",
        resourceType: "backup",
        resourceId: body.id ?? null,
      });
      return Response.json({ ok: false, error: "Only the root admin can restore a snapshot", code: "FORBIDDEN" }, { status: 403 });
    }
    if (!body.id) return Response.json({ ok: false, error: "Snapshot id is required" }, { status: 400 });
    try {
      const result = await restoreBackup(Number(body.id), { adminId: admin.id, adminName: admin.name });
      await logAudit(
        admin,
        "Restored register from snapshot",
        `${result.label} · ${result.restored} rows restored (${result.previousCount} replaced) · safety copy #${result.preRestoreBackupId}`,
        {
          result: "success",
          resourceType: "backup",
          resourceId: body.id,
          metadata: {
            snapshotId: Number(body.id),
            restored: result.restored,
            previousCount: result.previousCount,
            preRestoreBackupId: result.preRestoreBackupId,
          },
        },
      );
      return Response.json({ ok: true, ...result });
    } catch (error) {
      const message = (error as Error).message ?? "Restore failed";
      await logAudit(admin, "Restore snapshot failed", `${message}`, {
        result: "failed",
        resourceType: "backup",
        resourceId: body.id,
      });
      return Response.json({ ok: false, error: message }, { status: 400 });
    }
  }

  if (body.action === "delete") {
    if (!gate.permissions.includes("backups.delete")) {
      await logAudit(admin, "Permission denied", "Delete snapshot · requires backups.delete", {
        result: "denied",
        resourceType: "backup",
        resourceId: body.id ?? null,
      });
      return Response.json({ ok: false, error: "Only the root admin can delete snapshots", code: "FORBIDDEN" }, { status: 403 });
    }
    if (!body.id) return Response.json({ ok: false, error: "Snapshot id is required" }, { status: 400 });
    const existing = (await db.select().from(backups).where(eq(backups.id, Number(body.id))).limit(1))[0];
    if (!existing) return Response.json({ ok: false, error: "Snapshot not found" }, { status: 404 });
    await db.delete(backups).where(eq(backups.id, Number(body.id)));
    await logAudit(admin, "Deleted snapshot", `#${existing.id} · ${existing.label}`, {
      result: "success",
      resourceType: "backup",
      resourceId: existing.id,
      metadata: { label: existing.label, rowCount: existing.rowCount, checksum: existing.checksum },
    });
    return Response.json({ ok: true });
  }

  try {
    const snapshot = await createBackup({
      kind: "manual",
      label: body.label,
      adminId: admin.id,
      adminName: admin.name,
    });
    await logAudit(admin, "Created manual snapshot", `${snapshot.rowCount} rows · ${(snapshot.sizeBytes / 1024).toFixed(1)} KB`, {
      result: "success",
      resourceType: "backup",
      resourceId: snapshot.id,
      metadata: { rowCount: snapshot.rowCount, sizeBytes: snapshot.sizeBytes, checksum: snapshot.checksum },
    });
    return Response.json({
      ok: true,
      backup: {
        id: snapshot.id,
        label: snapshot.label,
        rowCount: snapshot.rowCount,
        sizeBytes: snapshot.sizeBytes,
        checksum: snapshot.checksum,
        createdAt: snapshot.createdAt,
      },
    });
  } catch (error) {
    const message = (error as Error).message ?? "Snapshot failed";
    await logAudit(admin, "Create snapshot failed", message, {
      result: "failed",
      resourceType: "backup",
    });
    return Response.json({ ok: false, error: "Unable to create snapshot" }, { status: 500 });
  }
}
