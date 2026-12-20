import redisManager from "../lib/redisManager";
import { database } from "../lib/database";
import { rabbitMQClient } from "../rabbitmq/connection/rabbitmq-connection";
import { MAIN_EXCHANGE, ROUTING_KEYS } from "../rabbitmq/topology";
import { RedisScript } from "../lib/redisScript";

// Step 5.2: every streak update is one Lua script. Before, each was
// "HGETALL, compute in Node, HSET", so two updates at the same moment
// lost one (e.g. two first answers of the day counted once), and opening
// the streak card while an answer was saved could write the old day back.
const STREAK_TTL_SEC = 2 * 24 * 60 * 60; // inactive for 2 days: rebuilt from the DB

const READ_FIELDS = `
local d = redis.call("HMGET", KEYS[1], "currentStreak", "maxStreak", "questionsToday", "lastActiveDate")
local cur = tonumber(d[1]) or 0
local mx = tonumber(d[2]) or 0
local qt = tonumber(d[3]) or 0
local last = d[4] or ""
`;

// ARGV: today, yesterday. Returns {-1} if missing, else {1, cur, max, today's count, last, resetFired}.
const STATUS = new RedisScript(`
if redis.call("EXISTS", KEYS[1]) == 0 then return {-1} end
${READ_FIELDS}
local reset = 0
if last ~= ARGV[1] then
  qt = 0
  if last ~= ARGV[2] and cur > 0 then
    cur = 0
    reset = 1
  end
  redis.call("HSET", KEYS[1], "currentStreak", tostring(cur), "questionsToday", "0", "lastActiveDate", last)
end
return {1, cur, mx, qt, last, reset}
`);

// ARGV: today, yesterday, count, ttl. Returns {-1} if missing, else {changed, cur, max}.
const INCREMENT = new RedisScript(`
if redis.call("EXISTS", KEYS[1]) == 0 then return {-1} end
${READ_FIELDS}
local changed = 0
if last == ARGV[1] then
  redis.call("HINCRBY", KEYS[1], "questionsToday", tonumber(ARGV[3]))
else
  if last == ARGV[2] then cur = cur + 1 else cur = 1 end
  if cur > mx then mx = cur end
  redis.call("HSET", KEYS[1], "currentStreak", tostring(cur), "maxStreak", tostring(mx), "questionsToday", ARGV[3], "lastActiveDate", ARGV[1])
  changed = 1
end
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[4]))
return {changed, cur, mx}
`);

// Writes the DB state only if no one else created the key meanwhile
// (a concurrent rebuild used to overwrite a just-counted answer).
// ARGV: cur, max, questionsToday, last, ttl. Returns 1 if written.
const HYDRATE = new RedisScript(`
if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
redis.call("HSET", KEYS[1], "currentStreak", ARGV[1], "maxStreak", ARGV[2], "questionsToday", ARGV[3], "lastActiveDate", ARGV[4])
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[5]))
return 1
`);

export interface StreakStatus {
  currentStreak: number;
  maxStreak: number;
  questionsToday: number;
  lastActiveDate: string;
}

class StreakCacheService {
  private readonly STREAK_PREFIX = "streak:";
  
  private getTodayStr(): string {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
  }

  private getYesterdayStr(): string {
    const now = new Date();
    now.setUTCDate(now.getUTCDate() - 1);
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
  }

