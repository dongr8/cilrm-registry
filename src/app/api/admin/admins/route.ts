import { and, desc, eq, gt } from "drizzle-orm";
import { db } from "@/db";
import { adminSessions, admins } from "@/db/schema";
import { ONLINE_WINDOW_SECONDS, hashPassword, logAudit } from "@/lib/auth";
import { authorize, permissionDenied } from "@/lib/guard";
import { assignableRoles, normalizeRole, roleHasPermission, roleLabel } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export async function GET() {
  const gate = await authorize("admins.view", "List administrator accounts");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;
  const cutoff = new Date(Date.now() - ONLINE_WINDOW_SECONDS * 1000);
  const rows = await db.select().from(admins).orderBy(desc(admins.createdAt));
  const liveSessions = await db
    .select({ adminId: adminSessions.adminId })
    .from(adminSessions)
    .where(and(gt(adminSessions.lastSeenAt, cutoff), gt(adminSessions.expiresAt, new Date())));
  const online = new Set(liveSessions.map((row) => row.adminId));
  return Response.json({
    ok: true,
    onlineWindowSeconds: ONLINE_WINDOW_SECONDS,
    admins: rows.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      position: row.position,
      role: row.role,
      status: row.status,
      lastLoginAt: row.lastLoginAt,
      lastSeenAt: row.lastSeenAt,
      createdAt: row.createdAt,
      online: online.has(row.id),
      isSelf: row.id === admin.id,
    })),
  });
}

export async function POST(request: Request) {
  const gate = await authorize("admins.manage", "Create administrator account");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;

  const body = (await request.json().catch(() => ({}))) as {
    name?: string;
    email?: string;
    phone?: string;
    position?: string;
    password?: string;
    role?: string;
  };
  const name = (body.name ?? "").trim();
  const email = (body.email ?? "").trim().toLowerCase();
  const password = (body.password ?? "").trim();
  const requestedRole = normalizeRole(body.role ?? "admin");

  if (requestedRole === "root" && !roleHasPermission(admin.role, "admins.grantRoot")) {
    await logAudit(admin, "Permission denied", "Create root administrator · requires admins.grantRoot", {
      result: "denied",
      resourceType: "permission",
      resourceId: "admins.grantRoot",
    });
    return permissionDenied("admins.grantRoot", "Only the root admin can grant root access.");
  }
  if (!assignableRoles(admin.role).includes(requestedRole)) {
    await logAudit(admin, "Permission denied", `Assign role ${requestedRole} · not allowed for ${roleLabel(admin.role)}`, {
      result: "denied",
      resourceType: "admin",
      resourceId: email || null,
    });
    return permissionDenied("admins.manage", `Your role cannot assign the ${roleLabel(requestedRole)} role.`);
  }

  if (name.length < 2) return Response.json({ ok: false, error: "Enter the admin's full name" }, { status: 400 });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return Response.json({ ok: false, error: "Enter a valid personal email (Gmail, Yahoo, Outlook…)" }, { status: 400 });
  }
  if (password.length < 8) return Response.json({ ok: false, error: "Password must be at least 8 characters" }, { status: 400 });
  const phone = (body.phone ?? "").trim();
  const position = (body.position ?? "").trim();
  if (phone.replace(/\D/g, "").length < 7) return Response.json({ ok: false, error: "Enter a valid phone number" }, { status: 400 });
  if (position.length < 2) return Response.json({ ok: false, error: "Enter the position / title" }, { status: 400 });

  const clash = await db.select({ id: admins.id }).from(admins).where(eq(admins.email, email)).limit(1);
  if (clash[0]) return Response.json({ ok: false, error: "An account with that email already exists" }, { status: 409 });

  try {
    const inserted = await db
      .insert(admins)
      .values({ name, email, phone, position, passwordHash: hashPassword(password), role: requestedRole, status: "active", createdBy: admin.id })
      .returning();
    const created = inserted[0];
    await logAudit(admin, "Registered administrator", `${name} (${email}) · ${position} · ${roleLabel(requestedRole)}`, {
      result: "success",
      resourceType: "admin",
      resourceId: created.id,
      metadata: { email, role: requestedRole, name, position },
    });
    return Response.json({
      ok: true,
      admin: { id: created.id, name: created.name, email: created.email, phone: created.phone, position: created.position, role: created.role, status: created.status },
    });
  } catch (error) {
    const message = (error as Error).message ?? "Unable to create administrator";
    await logAudit(admin, "Create administrator failed", `${email} · ${message}`, {
      result: "failed",
      resourceType: "admin",
      resourceId: email,
    });
    if ((error as { code?: string }).code === "23505") {
      return Response.json({ ok: false, error: "An account with that email already exists" }, { status: 409 });
    }
    return Response.json({ ok: false, error: "Unable to create administrator" }, { status: 500 });
  }
}
