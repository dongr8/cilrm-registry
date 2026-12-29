import { asc } from "drizzle-orm";
import { db } from "@/db";
import { members } from "@/db/schema";
import { logAudit } from "@/lib/auth";
import { authorize } from "@/lib/guard";
import { buildSearchConditions, membersToCsv } from "@/lib/members";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const gate = await authorize("records.export", "Export register");
  if (!gate.ok) return gate.response;

  const url = new URL(request.url);
  const q = url.searchParams.get("q") ?? "";
  const status = url.searchParams.get("status") ?? "";
  const category = url.searchParams.get("category") ?? "";
  const region = url.searchParams.get("region") ?? "";
  const where = buildSearchConditions(q, { status, category, region });

  const csvParts: string[] = [];
  let exported = 0;
  let offset = 0;
  const pageSize = 5000;
  for (;;) {
    const page = await db
      .select({ memberId: members.memberId, data: members.data })
      .from(members)
      .where(where)
      .orderBy(asc(members.id))
      .limit(pageSize)
      .offset(offset);
    if (!page.length) break;
    exported += page.length;
    const csv = membersToCsv(page);
    csvParts.push(offset === 0 ? csv : csv.split("\r\n").slice(1).join("\r\n"));
    if (page.length < pageSize) break;
    offset += pageSize;
  }

  await logAudit(gate.admin, "Exported register", `${exported} record(s) as CSV${q ? ` · query “${q.slice(0, 80)}”` : ""}`, {
    result: "success",
    resourceType: "register",
    resourceId: "export",
    metadata: { exported, filters: { q, status, category, region } },
  });

  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(csvParts.join("\r\n") || "No records", {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="membership-register-${stamp}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
