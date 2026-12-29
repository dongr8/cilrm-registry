import { and, eq, lt } from "drizzle-orm";
import { db } from "@/db";
import { syncOperations } from "@/db/schema";

export type IdempotencyClaim =
  | {
      state: "new";
      finish: (result: Record<string, unknown>, resourceId?: number | null) => Promise<void>;
      release: () => Promise<void>;
    }
  | { state: "done"; result: Record<string, unknown> }
  | { state: "busy" };

/** Stale "processing" reservations (e.g. a crashed request) are reclaimed after this. */
const STALE_CLAIM_MS = 2 * 60 * 1000;

export function normalizeOpId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 120);
}

/**
 * Claim a stable client operation ID so retries after a lost response are
 * applied exactly once. Replays return the stored result instead of writing
 * the same change twice.
 */
export async function claimOperation(opId: string | null, adminId: number, kind: string): Promise<IdempotencyClaim> {
  if (!opId) {
    return { state: "new", finish: async () => undefined, release: async () => undefined };
  }

  const staleBefore = new Date(Date.now() - STALE_CLAIM_MS);
  await db
    .delete(syncOperations)
    .where(and(eq(syncOperations.opId, opId), eq(syncOperations.status, "processing"), lt(syncOperations.createdAt, staleBefore)));

  const inserted = await db
    .insert(syncOperations)
    .values({ opId, adminId, kind, status: "processing" })
    .onConflictDoNothing()
    .returning({ id: syncOperations.id });

  if (inserted[0]) {
    const rowId = inserted[0].id;
    return {
      state: "new",
      finish: async (result, resourceId) => {
        await db
          .update(syncOperations)
          .set({
            status: "applied",
            result,
            resourceId: resourceId ?? null,
            completedAt: new Date(),
          })
          .where(eq(syncOperations.id, rowId));
      },
      release: async () => {
        await db.delete(syncOperations).where(and(eq(syncOperations.id, rowId), eq(syncOperations.status, "processing")));
      },
    };
  }

  const existing = (await db.select().from(syncOperations).where(eq(syncOperations.opId, opId)).limit(1))[0];
  if (existing?.status === "applied" && existing.result) {
    return { state: "done", result: existing.result };
  }
  return { state: "busy" };
}

export function operationInProgressResponse() {
  return Response.json(
    {
      ok: false,
      error: "This change is already being synced. Please retry in a moment.",
      code: "OPERATION_IN_PROGRESS",
      retryable: true,
    },
    { status: 409 },
  );
}
