// =================================================================
// services/admin/auditAdmin.ts
// Reading the audit log (phase 4): every admin sign-in and every change
// made through /api/admin, newest first. There is no way to edit or delete
// entries from the admin.
// =================================================================

import { Prisma, PrismaClient } from "@prisma/client";
import { database } from "../../lib/database";

export const AUDIT_PAGE_SIZE = 50;

/** Filter by kind of action. Actions look like "auth.login" or "POST /api/admin/papers/:id". */
export const AUDIT_TYPES: Record<string, Prisma.adminAuditWhereInput> = {
  signin: { action: { startsWith: "auth." } },
  papers: { OR: [{ action: { contains: " /api/admin/papers" } }, { action: { contains: " /api/admin/questions" } }] },
  chapters: { action: { contains: " /api/admin/chapters" } },
  students: { action: { contains: " /api/admin/students" } },
  notifications: { action: { contains: " /api/admin/notifications" } },
  support: { action: { contains: " /api/admin/support" } },
  banner: { action: { contains: " /api/admin/banner" } },
  tools: { action: { contains: " /api/admin/system" } },
};

const person = { id: true, name: true, email: true } as const;

export class AuditAdminService {
  constructor(private db: PrismaClient) {}

  async list(q: { page?: unknown; who?: unknown; type?: unknown; failed?: unknown }) {
    // From 0, like the students list.
    const page = Math.max(0, Math.min(10_000, Math.floor(Number(q.page)) || 0));
    const type = typeof q.type === "string" && Object.hasOwn(AUDIT_TYPES, q.type) ? q.type : null;
    const who = typeof q.who === "string" && q.who.length > 0 && q.who.length <= 64 ? q.who : null;
    const failed = q.failed === "1" || q.failed === "true";

    const where: Prisma.adminAuditWhereInput = {
      AND: [
        type ? AUDIT_TYPES[type] : {},
        who ? { userId: who } : {},
        failed ? { status: { gte: 400 } } : {},
      ],
    };

    const [rows, total, actors] = await Promise.all([
      this.db.adminAudit.findMany({
        where,
        orderBy: [{ created_at: "desc" }, { id: "desc" }],
        skip: page * AUDIT_PAGE_SIZE,
        take: AUDIT_PAGE_SIZE,
      }),
      this.db.adminAudit.count({ where }),
      this.db.adminAudit.groupBy({ by: ["userId"], where: { userId: { not: null } } }),
    ]);

    const ids = [...new Set([...rows.map((r) => r.userId), ...actors.map((a) => a.userId)].filter((id): id is string => !!id))];
    const users = ids.length ? await this.db.user.findMany({ where: { id: { in: ids } }, select: person }) : [];
    const byId = new Map(users.map((u) => [u.id, u]));

    return {
      entries: rows.map((r) => ({
        id: r.id,
        at: r.created_at,
        action: r.action,
        target: r.target,
        status: r.status,
        ip: r.ip,
        userAgent: r.userAgent,
        details: r.details,
        who: r.userId ? (byId.get(r.userId) ?? { id: r.userId, name: null, email: null }) : null,
      })),
      total,
      page,
      pageSize: AUDIT_PAGE_SIZE,
      people: users.filter((u) => actors.some((a) => a.userId === u.id)).sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email)),
    };
  }
}

export const auditAdmin = new AuditAdminService(database);
