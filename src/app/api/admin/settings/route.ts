import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs, settings } from "@/db/schema";
import { getSettings, logAudit } from "@/lib/auth";
import { capDiffs, diffFieldNames, diffFlat } from "@/lib/audit";
import { authorize } from "@/lib/guard";

export const dynamic = "force-dynamic";

export async function GET() {
  const gate = await authorize("settings.view", "View registry settings");
  if (!gate.ok) return gate.response;
  const current = await getSettings();
  const audit = gate.permissions.includes("audit.view")
    ? await db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(25)
    : [];
  return Response.json({ ok: true, settings: current, audit });
}

export async function PATCH(request: Request) {
  const gate = await authorize("settings.update", "Update registry settings");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const current = await getSettings();

  const orgName = typeof body.orgName === "string" && body.orgName.trim() ? body.orgName.trim().slice(0, 120) : current.orgName;
  const shortName = typeof body.shortName === "string" && body.shortName.trim() ? body.shortName.trim().slice(0, 60) : current.shortName;
  const tagline = typeof body.tagline === "string" ? body.tagline.slice(0, 160) : current.tagline;
  const supportEmail = typeof body.supportEmail === "string" ? body.supportEmail.slice(0, 160) : current.supportEmail;
  const logoUrl = typeof body.logoUrl === "string" && body.logoUrl.startsWith("/") ? body.logoUrl.slice(0, 300) : current.logoUrl;
  const primaryColor = typeof body.primaryColor === "string" && /^#[0-9a-fA-F]{6}$/.test(body.primaryColor) ? body.primaryColor : current.primaryColor;
  const requireVerification = typeof body.requireVerification === "boolean" ? body.requireVerification : current.requireVerification;
  const autoBackup = typeof body.autoBackup === "boolean" ? body.autoBackup : current.autoBackup;
  const feedbackEmail = typeof body.feedbackEmail === "string" ? body.feedbackEmail.trim().slice(0, 160) : current.feedbackEmail;
  const feedbackWhatsapp = typeof body.feedbackWhatsapp === "string" ? body.feedbackWhatsapp.trim().slice(0, 32) : current.feedbackWhatsapp;
  const backupFrequency =
    typeof body.backupFrequency === "string" && ["hourly", "daily", "weekly"].includes(body.backupFrequency)
      ? body.backupFrequency
      : current.backupFrequency;
  const guestSearchFields = Array.isArray(body.guestSearchFields)
    ? (body.guestSearchFields as unknown[]).filter((key): key is string => typeof key === "string").slice(0, 6)
    : current.guestSearchFields;

  const next = {
    orgName,
    shortName,
    tagline,
    supportEmail,
    logoUrl,
    primaryColor,
    requireVerification,
    feedbackEmail,
    feedbackWhatsapp,
    autoBackup,
    backupFrequency,
    guestSearchFields,
  };
  const diffs = diffFlat(
    current as unknown as Record<string, unknown>,
    next as unknown as Record<string, unknown>,
    [
      "orgName",
      "shortName",
      "tagline",
      "supportEmail",
      "logoUrl",
      "primaryColor",
      "requireVerification",
      "feedbackEmail",
      "feedbackWhatsapp",
      "autoBackup",
      "backupFrequency",
      "guestSearchFields",
    ],
  );

  try {
    const updated = await db
      .update(settings)
      .set({ ...next, updatedAt: new Date() })
      .where(eq(settings.id, 1))
      .returning();

    await logAudit(admin, "Updated registry settings", orgName, {
      result: "success",
      resourceType: "settings",
      resourceId: "1",
      metadata: {
        changedFields: diffFieldNames(diffs),
        diffs: capDiffs(diffs),
      },
    });
    return Response.json({ ok: true, settings: updated[0] });
  } catch (error) {
    await logAudit(admin, "Update registry settings failed", (error as Error).message ?? "Unknown error", {
      result: "failed",
      resourceType: "settings",
      resourceId: "1",
    });
    return Response.json({ ok: false, error: "Unable to save settings" }, { status: 500 });
  }
}
