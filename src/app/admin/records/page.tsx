import type { Metadata } from "next";
import { redirect } from "next/navigation";
import RecordsClient from "./RecordsClient";
import { getSessionAdmin } from "@/lib/auth";
import { permissionsForRole, roleHasPermission, normalizeRole } from "@/lib/permissions";
import PermissionNotice from "../PermissionNotice";

export const metadata: Metadata = { title: "Records" };
export const dynamic = "force-dynamic";

export default async function RecordsPage() {
  const admin = await getSessionAdmin();
  if (!admin) redirect("/login");
  const role = normalizeRole(admin.role);
  if (!roleHasPermission(role, "records.view")) {
    return <PermissionNotice title="Records access required" detail="Your account does not include permission to view the membership register." />;
  }
  return <RecordsClient role={role} permissions={permissionsForRole(role)} adminName={admin.name} />;
}
