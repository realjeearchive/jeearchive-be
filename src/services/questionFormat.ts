import { questionType } from "@prisma/client";

/**
 * Upload type ("mcq", "mcqm", anything else = integer) plus whether the
 * question has a passage → the stored question type.
 * (Before: a passage overwrote the type, so every comprehension question
 * was stored as ComprehensionInteger and graded as a number.)
 */
export function questionFormatFor(uploadType: string, hasPassage: boolean): questionType {
  if (uploadType === "mcq") return hasPassage ? questionType.ComprehensionSingleCorrect : questionType.SingleCorrect;
  if (uploadType === "mcqm") return hasPassage ? questionType.ComprehensionMultiCorrect : questionType.MultiCorrect;
  return hasPassage ? questionType.ComprehensionInteger : questionType.Integer;
}
