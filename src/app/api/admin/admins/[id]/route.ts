import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { adminSessions, admins } from "@/db/schema";
import { hashPassword, logAudit } from "@/lib/auth";
import { authorize, denyWithAudit } from "@/lib/guard";
import { assignableRoles, canManageRole, normalizeRole, roleHasPermission, roleLabel } from "@/lib/permissions";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function serializeAdmin(admin: typeof admins.$inferSelect) {
  return {
    id: admin.id,
    name: admin.name,
    email: admin.email,
    role: admin.role,
    status: admin.status,
    lastLoginAt: admin.lastLoginAt,
    lastSeenAt: admin.lastSeenAt,
    createdAt: admin.createdAt,
  };
}

/**
 * Role rules enforced server-side:
 * - Managing any account requires `admins.manage`.
 * - Root can manage everyone; admins can manage editors/viewers only.
 * - The root account is permanent: it cannot be suspended, demoted or removed.
 * - Granting root requires `admins.grantRoot` (root only).
 */
export async function PATCH(request: Request, { params }: Params) {
  const gate = await authorize("admins.manage", "Update administrator account");
  if (!gate.ok) return gate.response;
  const actor = gate.admin;

  const { id } = await params;
  const targetId = Number(id);
  if (!Number.isFinite(targetId)) return Response.json({ ok: false, error: "Invalid administrator id" }, { status: 400 });
  const target = (await db.select().from(admins).where(eq(admins.id, targetId)).limit(1))[0];
  if (!target) return Response.json({ ok: false, error: "Admin not found" }, { status: 404 });

  const body = (await request.json().catch(() => ({}))) as {
    action?:
      | "suspend"
      | "activate"
      | "reset-password"
      | "make-root"
      | "make-admin"
      | "set-role"
      | "rename"
      | "change-email";
    role?: string;
    password?: string;
    name?: string;
    email?: string;
  };
  const action = body.action;

  if (!canManageRole(actor.role, target.role)) {
    return denyWithAudit(
      actor,
      "admins.manage",
      `${action ?? "update"} administrator ${target.email}`,
      "Your role cannot manage this administrator account.",
      { type: "admin", id: targetId },
    );
  }

  // The root account is protected from every other administrator.
  if (target.role === "root" && actor.role !== "root") {
    return denyWithAudit(
      actor,
      "admins.manage",
      `Manage root administrator ${target.email}`,
      "The root admin cannot be modified by other administrators.",
      { type: "admin", id: targetId },
    );
  }
  // Root can never be suspended or demoted, not even by itself.
  if (target.role === "root" && (action === "suspend" || action === "make-admin" || action === "set-role")) {
    if (action === "set-role" && normalizeRole(body.role) === "root") {
      // no-op role refresh on root is harmless; fall through below
    } else {
      return Response.json({ ok: false, error: "The root admin cannot be suspended or demoted." }, { status: 400 });
    }
  }

  let auditAction = "";
  let auditDetail = target.email;
  let metadata: Record<string, unknown> = { targetEmail: target.email, targetRole: target.role };

  switch (action) {
    case "suspend":
      await db.update(admins).set({ status: "suspended" }).where(eq(admins.id, targetId));
      await db.delete(adminSessions).where(eq(adminSessions.adminId, targetId));
      auditAction = "Suspended administrator";
      metadata = { ...metadata, statusFrom: target.status, statusTo: "suspended" };
      break;
    case "activate":
      await db.update(admins).set({ status: "active" }).where(eq(admins.id, targetId));
      auditAction = "Activated administrator";
      metadata = { ...metadata, statusFrom: target.status, statusTo: "active" };
      break;
    case "make-root":
    case "make-admin":
    case "set-role": {
      const nextRole = action === "make-root" ? "root" : action === "make-admin" ? "admin" : normalizeRole(body.role);
      if (nextRole === "root" && !roleHasPermission(actor.role, "admins.grantRoot")) {
        return denyWithAudit(
          actor,
          "admins.grantRoot",
          `Grant root access to ${target.email}`,
          "Only the root admin can grant root access.",
          { type: "admin", id: targetId },
        );
      }
      if (!assignableRoles(actor.role).includes(nextRole)) {
        await logAudit(actor, "Permission denied", `Assign role ${nextRole} to ${target.email}`, {
          result: "denied",
          resourceType: "admin",
          resourceId: targetId,
          metadata: { targetRole: target.role, nextRole },
        });
        return Response.json(
          { ok: false, error: `Your role cannot assign the ${roleLabel(nextRole)} role.`, code: "FORBIDDEN" },
          { status: 403 },
        );
      }
      if (nextRole === target.role) {
        return Response.json({ ok: true, admin: serializeAdmin(target), unchanged: true });
      }
      await db.update(admins).set({ role: nextRole }).where(eq(admins.id, targetId));
      auditAction = nextRole === "root" ? "Granted root access" : "Changed administrator role";
      auditDetail = `${target.email} · ${roleLabel(target.role)} → ${roleLabel(nextRole)}`;
      metadata = { ...metadata, roleFrom: target.role, roleTo: nextRole };
      break;
    }
    case "reset-password": {
      if ((body.password ?? "").trim().length < 8) {
        return Response.json({ ok: false, error: "Password must be at least 8 characters" }, { status: 400 });
      }
      await db.update(admins).set({ passwordHash: hashPassword(body.password!.trim()) }).where(eq(admins.id, targetId));
      await db.delete(adminSessions).where(and(eq(adminSessions.adminId, targetId), ne(adminSessions.adminId, actor.id)));
      auditAction = "Reset administrator password";
      auditDetail = target.email;
      break;
    }
    case "change-email": {
      const email = (body.email ?? "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) {
        return Response.json({ ok: false, error: "Enter a valid email address (any provider)" }, { status: 400 });
      }
      const clash = await db.select({ id: admins.id }).from(admins).where(eq(admins.email, email)).limit(1);
      if (clash[0] && clash[0].id !== targetId) {
        return Response.json({ ok: false, error: "Another account already uses that email" }, { status: 409 });
      }
      await db.update(admins).set({ email }).where(eq(admins.id, targetId));
      auditAction = "Changed administrator email";
      auditDetail = `${target.email} → ${email}`;
      metadata = { ...metadata, emailFrom: target.email, emailTo: email };
      break;
    }
    case "rename": {
      const name = (body.name ?? "").trim();
      if (name.length < 2) return Response.json({ ok: false, error: "Enter a valid name" }, { status: 400 });
      await db.update(admins).set({ name }).where(eq(admins.id, targetId));
      auditAction = "Renamed administrator";
      auditDetail = `${target.name} → ${name}`;
      metadata = { ...metadata, nameFrom: target.name, nameTo: name };
      break;
    }
    default:
      return Response.json({ ok: false, error: "Unknown action" }, { status: 400 });
  }

  await logAudit(actor, auditAction, auditDetail, {
    result: "success",
    resourceType: "admin",
    resourceId: targetId,
    metadata,
  });

  const updated = (await db.select().from(admins).where(eq(admins.id, targetId)).limit(1))[0];
  return Response.json({ ok: true, admin: serializeAdmin(updated) });
}

