// Upload type + passage → stored question type. Found in the local browser
// test: every comprehension question was stored as ComprehensionInteger.
import { describe, expect, it } from "vitest";
import { questionFormatFor } from "../../src/services/questionFormat";

describe("questionFormatFor", () => {
  it.each([
    ["mcq", false, "SingleCorrect"],
    ["mcqm", false, "MultiCorrect"],
    ["integer", false, "Integer"],
    ["mcq", true, "ComprehensionSingleCorrect"],
    ["mcqm", true, "ComprehensionMultiCorrect"],
    ["integer", true, "ComprehensionInteger"],
  ])("%s with passage=%s → %s", (type, passage, expected) => {
    expect(questionFormatFor(type, passage)).toBe(expected);
  });
});
