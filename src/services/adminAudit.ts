// =================================================================
// services/adminAudit.ts
// The admin's audit log: who did what, when, from where.
// Writing it never fails the request it records: a failed write is logged.
// =================================================================

import { PrismaClient, Prisma } from "@prisma/client";
import { database } from "../lib/database";
import { withoutSecrets } from "../utils/auditDetails";

export { withoutSecrets };

export interface AuditEntry {
  userId?: string | null;
  action: string;
  target?: string | null;
  status: number;
  ip?: string | null;
  userAgent?: string | null;
  details?: Record<string, unknown> | null;
}

export class AdminAuditService {
  constructor(private db: PrismaClient) {}

  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.db.adminAudit.create({
        data: {
          userId: entry.userId ?? null,
          action: entry.action.slice(0, 120),
          target: entry.target?.slice(0, 191) ?? null,
          status: entry.status,
          ip: entry.ip?.slice(0, 64) ?? null,
          userAgent: entry.userAgent?.slice(0, 255) ?? null,
          details: entry.details ? (withoutSecrets(entry.details) as Prisma.InputJsonValue) : Prisma.JsonNull,
        },
      });
    } catch (err) {
      console.error(`[AdminAudit] could not record "${entry.action}":`, (err as Error)?.message ?? err);
    }
  }
}

export const adminAudit = new AdminAuditService(database);
