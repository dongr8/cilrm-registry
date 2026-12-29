import type { Metadata } from "next";
import { redirect } from "next/navigation";
import AuditClient from "./AuditClient";
import { getSessionAdmin } from "@/lib/auth";
import { normalizeRole, permissionsForRole, roleHasPermission } from "@/lib/permissions";
import PermissionNotice from "../PermissionNotice";

export const metadata: Metadata = { title: "Audit log" };
export const dynamic = "force-dynamic";

export default async function AuditPage() {
  const admin = await getSessionAdmin();
  if (!admin) redirect("/login");
  const role = normalizeRole(admin.role);
  if (!roleHasPermission(role, "audit.view")) {
    return <PermissionNotice title="Audit log access required" detail="Only administrators with audit permission can review the activity trail." />;
  }
  const permissions = permissionsForRole(role);
  return <AuditClient canExport={permissions.includes("audit.export")} />;
}
