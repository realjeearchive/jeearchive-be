// An error the admin API answers with its own status and message
// (plain words, shown as-is in the admin).
export class AdminError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Machine-readable reason, e.g. "ATTEMPTED", "NOT_FOUND". */
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AdminError";
  }
}

export const notFound = (what: string) => new AdminError(404, `${what} not found.`, "NOT_FOUND");
export const badRequest = (message: string, details?: Record<string, unknown>) => new AdminError(400, message, "BAD_REQUEST", details);
