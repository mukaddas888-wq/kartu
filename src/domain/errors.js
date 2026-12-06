export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const bad = (code, msg) => new HttpError(400, code, msg);
export const unprocessable = (code, msg) => new HttpError(422, code, msg);
