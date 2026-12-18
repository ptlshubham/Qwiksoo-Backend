import type { RequestHandler } from "express";
import multer from "multer";
import { ValidationError } from "../utils/api-errors";

/**
 * One file from multipart/form-data into req.file, in memory only and at most maxBytes (SECURITY_RULES.md §12).
 * The file's type is checked from its bytes later, by uploadFile() in storage.service.ts.
 * Put it after the guard and the rate limiter.
 */
export function singleFile(field: string, maxBytes: number): RequestHandler {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1, fields: 5 } }).single(field);
  return (req, res, next) => {
    upload(req, res, (error: unknown) => {
      if (!error) return next();
      if (error instanceof multer.MulterError) {
        const message = error.code === "LIMIT_FILE_SIZE" ? `The file is too big. The limit is ${Math.floor(maxBytes / 1024 / 1024)} MB.` : `Upload one file, as "${field}".`;
        return next(new ValidationError(message, field));
      }
      next(error);
    });
  };
}
