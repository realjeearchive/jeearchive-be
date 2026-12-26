import { Request, Response } from "express";
import { question } from "../repositories/question.db";
import { SubjectName } from "@prisma/client";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { questionParameters } from "../types/questions.types";
import { questionService } from "../services/questionService";
import { paper } from "../repositories/paper.db";
import { encryptPayload } from "../utils/encryption";
import { questionListCache, QUESTION_PAGE_DEFAULT, QUESTION_PAGE_MAX } from "../services/questionListCache";
import { database } from "../lib/database";
import { canOpenPaper, PAPER_NOT_AVAILABLE } from "../utils/paperVisibility";

export class QuestionController {
  constructor() {}

  public createSingleQuestion = async (req: Request, res: Response) => {
    const {paperId , questionNumber} = req.body ; 
    try {
      const questionformatData: questionParameters =
        await questionService.htmlContentQuestions(req.body);
      await question.addingSingleQuestion(questionformatData , paperId , questionNumber);

      return res
        .status(201)
        .json(new ApiResponse("Question created successfully"));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in creating the question", err));
    }
  };

  public uploadingAllQuestion = async (req: Request, res: Response) => {
    try {
      const { data , paperId} = req.body;

      if (!data || !data.results) {
        return res.status(400).json(new ApiError("Invalid JSON format. 'results' array missing."));
      }
      
      const result = await questionService.uploadBulkQuestions(data , paperId);

      return res
        .status(201)
        .json(new ApiResponse(result.message, result));

    } catch (err: any) {
      console.error("Controller Error:", err);
      return res
        .status(500)
        .json(new ApiError("Error in bulk uploading questions", err));
    }
  };

  public deleteQuestion = async (req: Request, res: Response) => {
    const { questionId } = req.params;

    try {
      if (!questionId) {
        return res.status(400).json(new ApiError("Question ID is required"));
      }

      await question.deletingQuestion(questionId);

      return res
        .status(200)
        .json(new ApiResponse("Question deleted successfully"));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in deleting the question", err));
    }
  };

  public getQuestions = async (req: Request, res: Response) => {
    try {
      const year = req.query.year ? Number(req.query.year) : undefined;
      const chapterId = req.query.chapterId as string | undefined;
      const paperId = req.query.paperId as string | undefined;
      const questionId = req.query.questionId as string | undefined;
      const subject = req.query.subject as SubjectName | undefined;

      if (subject && !Object.values(SubjectName).includes(subject)) {
        return res
          .status(400)
          .json(new ApiError("Invalid Subject Name provided"));
      }

      // Step 4.4: this used to return EVERY question with solutions when no
      // filter was given. Now at least one filter is required, results come
      // in pages (?page=1&limit=100, max 200), and each page is cached.
      if (!year && !chapterId && !paperId && !questionId && !subject) {
        return res
          .status(400)
          .json(new ApiError("Give at least one filter: paperId, chapterId, questionId, subject or year"));
      }
      const pageNo = Math.max(1, Math.floor(Number(req.query.page) || 1));
      const limit = Math.min(QUESTION_PAGE_MAX, Math.max(1, Math.floor(Number(req.query.limit) || QUESTION_PAGE_DEFAULT)));

      const rows = await questionListCache.get(
        { year, chapterId, paperId, questionId, subject, page: pageNo, limit },
        () =>
          question.gettingQuestion(year, chapterId, paperId, questionId, subject, {
            skip: (pageNo - 1) * limit,
            take: limit + 1, // one extra tells us if there is a next page
          }),
      );
      const questionsList = rows.slice(0, limit);
      res.setHeader("X-Has-More", rows.length > limit ? "true" : "false");

      return res
        .status(200)
        .json(new ApiResponse("Questions fetched successfully", encryptPayload(questionsList)));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in fetching questions", err));
    }
  };




  
  public getPaperQuestions = async (req: any, res: Response) => {
    const { paperId } = req.params;
    const studentId = req.user;

    try {
      if (!paperId) {
        return res.status(400).json(new ApiError("Paper ID is required"));
      }

      if (!(await canOpenPaper(database, paperId, req.type))) {
        return res.status(404).json(new ApiError(PAPER_NOT_AVAILABLE));
      }
      const paperData = await question.getQuestionsByPaperId(paperId, studentId);

      // 3. Check if paper exists
      if (!paperData) {
        return res.status(404).json(new ApiError("Paper not found"));
      }

      return res
        .status(200)
        .json(
          new ApiResponse("Paper questions fetched successfully", encryptPayload(paperData))
        );
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in fetching paper questions", err));
    }
  };

 /*

  public updatingQuestion = async(req : any , res : any) => {
    const { paperId } = req.body;
    // Support different payload structures: { results: [...] } or { data: [...] } or { data: { results: [...] } }
    const results = req.body.results || (req.body.data && req.body.data.results) || req.body.data;

    try{
        if (!paperId) {
            return res.status(400).json(new ApiError("Paper ID is required"));
        }

        if (!results || !Array.isArray(results)) {
            return res.status(400).json(new ApiError("Invalid JSON format. 'results' array is missing or invalid."));
        }

        await addingCorrectChapterName.processingQuestions(paperId , results) ; 

        res.status(200).json(
          new ApiResponse("Updated" ) 
        )
    } 
    catch(err : any){
      return res
        .status(500)
        .json(new ApiError("Error in updating questions", err));
    }
}
    */
}


export const questionController = new QuestionController();
