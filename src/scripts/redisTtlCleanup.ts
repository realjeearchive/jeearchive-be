// One-time Redis cleanup for plan step 5.1: every key gets a TTL.
//
//   npm run script:redis-ttl-cleanup            dry run: counts only
//   npm run script:redis-ttl-cleanup -- --apply  make the changes
//
// Looks at REDIS_HOST and QUESTION_STORE_REDIS_URL (once if they are the
// same). Only keys WITHOUT a TTL are touched:
//   - kept as they are (no TTL by design): the bitmap index and counter, the
//     question-data version, and the autosave/practice "dirty" work lists;
//   - deleted: key types the code no longer reads or writes (old autosave
//     copies, the old test index, the old 7-day papers lists);
//   - student bitmaps (<id>:seenQuestions): 30-day TTL, like new writes;
//   - anything else: 7-day TTL if untouched for 7+ days, else 30 days.
//     Nothing unknown is deleted.
// Prints key patterns (ids replaced by *), never real keys: they contain
// emails and ids.
import { createClient } from "redis";
import { REDIS_HOST, QUESTION_STORE_REDIS_URL } from "../config/env";
import { BITMAP_TTL_SEC } from "../config/redisTtl";

const DAY = 86400;
export const KEEP_NO_TTL = new Set([
  "questionBitmap:counter",
  "questionBitmap:indexMap",
  "questionMeta:version",
  "autosave:dirty",
  "practice:dirty",
]);
export const DEAD = [/:updateUpperLayer$/, /:updateData$/, /:testUpperLayer$/, /^papers:list:(?!v2:)/];

export type Action = "keep" | "delete" | "ttl-bitmap" | "ttl-7d" | "ttl-30d";

export function decide(key: string, idleSec: number): Action {
  if (KEEP_NO_TTL.has(key)) return "keep";
  if (DEAD.some((re) => re.test(key))) return "delete";
  if (key.endsWith(":seenQuestions")) return "ttl-bitmap";
  return idleSec >= 7 * DAY ? "ttl-7d" : "ttl-30d";
}

/** "OTP:a@b.com" -> "OTP:*", "9f1c…:seenQuestions" -> "*:seenQuestions". */
export function pattern(key: string): string {
  return key
    .split(":")
    .map((part) => (/^[A-Za-z_]+$/.test(part) && part.length < 40 ? part : "*"))
    .join(":");
}

export async function cleanup(url: string, apply: boolean, log = console.info) {
  const client = createClient({ url });
  await client.connect();
  const counts = new Map<string, number>();
  let scanned = 0;
  let cursor = "0";
  try {
    do {
      const res: any = await client.scan(cursor as any, { COUNT: 1000 });
      cursor = String(res.cursor);
      const keys: string[] = res.keys;
      scanned += keys.length;
      const ttls = await Promise.all(keys.map((k) => client.ttl(k)));
      const noTtl = keys.filter((_, i) => Number(ttls[i]) === -1);
      const idle = await Promise.all(
        noTtl.map((k) => client.sendCommand(["OBJECT", "IDLETIME", k]).catch(() => 0)),
      );
      await Promise.all(
        noTtl.map(async (key, i) => {
          const action = decide(key, Number(idle[i] ?? 0));
          const label = `${action.padEnd(10)} ${pattern(key)}`;
          counts.set(label, (counts.get(label) ?? 0) + 1);
          if (!apply || action === "keep") return;
          if (action === "delete") await client.del(key);
          else {
            const sec = action === "ttl-bitmap" ? BITMAP_TTL_SEC : action === "ttl-7d" ? 7 * DAY : 30 * DAY;
            await client.expire(key, sec);
          }
        }),
      );
    } while (cursor !== "0");
  } finally {
    await client.quit();
  }
  log(`  scanned ${scanned} keys; without a TTL:`);
  if (!counts.size) log("    none");
  for (const [label, n] of [...counts].sort()) log(`    ${String(n).padStart(7)}  ${label}`);
  return counts;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const urls = [...new Set([REDIS_HOST, QUESTION_STORE_REDIS_URL].filter(Boolean) as string[])];
  if (!urls.length) throw new Error("REDIS_HOST / QUESTION_STORE_REDIS_URL not set");
  console.info(apply ? "Applying changes." : "Dry run (add --apply to change keys).");
  for (const [i, url] of urls.entries()) {
    console.info(`Redis #${i + 1} (${i === 0 && url === REDIS_HOST ? "REDIS_HOST" : "QUESTION_STORE_REDIS_URL"}):`);
    await cleanup(url, apply);
  }
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err?.message ?? err);
      process.exit(1);
    },
  );
}
