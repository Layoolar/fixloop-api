import type { ActorType, Prisma } from "@prisma/client";
import type { Db } from "../db.js";

export interface AuditInput {
  workspaceId: string;
  actorType: ActorType;
  actorId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  /** Never put secrets, tokens or raw customer data here. */
  metadata?: Prisma.InputJsonValue;
}

export async function audit(db: Db | Prisma.TransactionClient, input: AuditInput): Promise<void> {
  await db.auditEvent.create({
    data: {
      workspaceId: input.workspaceId,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      metadata: input.metadata,
    },
  });
}