export async function DELETE(_request: Request, { params }: Params) {
  const gate = await authorize("admins.manage", "Remove administrator account");
  if (!gate.ok) return gate.response;
  const actor = gate.admin;

  const { id } = await params;
  const targetId = Number(id);
  if (!Number.isFinite(targetId)) return Response.json({ ok: false, error: "Invalid administrator id" }, { status: 400 });
  const target = (await db.select().from(admins).where(eq(admins.id, targetId)).limit(1))[0];
  if (!target) return Response.json({ ok: false, error: "Admin not found" }, { status: 404 });

  // The root admin can never be removed — by anyone, including itself.
  if (target.role === "root") {
    return denyWithAudit(
      actor,
      "admins.manage",
      `Remove root administrator ${target.email}`,
      "The root admin is permanent and cannot be removed.",
      { type: "admin", id: targetId },
    );
  }
  if (!canManageRole(actor.role, target.role)) {
    return denyWithAudit(
      actor,
      "admins.manage",
      `Remove administrator ${target.email}`,
      "Your role cannot remove this administrator account.",
      { type: "admin", id: targetId },
    );
  }
  if (targetId === actor.id) {
    return Response.json({ ok: false, error: "You cannot remove your own account" }, { status: 400 });
  }

  const [{ total }] = await db.select({ total: sql<number>`count(*)` }).from(admins);
  if (Number(total) <= 1) {
    return Response.json({ ok: false, error: "At least one administrator must remain" }, { status: 400 });
  }

  await db.delete(admins).where(eq(admins.id, targetId));
  await logAudit(actor, "Removed administrator", `${target.name} · ${target.email} · ${roleLabel(target.role)}`, {
    result: "success",
    resourceType: "admin",
    resourceId: targetId,
    metadata: { email: target.email, role: target.role, name: target.name },
  });
  return Response.json({ ok: true });
}
