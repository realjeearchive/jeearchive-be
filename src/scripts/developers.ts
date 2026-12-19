// =================================================================
// scripts/developers.ts
// Who is a Developer (admin)? Plan step 2.1: signup can no longer create
// Developers, so this is the only way to promote someone.
//
//   npm run script:developers -- list
//   npm run script:developers -- promote someone@example.com
//   npm run script:developers -- demote  someone@example.com
//   node dist/scripts/developers.js list                  (in prod)
//
// Demote also signs the account out on every device and gives it a student
// profile so it works as a normal Student. An access token already issued
// keeps the Developer type until it expires (JWT_TEMP_EXPIRES_IN_ACCESS_TOKEN).
// =================================================================

import { UserType } from "@prisma/client";
import { database } from "../lib/database";
import { refreshSessionService } from "../services/refreshSessionService";

async function main() {
  const [command, emailArg] = process.argv.slice(2);
  const email = emailArg?.trim().toLowerCase();

  if (command === "list") {
    const devs = await database.user.findMany({
      where: { type: UserType.Developer },
      select: { id: true, email: true, name: true, is_verified: true, created_at: true, lastVisited: true },
      orderBy: { created_at: "asc" },
    });
    console.table(
      devs.map((d) => ({
        email: d.email,
        name: d.name,
        verified: d.is_verified,
        created: d.created_at.toISOString().slice(0, 10),
        lastVisited: d.lastVisited.toISOString().slice(0, 10),
        id: d.id,
      })),
    );
    console.info(`${devs.length} Developer account(s).`);
    return;
  }

  if ((command === "promote" || command === "demote") && email) {
    const target = await database.user.findUnique({ where: { email }, select: { id: true, type: true, is_verified: true } });
    if (!target) throw new Error(`No user with email ${email}`);

    if (command === "promote") {
      if (!target.is_verified) throw new Error(`${email} has not verified their email; refusing to promote.`);
      await database.user.update({ where: { id: target.id }, data: { type: UserType.Developer } });
      console.info(`${email} is now a Developer. They get admin access at their next login or token refresh.`);
      return;
    }

    await database.user.update({ where: { id: target.id }, data: { type: UserType.Student } });
    await database.studentProfile.upsert({ where: { user_id: target.id }, update: {}, create: { user_id: target.id } });
    await refreshSessionService.revokeAll(target.id);
    console.info(`${email} is now a Student and has been signed out on every device.`);
    return;
  }

  console.error("Usage: developers list | promote <email> | demote <email>");
  process.exit(2);
}

main()
  .then(() => database.$disconnect().then(() => process.exit(0)))
  .catch(async (err) => {
    console.error(err?.message ?? err);
    await database.$disconnect().catch(() => {});
    process.exit(1);
  });
