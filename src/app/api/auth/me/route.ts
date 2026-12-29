import { getSessionAdmin, rootExists } from "@/lib/auth";
import { permissionsForRole, roleLabel } from "@/lib/permissions";

export const dynamic = "force-dynamic";

export async function GET() {
  const admin = await getSessionAdmin();
  return Response.json({
    ok: true,
    admin,
    permissions: admin ? permissionsForRole(admin.role) : [],
    roleLabel: admin ? roleLabel(admin.role) : "",
    setupComplete: await rootExists(),
  });
}
