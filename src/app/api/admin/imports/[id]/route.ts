import { eq } from "drizzle-orm";
import { db } from "@/db";
import { importSources, imports } from "@/db/schema";
import { authorize } from "@/lib/guard";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  const gate = await authorize("imports.view", "View import details");
  if (!gate.ok) return gate.response;
  const { id } = await params;
  const importId = Number(id);
  if (!Number.isFinite(importId)) return Response.json({ ok: false, error: "Invalid import id" }, { status: 400 });

  const row = (await db.select().from(imports).where(eq(imports.id, importId)).limit(1))[0];
  if (!row) return Response.json({ ok: false, error: "Import not found" }, { status: 404 });

  const source = (
    await db
      .select({
        id: importSources.id,
        fileName: importSources.fileName,
        mimeType: importSources.mimeType,
        sizeBytes: importSources.sizeBytes,
        sha256: importSources.sha256,
        createdAt: importSources.createdAt,
      })
      .from(importSources)
      .where(eq(importSources.importId, importId))
      .limit(1)
  )[0];

  return Response.json({
    ok: true,
    import: row,
    source: source ?? null,
  });
}
