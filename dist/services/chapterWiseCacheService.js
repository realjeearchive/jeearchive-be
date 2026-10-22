"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.chapterWiseCacheService = void 0;
const caching_1 = require("../lib/caching");
const redisManager_1 = __importDefault(require("../lib/redisManager"));
const TTL_SECONDS = 60 * 60 * 24;
class ChapterWiseCacheService {
    getCacheKey(userId, questionId) {
        return `${userId}:chapterWise:attempt:${questionId}`;
    }
    getActiveQuestionsSetKey(userId) {
        return `${userId}:chapterWise:activeQuestionsSet`;
    }
    async upsertAttemptData(userId, questionId, data) {
        const key = this.getCacheKey(userId, questionId);
        const setKey = this.getActiveQuestionsSetKey(userId);
        const client = redisManager_1.default.getDashboardRedis(userId);
        await client.sAdd(setKey, questionId);
        let attemptsArray = (await caching_1.cacheService.getCache(key)) || [];
        attemptsArray.push({ ...data, timestamp: Date.now() });
        await caching_1.cacheService.setCache(key, attemptsArray);
    }
    async getAttemptData(userId, questionId) {
        const key = this.getCacheKey(userId, questionId);
        return (await caching_1.cacheService.getCache(key)) || [];
    }
    async deleteAttemptData(userId, questionId) {
        const key = this.getCacheKey(userId, questionId);
        const setKey = this.getActiveQuestionsSetKey(userId);
        const client = redisManager_1.default.getDashboardRedis(userId);
        await client.sRem(setKey, questionId);
        await caching_1.cacheService.deleteCache(key);
    }
    async getAllActiveAttempts(userId) {
        const setKey = this.getActiveQuestionsSetKey(userId);
        const client = redisManager_1.default.getDashboardRedis(userId);
        const activeQuestions = (await client.sMembers(setKey)) || [];
        const attempts = {};
        for (const questionId of activeQuestions) {
            const key = this.getCacheKey(userId, questionId);
            const data = await caching_1.cacheService.getCache(key);
            if (data)
                attempts[questionId] = data;
        }
        return attempts;
    }
}
exports.chapterWiseCacheService = new ChapterWiseCacheService();
