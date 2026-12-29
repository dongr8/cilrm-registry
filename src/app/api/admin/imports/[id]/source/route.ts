import { eq } from "drizzle-orm";
import { db } from "@/db";
import { importSources } from "@/db/schema";
import { logAudit } from "@/lib/auth";
import { authorize } from "@/lib/guard";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  const gate = await authorize("imports.viewSource", "Download original import source");
  if (!gate.ok) return gate.response;
  const { id } = await params;
  const importId = Number(id);
  if (!Number.isFinite(importId)) return Response.json({ ok: false, error: "Invalid import id" }, { status: 400 });

  const source = (
    await db.select().from(importSources).where(eq(importSources.importId, importId)).limit(1)
  )[0];
  if (!source) return Response.json({ ok: false, error: "Original source file was not retained for this import" }, { status: 404 });

  const bytes = Buffer.from(source.contentBase64, "base64");
  await logAudit(gate.admin, "Downloaded original import source", `${source.fileName} · import #${importId}`, {
    result: "success",
    resourceType: "import_source",
    resourceId: importId,
    metadata: { fileName: source.fileName, sizeBytes: bytes.length, sha256: source.sha256 },
  });

  const asciiName = source.fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": source.mimeType || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(source.fileName)}`,
      "Content-Length": String(bytes.length),
      "Cache-Control": "no-store",
      "X-Content-SHA256": source.sha256,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
