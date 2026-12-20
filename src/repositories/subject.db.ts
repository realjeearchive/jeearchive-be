import { database } from "../lib/database";
import { PrismaClient, SubjectName } from "@prisma/client";
class Subject {
   private db: PrismaClient;
   constructor(database: PrismaClient) {
      this.db = database;
   }

   async addingSubject(name: SubjectName) {
      try {
         const reading = await this.db.subjects.create({
            data: {
               name: name
            }
         });
      }
      catch (err) {
         throw err;
      }
   }


   async deletingSubject(name: SubjectName) {
      try {
         const deletingSubject = await this.db.subjects.delete({
            where: {
               name: name
            }
         })
         // Its questions are deleted with it (cascade): refresh the caches (4.1/4.4).
         const { questionMetaCache } = await import("../services/questionMetaCache");
         await questionMetaCache.invalidate();
      }
      catch (err) {
         throw err;
      }
   }


   async readingAllSubjects(): Promise<Record<string , any>> {
      try {
         // totalQuestion is counted from the questions (cached). The
         // subjects.totalQuestion column was never updated by any code.
         const { questionMetaCache } = await import("../services/questionMetaCache");
         const counts = await questionMetaCache.subjectQuestionCounts();

         const subjectList: Record<string, any> = {};
         for (const [name, totalQuestion] of Object.entries(counts)) {
            subjectList[name] = { name, totalQuestion };
         }

         return subjectList;
      }
      catch (err) {
         throw err;
      }
   }



}


export const subject = new Subject(database); 