  /** Returns the DB state, and whether it was written (false: the key already existed). */
  private async hydrateFromDB(studentId: string): Promise<StreakStatus & { written: boolean }> {
    const profile = await database.studentProfile.findUnique({
      where: { id: studentId },
      select: { streak: true, maximumStreak: true }
    });

    if (!profile) {
      throw new Error(`Profile not found for student ${studentId}`);
    }

    const todayStr = this.getTodayStr();
    const todayUTC = new Date(todayStr);

    const todayLog = await database.dailyActivityLog.findUnique({
      where: { studentId_date: { studentId, date: todayUTC } }
    });

    let lastActiveDate = "";
    let questionsToday = 0;

    if (todayLog) {
      lastActiveDate = todayStr;
      questionsToday = todayLog.questionsSolved;
    } else {
      // Check yesterday to see if we should preserve the current streak
      const yesterdayStr = this.getYesterdayStr();
      const yesterdayUTC = new Date(yesterdayStr);
      const yesterdayLog = await database.dailyActivityLog.findUnique({
        where: { studentId_date: { studentId, date: yesterdayUTC } }
      });

      if (yesterdayLog) {
        lastActiveDate = yesterdayStr;
      } else {
        // They missed yesterday AND today, so DB streak is broken
        if (profile.streak > 0) {
           // We will fix the DB lazily
           this.fireResetEvent(studentId);
        }
      }
    }

    const status: StreakStatus = {
      currentStreak: profile.streak,
      maxStreak: profile.maximumStreak,
      questionsToday,
      lastActiveDate
    };

    // Save to Redis
    const key = `${this.STREAK_PREFIX}${studentId}`;
    const redisClient = redisManager.getDashboardRedis(studentId);
    // Expire after 2 days to keep Redis clean, it will rehydrate if needed
    const written = Number(await HYDRATE.run(redisClient, [key], [
      status.currentStreak, status.maxStreak, status.questionsToday, status.lastActiveDate, STREAK_TTL_SEC,
    ])) === 1;

    return { ...status, written };
  }

  public async getStreakStatus(studentId: string): Promise<StreakStatus> {
    const key = `${this.STREAK_PREFIX}${studentId}`;
    const redisClient = redisManager.getDashboardRedis(studentId);

    for (let attempt = 0; attempt < 2; attempt++) {
      const r: any[] = await STATUS.run(redisClient, [key], [this.getTodayStr(), this.getYesterdayStr()]);
      if (Number(r[0]) !== -1) {
        // New day and yesterday was missed: the streak broke (DB fixed via the queue).
        if (Number(r[5]) === 1) this.fireResetEvent(studentId);
        return {
          currentStreak: Number(r[1]),
          maxStreak: Number(r[2]),
          questionsToday: Number(r[3]),
          lastActiveDate: String(r[4] ?? ""),
        };
      }
      const hydrated = await this.hydrateFromDB(studentId);
      if (hydrated.written) {
        const { written, ...status } = hydrated;
        return status;
      }
      // Someone else built it a moment ago: read theirs.
    }
    const { written, ...status } = await this.hydrateFromDB(studentId);
    return status;
  }

  private fireResetEvent(studentId: string) {
    // Fire-and-forget, but with a broker confirm and a logged failure
    // (an unhandled rejection was possible before).
    rabbitMQClient
      .publish(MAIN_EXCHANGE, ROUTING_KEYS.streakReset, { studentId })
      .catch((err) => console.error("Failed to publish streak reset to RabbitMQ", err?.message ?? err));
  }


  private fireUpdateEvent(studentId: string, currentStreak: number, maxStreak: number) {
    // Fire-and-forget, but with a broker confirm and a logged failure
    // (an unhandled rejection was possible before).
    rabbitMQClient
      .publish(MAIN_EXCHANGE, ROUTING_KEYS.streakUpdate, { studentId, currentStreak, maxStreak })
      .catch((err) => console.error("Failed to publish streak update to RabbitMQ", err?.message ?? err));
  }


  public async incrementActivity(studentId: string, count: number = 1): Promise<void> {
    const key = `${this.STREAK_PREFIX}${studentId}`;
    const redisClient = redisManager.getDashboardRedis(studentId);
    const args = [this.getTodayStr(), this.getYesterdayStr(), count, STREAK_TTL_SEC];

    let r: any[] = await INCREMENT.run(redisClient, [key], args);
    if (Number(r[0]) === -1) {
      await this.hydrateFromDB(studentId);
      r = await INCREMENT.run(redisClient, [key], args);
      if (Number(r[0]) === -1) throw new Error(`streak key for ${studentId} vanished during an update`);
    }

    // First answer of the day: sync the new streak to the DB asynchronously.
    if (Number(r[0]) === 1) this.fireUpdateEvent(studentId, Number(r[1]), Number(r[2]));
  }
}

export const streakCacheService = new StreakCacheService();
