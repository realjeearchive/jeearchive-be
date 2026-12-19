import {
  QUESTION_STORE_REDIS_URL,
  REDIS_HOST,
  REDIS_PASSWORD,
  REDIS_PORT,
  REDIS_USERNAME,
  REDIS_CACHE_EXPIRATION_SECONDS
} from "../config/env";
import { createClient, RedisClientType } from "redis";
import { metrics } from "./metrics";

export const REDIS_CACHE_EXPIRATION = REDIS_CACHE_EXPIRATION_SECONDS ? parseInt(REDIS_CACHE_EXPIRATION_SECONDS, 10) : 86400 * 7;

class RedisConfig {
  public questionBitMapclient: RedisClientType;
  public questionsClient : RedisClientType ; 
  constructor() {
    const questionBitMapclientPort = parseInt(REDIS_PORT as string, 10) || 6379;
    
    this.questionBitMapclient = createClient({
       url :  REDIS_HOST , 
       pingInterval : 1000*60*4 
    });
   
    
    this.questionsClient = createClient({
      url: QUESTION_STORE_REDIS_URL,
      pingInterval: 1000 * 60 * 4, // 4 minutes
    });
   

    this.questionBitMapclient.on("error", (err: any) =>
      console.error("Questions Bit Map Redis Client Error:", err),
    );
    this.questionBitMapclient.on("connect", () =>
      console.info("Questions Bit Map Redis Connected Successfully"),
    );
    
    this.questionsClient.on("error"  , (err : any) => 
      console.error("Questions Redis Client Error:" , err)
    ) ;  

    this.questionsClient.on("connect" , () => 
      console.info("Questions Redis Connected")  
    )
    
    metrics.registerRedis("bitmap(REDIS_HOST)", this.questionBitMapclient as any);
    metrics.registerRedis("questions(QUESTION_STORE_REDIS_URL)", this.questionsClient as any);

    this.connect();
    
  }

  private async connect() {
    try {
      await this.questionBitMapclient.connect();
      await this.questionsClient.connect() ;
    } catch (error) {
      console.error("Failed to connect to Redis:", error);
    }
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
export const questionBitMapRedisclient = redisConfig.questionBitMapclient;
export const questionRedisclient = redisConfig.questionsClient ; 