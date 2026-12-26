// Admin phase 1 (U9): which papers students can see.
// Students see Published papers only; Draft (being uploaded) and Hidden
// papers, and their questions, are left out of every student list.
// Developers can still open any paper by id (to try a draft as a student).
import { PaperStatus, Prisma, UserType } from "@prisma/client";

export const VISIBLE_PAPER = { status: PaperStatus.Published } satisfies Prisma.papersWhereInput;

/** Questions students may get in lists (chapter practice, search, counts). */
export const VISIBLE_QUESTION = {
  OR: [{ paperId: null }, { papers: { is: { status: PaperStatus.Published } } }],
} satisfies Prisma.questionsWhereInput;

/** Adds the visibility rule to an existing where without touching its own OR/AND. */
export function visibleQuestions(where: Prisma.questionsWhereInput = {}): Prisma.questionsWhereInput {
  return { AND: [where, VISIBLE_QUESTION] };
}

/**
 * Can this user open this paper (start a test, load its questions)?
 * Unknown papers count as visible, so the caller's own "not found" path
 * still answers.
 */
export async function canOpenPaper(
  db: { papers: { findUnique: (args: any) => Promise<{ status: PaperStatus } | null> } },
  paperId: string,
  userType: unknown,
): Promise<boolean> {
  if (userType === UserType.Developer) return true;
  const paper = await db.papers.findUnique({ where: { id: paperId }, select: { status: true } });
  return !paper || paper.status === PaperStatus.Published;
}

export const PAPER_NOT_AVAILABLE = "This paper isn't available.";
