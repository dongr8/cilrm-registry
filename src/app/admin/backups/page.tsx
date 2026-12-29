import type { Metadata } from "next";
import { redirect } from "next/navigation";
import BackupsClient from "./BackupsClient";
import { getSessionAdmin } from "@/lib/auth";
import { normalizeRole, permissionsForRole, roleHasPermission } from "@/lib/permissions";
import PermissionNotice from "../PermissionNotice";

export const metadata: Metadata = { title: "Vault & backups" };
export const dynamic = "force-dynamic";

export default async function BackupsPage() {
  const admin = await getSessionAdmin();
  if (!admin) redirect("/login");
  const role = normalizeRole(admin.role);
  if (!roleHasPermission(role, "backups.view")) {
    return <PermissionNotice title="Vault access required" detail="Your role does not include permission to view the backup vault." />;
  }
  return <BackupsClient permissions={permissionsForRole(role)} />;
}
