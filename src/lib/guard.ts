import { getSessionAdmin, logAudit, unauthorized, type SessionAdmin } from "@/lib/auth";
import {
  normalizeRole,
  permissionsForRole,
  roleHasPermission,
  type Permission,
  type Role,
} from "@/lib/permissions";

export type Gate =
  | { ok: true; admin: SessionAdmin; role: Role; permissions: Permission[] }
  | { ok: false; response: Response };

export function permissionDenied(permission: Permission, message = "You do not have permission to perform this action.") {
  return Response.json(
    { ok: false, error: message, code: "FORBIDDEN", permission },
    { status: 403 },
  );
}

/**
 * Server-side permission guard used by every admin API route.
 * Returns 401 when unauthenticated, logs + returns 403 when the role lacks the
 * permission. Callers must return `gate.response` when `gate.ok` is false.
 */
export async function authorize(permission: Permission, context?: string): Promise<Gate> {
  const admin = await getSessionAdmin();
  if (!admin) return { ok: false, response: unauthorized() };
  const role = normalizeRole(admin.role);
  if (!roleHasPermission(role, permission)) {
    await logAudit(admin, "Permission denied", `${context ?? permission} · requires ${permission}`, {
      result: "denied",
      resourceType: "permission",
      resourceId: permission,
    });
    return { ok: false, response: permissionDenied(permission) };
  }
  return { ok: true, admin, role, permissions: permissionsForRole(role) };
}

/** Log and return a 403 for finer-grained checks inside a route that has a broader permission. */
export async function denyWithAudit(
  admin: SessionAdmin,
  permission: Permission,
  context: string,
  message: string,
  resource?: { type?: string; id?: string | number },
): Promise<Response> {
  await logAudit(admin, "Permission denied", `${context} · requires ${permission}`, {
    result: "denied",
    resourceType: resource?.type ?? "permission",
    resourceId: resource?.id ?? permission,
  });
  return permissionDenied(permission, message);
}
