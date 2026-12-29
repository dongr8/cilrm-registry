import type { Metadata } from "next";
import { redirect } from "next/navigation";
import ImportClient from "./ImportClient";
import { getSessionAdmin } from "@/lib/auth";
import { normalizeRole, permissionsForRole } from "@/lib/permissions";
import PermissionNotice from "../PermissionNotice";

export const metadata: Metadata = { title: "Import data" };
export const dynamic = "force-dynamic";

export default async function ImportPage() {
  const admin = await getSessionAdmin();
  if (!admin) redirect("/login");
  const role = normalizeRole(admin.role);
  const permissions = permissionsForRole(role);
  if (!permissions.includes("records.import") && !permissions.includes("imports.view")) {
    return <PermissionNotice title="Import access required" detail="Your role cannot import records or view import history." />;
  }
  return <ImportClient adminName={admin.name} permissions={permissions} />;
}
