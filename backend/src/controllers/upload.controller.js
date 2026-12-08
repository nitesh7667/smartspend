import {
  getBatchDetails,
  getBatchFiles,
  listImportBatches,
  registerUploadedFiles,
} from "../services/upload.service.js";
import { AppError } from "../utils/AppError.js";

export async function handleUploadFiles(req, res) {
  const result = await registerUploadedFiles(req.files, {
    label: req.body?.label,
    statementType: req.body?.statementType,
    userId: req.user.id,
  });

  if (result.allDuplicates) {
    return res.status(409).json({
      success: false,
      code: "DUPLICATE_FILE",
      message: "All uploaded files are duplicates of previously registered statements.",
      data: {
        batchId: null,
        registeredCount: result.registeredCount,
        duplicateCount: result.duplicateCount,
        files: result.files,
      },
    });
  }

  return res.status(201).json({
    success: true,
    message:
      result.duplicateCount > 0
        ? "Upload processed with some duplicate files skipped."
        : "Files uploaded and registered successfully.",
    data: {
      batchId: result.batch.id,
      batch: result.batch,
      registeredCount: result.registeredCount,
      duplicateCount: result.duplicateCount,
      files: result.files,
    },
  });
}

export async function handleMissingBatchId(_req, _res) {
  throw new AppError(400, "MISSING_BATCH_ID", "A valid batchId parameter is required.");
}

export async function handleGetBatchDetails(req, res) {
  const batch = await getBatchDetails(req.params.batchId, req.user.id);
  return res.status(200).json({
    success: true,
    data: batch,
  });
}

export async function handleGetBatchFiles(req, res) {
  const filesData = await getBatchFiles(req.params.batchId, req.user.id);
  return res.status(200).json({
    success: true,
    data: filesData,
  });
}

export async function handleListBatches(req, res) {
  const result = await listImportBatches({
    ...(req.validatedQuery || {}),
    userId: req.user.id,
  });
  return res.status(200).json({
    success: true,
    data: result,
  });
}
