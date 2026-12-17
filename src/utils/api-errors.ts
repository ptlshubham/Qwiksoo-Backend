/**
 * Typed errors. Throw these from handlers and middleware; the error handler turns them into
 * `{ success: false, code, message, requestId }` with the right status.
 *
 * The message is shown to the user, so write it for them. Never put an exception's own
 * message, a query or a file path in one.
 *
 * Status contract the portal relies on (CLAUDE.md §5):
 *   401 - not signed in / session ended. The portal refreshes the session or signs out.
 *   403 - signed in but not allowed. Never 401 for this.
 *   404 - does not exist, or belongs to another company. Never reveal which.
 */

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code: string
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** 400 - the input is wrong in a way the user can fix. */
export class ValidationError extends ApiError {
  constructor(message: string, public readonly field?: string) {
    super(400, message, "VALIDATION_ERROR");
  }
}

/** 401 - not authenticated, or the session has ended. */
export class UnauthorizedError extends ApiError {
  constructor(message = "Authentication required", code = "UNAUTHORIZED") {
    super(401, message, code);
  }
}

/** 403 - authenticated, but not allowed to do this. */
export class ForbiddenError extends ApiError {
  constructor(message = "You do not have access to this", code = "FORBIDDEN") {
    super(403, message, code);
  }
}

/** 404 - not found, or not visible to this caller. */
export class NotFoundError extends ApiError {
  constructor(message = "Not found", code = "NOT_FOUND") {
    super(404, message, code);
  }
}

/** 409 - conflicts with the current state (duplicate, concurrent change). */
export class ConflictError extends ApiError {
  constructor(message: string, code = "CONFLICT") {
    super(409, message, code);
  }
}

/** 422 - valid input that a business rule refuses. */
export class BusinessLogicError extends ApiError {
  constructor(message: string, code = "BUSINESS_RULE") {
    super(422, message, code);
  }
}
