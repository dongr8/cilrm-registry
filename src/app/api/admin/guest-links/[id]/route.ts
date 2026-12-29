import { eq } from "drizzle-orm";
import { db } from "@/db";
import { guestLinks } from "@/db/schema";
import { logAudit } from "@/lib/auth";
import { authorize } from "@/lib/guard";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function DELETE(_request: Request, { params }: Params) {
  const gate = await authorize("guestLinks.manage", "Revoke guest link");
  if (!gate.ok) return gate.response;
  const admin = gate.admin;
  const { id } = await params;
  const rows = await db.select().from(guestLinks).where(eq(guestLinks.id, Number(id))).limit(1);
  const link = rows[0];
  if (!link) return Response.json({ ok: false, error: "Link not found" }, { status: 404 });
  if (link.revokedAt) return Response.json({ ok: true, alreadyRevoked: true });
  await db.update(guestLinks).set({ revokedAt: new Date() }).where(eq(guestLinks.id, link.id));
  await logAudit(admin, "Revoked guest record link", `${link.memberName} · ${link.memberId}`, {
    result: "success",
    resourceType: "guest_link",
    resourceId: link.id,
    metadata: { memberId: link.memberId, memberName: link.memberName },
  });
  return Response.json({ ok: true });
}
