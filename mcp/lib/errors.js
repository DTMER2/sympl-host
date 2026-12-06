export class NotesError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "NotesError";
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function asNotesError(error) {
  if (error instanceof NotesError) return error;
  return new NotesError("IO_ERROR", error?.message || String(error));
}

export function assert(condition, code, message, details) {
  if (!condition) throw new NotesError(code, message, details);
}
