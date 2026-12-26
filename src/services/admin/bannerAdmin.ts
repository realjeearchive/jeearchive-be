// =================================================================
// services/admin/bannerAdmin.ts
// The site banner from the admin (phase 2). There is one banner row.
//
// Students close a banner per banner id (the site remembers it in the
// browser), and the old routes kept editing the same row, so a new message
// stayed hidden for everyone who had closed the old one. Here a new
// message or type gets a new row (a new id); changing only the times
// keeps the id, so a student who closed it doesn't see it again.
// =================================================================

import { BannerType, PrismaClient } from "@prisma/client";
import { database } from "../../lib/database";
import { bannerDB } from "../../repositories/banner.db";
import { bannerState } from "../../utils/bannerWindow";
import { badRequest, notFound } from "./errors";

export const BANNER_TEXT_MAX = 300;

export interface BannerInput {
  type: BannerType;
  reason: string;
  startTime: Date;
  endTime: Date;
}

function readDate(v: unknown, what: string): Date {
  // A full date and time with its time zone, as the admin sends it (ISO).
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) || !/(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    throw badRequest(`Pick the ${what}.`);
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest(`Pick the ${what}.`);
  return d;
}

/** Checks the banner form. */
export function readBanner(body: any): BannerInput {
  const type = body?.type;
  if (!Object.values(BannerType).includes(type)) throw badRequest("Pick Maintenance or Announcement.");
  const reason = typeof body?.reason === "string" ? body.reason.trim().replace(/\s+/g, " ") : "";
  if (!reason) throw badRequest("Write the banner's message.");
  if (reason.length > BANNER_TEXT_MAX) throw badRequest(`Keep the message under ${BANNER_TEXT_MAX} characters.`);
  const startTime = readDate(body?.startTime, "start time");
  const endTime = readDate(body?.endTime, "end time");
  if (endTime <= startTime) throw badRequest("The end time must be after the start time.");
  return { type, reason, startTime, endTime };
}

const view = (b: { id: string; isbanner: boolean; reason: string; startTime: Date; endTime: Date; type: BannerType } | null, now = new Date()) =>
  b ? { ...b, state: bannerState(b, now) } : null;

export class BannerAdminService {
  constructor(
    private db: PrismaClient,
    private clearCache: () => void = () => bannerDB.clearCache(),
  ) {}

  private current() {
    return this.db.banner.findFirst({ orderBy: { startTime: "desc" } });
  }

  async get() {
    return view(await this.current());
  }

  /** Saves the banner and switches it on. Returns it and whether students see it as new. */
  async save(body: any) {
    const input = readBanner(body);
    const old = await this.current();
    const sameText = !!old && old.reason === input.reason && old.type === input.type;
    const data = { ...input, isbanner: true };

    const saved = await this.db.$transaction(async (tx) => {
      if (sameText) return tx.banner.update({ where: { id: old!.id }, data });
      await tx.banner.deleteMany({}); // one banner at a time
      return tx.banner.create({ data });
    });
    this.clearCache();
    return { banner: view(saved), isNew: !sameText, previous: old ? { reason: old.reason, type: old.type } : null };
  }

  /** Switches the banner off now (it stays saved, to switch on again). */
  async end() {
    const old = await this.current();
    if (!old) throw notFound("Banner");
    const saved = await this.db.banner.update({ where: { id: old.id }, data: { isbanner: false } });
    this.clearCache();
    return view(saved);
  }
}

export const bannerAdmin = new BannerAdminService(database);
