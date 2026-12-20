import {
  QUESTION_STORE_REDIS_URL,
  REDIS_HOST,
  REDIS_CACHE_EXPIRATION_SECONDS
} from "../config/env";
import { createClient, RedisClientType } from "redis";
import { metrics } from "./metrics";

export const REDIS_CACHE_EXPIRATION = REDIS_CACHE_EXPIRATION_SECONDS ? parseInt(REDIS_CACHE_EXPIRATION_SECONDS, 10) : 86400 * 7;

// Step 5.3: two Redis connections per process instead of four.
//   stateClient     (REDIS_HOST): logins/OTP, rate limits, autosave,
//                   practice, streaks, report caches and the solved-question
//                   bitmaps. Before, the same server was reached through this
//                   client plus an "auth" and a "dashboard" hash ring, each
//                   with its own connection (the rings only ever held this
//                   one node since step 1.1).
//   questionsClient (QUESTION_STORE_REDIS_URL): question/paper caches; may be
//                   a different Redis.
// Both connect independently and keep retrying until they're up (before,
// the question cache waited for REDIS_HOST to connect first).
class RedisConfig {
  public questionBitMapclient: RedisClientType; // = stateClient (old name, still used)
  public stateClient: RedisClientType;
  public questionsClient : RedisClientType ; 
  constructor() {
    this.stateClient = createClient({
       url :  REDIS_HOST , 
       pingInterval : 1000*60*4 
    });
    this.questionBitMapclient = this.stateClient;
    
    this.questionsClient = createClient({
      url: QUESTION_STORE_REDIS_URL,
      pingInterval: 1000 * 60 * 4, // 4 minutes
    });
   

    this.stateClient.on("error", (err: any) =>
      console.error("Redis (REDIS_HOST) error:", err?.message ?? err),
    );
    this.stateClient.on("ready", () =>
      console.info("Redis (REDIS_HOST) connected"),
    );
    
    this.questionsClient.on("error"  , (err : any) => 
      console.error("Questions Redis Client Error:" , err?.message ?? err)
    ) ;  

    this.questionsClient.on("ready" , () => 
      console.info("Questions Redis Connected")  
    )
    
    metrics.registerRedis("state(REDIS_HOST)", this.stateClient as any);
    metrics.registerRedis("questions(QUESTION_STORE_REDIS_URL)", this.questionsClient as any);

    this.connect();
    
  }

  private connect() {
    for (const [name, client] of [["REDIS_HOST", this.stateClient], ["QUESTION_STORE_REDIS_URL", this.questionsClient]] as const) {
      // connect() retries on its own until the server is reachable.
      client.connect().catch((error) => console.error(`Failed to connect to Redis (${name}):`, error?.message ?? error));
    }
  }

  /** Closes both connections (graceful shutdown). Never throws. */
  async close() {
    await Promise.all(
      // quit() waits for pending replies; on a client that is still
      // reconnecting it would wait for the server, so drop those instead.
      [this.stateClient, this.questionsClient].map((c) =>
        c.isReady ? c.quit().catch(() => c.destroy()) : c.isOpen ? c.destroy() : undefined,
      ),
    );
  }

  

  // functions for the redis auth and all 
  getRedisEmailKey(email: string) {
    return `OTP:${email}`;
  }

  getRedisLimitKey(keyPrefix: string, identifier: string) {
    return `rate_limit:${keyPrefix}:${identifier}`;
  }
  


  // functions for the questions loader in the redis 
  getRedisChapterDataUsingChapterName(chapterName : string){
    return `ChapterDataUsingChapterName:${chapterName}`;
  }

  getRedisChapterDataUsingChapterId(id : string){
    return `ChapterDataUsingChapterId:${id}` ; 
  }

  getRedisQuestionsUsingChapterId(chapterId: string) {
    return `QuestionsUsingChapterId:${chapterId}`;
  }

  getRedisGroupName(subjectName: string) {
    return `GroupName:${subjectName}`;
  }

  getRedisChaptersByGroup(groupName: string) {
    return `ChaptersByGroup:${groupName}`;
  }

  getRedisPaperData(paperId: string) {
    return `PaperData:${paperId}`;
  }

  /** Same paper without correctAnswer/solution, for tests in progress (step 2.3). */
  getRedisPaperDataNoAnswers(paperId: string) {
    return `PaperData:${paperId}:student`;
  }

  getRedisPapersList(year: number, examName?: string) {
    // v2 (step 4.4): the old keys had a 7-day TTL and were never cleared;
    // a new name means they are ignored and simply expire.
    return `papers:list:v2:${year}:${examName || 'all'}`;
  }
   
  getRedisExamList() {
    return `ExamList`;
  }

  getRedisExamId(examName: string) {
    return `ExamId:${examName}`;
  }
}

export const redisConfig = new RedisConfig();
export const stateRedis = redisConfig.stateClient;
export const questionBitMapRedisclient = redisConfig.questionBitMapclient;
export const questionRedisclient = redisConfig.questionsClient ; 