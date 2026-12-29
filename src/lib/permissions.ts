/**
 * Central role + permission matrix shared by the server (API guards, pages)
 * and the client (navigation, controls). Server routes always enforce these
 * permissions — hiding a button in the UI is never the security boundary.
 */

export const ROLES = ["root", "admin", "editor", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  root: "Root admin",
  admin: "Administrator",
  editor: "Editor",
  viewer: "Viewer (read-only)",
};

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  root: "Permanent owner. Full control including settings, backups, roles and the entire register.",
  admin: "Manages records, imports, backups, guest links and editor/viewer accounts.",
  editor: "Adds, edits and imports member records; cannot deactivate records or administer the registry.",
  viewer: "Read-only access to the register, exports and offline copy. Cannot change any data.",
};

export const PERMISSIONS = [
  "records.view",
  "records.create",
  "records.update",
  "records.deactivate",
  "records.clearAll",
  "records.changeMemberId",
  "records.import",
  "records.export",
  "imports.view",
  "imports.viewSource",
  "backups.view",
  "backups.download",
  "backups.create",
  "backups.restore",
  "backups.delete",
  "guestLinks.view",
  "guestLinks.manage",
  "admins.view",
  "admins.manage",
  "admins.grantRoot",
  "settings.view",
  "settings.update",
  "audit.view",
  "audit.export",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  root: PERMISSIONS,
  admin: [
    "records.view",
    "records.create",
    "records.update",
    "records.deactivate",
    "records.import",
    "records.export",
    "imports.view",
    "imports.viewSource",
    "backups.view",
    "backups.download",
    "backups.create",
    "guestLinks.view",
    "guestLinks.manage",
    "admins.view",
    "admins.manage",
    "settings.view",
    "audit.view",
    "audit.export",
  ],
  editor: [
    "records.view",
    "records.create",
    "records.update",
    "records.import",
    "records.export",
    "imports.view",
    "imports.viewSource",
    "backups.view",
    "backups.download",
    "settings.view",
  ],
  viewer: ["records.view", "records.export", "settings.view"],
};

/** Unknown/legacy role values fall back to the least-privileged role. */
export function normalizeRole(role: string | null | undefined): Role {
  const value = (role ?? "").trim().toLowerCase();
  if (value === "root" || value === "admin" || value === "editor" || value === "viewer") return value;
  return "viewer";
}

export function permissionsForRole(role: string | null | undefined): Permission[] {
  return [...ROLE_PERMISSIONS[normalizeRole(role)]];
}

export function roleHasPermission(role: string | null | undefined, permission: Permission): boolean {
  return ROLE_PERMISSIONS[normalizeRole(role)].includes(permission);
}

export function roleLabel(role: string | null | undefined): string {
  return ROLE_LABELS[normalizeRole(role)];
}

/** Roles an actor is allowed to assign to an account. */
export function assignableRoles(actorRole: string | null | undefined): Role[] {
  const actor = normalizeRole(actorRole);
  if (actor === "root") return ["admin", "editor", "viewer", "root"];
  if (actor === "admin") return ["editor", "viewer"];
  return [];
}

/** Whether an actor may administer (edit/suspend/remove) a target account. */
export function canManageRole(actorRole: string | null | undefined, targetRole: string | null | undefined): boolean {
  const actor = normalizeRole(actorRole);
  const target = normalizeRole(targetRole);
  if (actor === "root") return true;
  if (actor === "admin") return target === "editor" || target === "viewer";
  return false;
}
