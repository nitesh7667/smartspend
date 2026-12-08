import fs from "node:fs";
import path from "node:path";
import multer from "multer";
import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";
import {
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES_BY_EXT,
  EXTENSION_TO_FORMAT,
  cleanupFiles,
  generateSafeStoredFilename,
  hasUnsafeFilename,
} from "../utils/fileSecurity.js";

// Ensure upload directory exists at startup
fs.mkdirSync(env.uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, env.uploadDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, generateSafeStoredFilename(ext));
  },
});

function fileFilter(_req, file, cb) {
  if (hasUnsafeFilename(file.originalname)) {
    return cb(
      new AppError(400, "UNSAFE_FILENAME", "Uploaded filename contains invalid path characters.")
    );
  }

  const ext = path.extname(file.originalname).toLowerCase();
  if (!ext || !EXTENSION_TO_FORMAT[ext]) {
    return cb(
      new AppError(
        400,
        "UNSUPPORTED_FILE_EXTENSION",
        `Unsupported file extension '${ext || "(none)"}'. Allowed extensions: ${ALLOWED_EXTENSIONS.join(", ")}.`
      )
    );
  }

  const normalizedMime = (file.mimetype || "").toLowerCase().split(";")[0].trim();
  const allowedMimes = ALLOWED_MIME_TYPES_BY_EXT[ext] || [];
  if (!allowedMimes.includes(normalizedMime)) {
    return cb(
      new AppError(
        400,
        "INVALID_MIME_TYPE",
        `Invalid MIME type '${file.mimetype || "unknown"}' for ${ext} file.`
      )
    );
  }

  return cb(null, true);
}

const multerUpload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: env.maxFileSizeBytes,
    files: env.maxFilesPerRequest,
  },
});

/**
 * Wraps Multer multi-file upload to guarantee cleanup of any partial temp files
 * written before an error occurred mid-request (e.g., invalid 2nd file or size limit).
 */
export function uploadStatementFiles(req, res, next) {
  const middleware = multerUpload.array("files", env.maxFilesPerRequest);

  middleware(req, res, async (err) => {
    if (err) {
      const partialPaths = Array.isArray(req.files) ? req.files.map((f) => f.path) : [];
      if (partialPaths.length > 0) {
        await cleanupFiles(partialPaths);
      }
      return next(err);
    }
    return next();
  });
}

export default uploadStatementFiles;
