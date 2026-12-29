import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { admins, auditLogs, imports } from "@/db/schema";
import { getSettings, purgeOldAuditLogs } from "@/lib/auth";
import { backupStats, maybeAutoBackup } from "@/lib/backups";
import { authorize } from "@/lib/guard";
import { getRegisterStats } from "@/lib/members";

export const dynamic = "force-dynamic";

export async function GET() {
  const gate = await authorize("records.view", "View dashboard statistics");
  if (!gate.ok) return gate.response;
  void purgeOldAuditLogs();

  const canSeeAdmins = gate.permissions.includes("admins.view");
  const canSeeAudit = gate.permissions.includes("audit.view");
  const canSeeImports = gate.permissions.includes("imports.view");
  const canSeeVault = gate.permissions.includes("backups.view");

  const [stats, currentSettings, recentImports, audit, vault, teamRows] = await Promise.all([
    getRegisterStats(),
    getSettings(),
    canSeeImports ? db.select().from(imports).orderBy(desc(imports.createdAt)).limit(5) : Promise.resolve([]),
    canSeeAudit ? db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(8) : Promise.resolve([]),
    canSeeVault ? backupStats() : Promise.resolve({ count: 0, bytes: 0, latestAt: null, recent: [] }),
    canSeeAdmins
      ? db
          .select({
            total: sql<number>`count(*)`,
            active: sql<number>`count(*) filter (where ${admins.status} = 'active')`,
            root: sql<number>`count(*) filter (where ${admins.role} = 'root')`,
          })
          .from(admins)
      : Promise.resolve([{ total: 0, active: 0, root: 0 }]),
  ]);

  if (currentSettings.autoBackup && gate.permissions.includes("backups.create")) {
    try {
      await maybeAutoBackup();
    } catch {
      /* snapshot in progress or vault unavailable — dashboard still renders */
    }
  }

  return Response.json({
    ok: true,
    stats,
    team: {
      total: Number(teamRows[0]?.total ?? 0),
      active: Number(teamRows[0]?.active ?? 0),
      root: Number(teamRows[0]?.root ?? 0),
    },
    settings: {
      orgName: currentSettings.orgName,
      shortName: currentSettings.shortName,
      autoBackup: currentSettings.autoBackup,
      backupFrequency: currentSettings.backupFrequency,
      lastAutoBackupAt: currentSettings.lastAutoBackupAt,
    },
    imports: recentImports,
    audit,
    vault: { count: vault.count, bytes: vault.bytes, latestAt: vault.latestAt },
  });
}

export async function POST(request: Request) {
  const gate = await authorize("records.view", "Refresh dashboard statistics");
  if (!gate.ok) return gate.response;
  const body = (await request.json().catch(() => ({}))) as { action?: string };
  if (body.action === "refresh") {
    const [stats, vault] = await Promise.all([
      getRegisterStats(),
      gate.permissions.includes("backups.view")
        ? backupStats()
        : Promise.resolve({ count: 0, bytes: 0, latestAt: null, recent: [] }),
    ]);
    return Response.json({ ok: true, stats, vault: { count: vault.count, bytes: vault.bytes, latestAt: vault.latestAt } });
  }
  if (!gate.permissions.includes("imports.view")) {
    return Response.json({ ok: true, imports: 0 });
  }
  const [row] = await db.select({ total: sql<number>`count(*)` }).from(imports);
  return Response.json({ ok: true, imports: Number(row?.total ?? 0) });
}

export async function PUT() {
  const gate = await authorize("records.view", "Update own last-seen timestamp");
  if (!gate.ok) return gate.response;
  await db.update(admins).set({ lastSeenAt: new Date() }).where(eq(admins.id, gate.admin.id));
  return Response.json({ ok: true });
}
