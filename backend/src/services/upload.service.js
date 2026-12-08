import path from "node:path";
import prisma from "../config/db.js";
import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";
import { assertTenantUserId } from "../utils/tenantScope.js";
import {
  EXTENSION_TO_FORMAT,
  cleanupFiles,
  computeFileSha256,
  sanitizeOriginalFilename,
  validateFileSignature,
} from "../utils/fileSecurity.js";

/**
 * Converts a Statement database record into safe public metadata
 * without leaking internal filesystem paths.
 */
export function formatStatementMetadata(statement) {
  return {
    id: statement.id,
    importBatchId: statement.importBatchId,
    accountId: statement.accountId,
    originalFileName: statement.originalFileName,
    storedFileName: path.basename(statement.storedFilePath),
    fileHash: statement.fileHash,
    fileSizeBytes: statement.fileSizeBytes,
    mimeType: statement.mimeType,
    fileFormat: statement.fileFormat,
    statementType: statement.statementType,
    status: statement.status,
    totalRows: statement.totalRows,
    parsedRows: statement.parsedRows,
    skippedRows: statement.skippedRows,
    errorRows: statement.errorRows,
    createdAt: statement.createdAt,
  };
}

/**
 * Validates file signatures, computes SHA-256 hashes, detects duplicates
 * (both across the database and within the same upload request), and
 * registers new statements atomically inside a PostgreSQL transaction.
 */
export async function registerUploadedFiles(files, options = {}) {
  const userId = assertTenantUserId(options.userId);
  if (!Array.isArray(files) || files.length === 0) {
    throw new AppError(400, "NO_FILES_UPLOADED", "At least one statement file must be uploaded.");
  }

  const allDiskPaths = files.map((file) => file.path);
  const inspectedFiles = [];

  // 1. Validate file signatures and compute SHA-256 content hashes
  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const ext = path.extname(file.originalname).toLowerCase();
      const fileFormat = EXTENSION_TO_FORMAT[ext];
      const originalFileName = sanitizeOriginalFilename(file.originalname);

      const sigResult = await validateFileSignature(file.path, fileFormat);
      if (!sigResult.valid) {
        await cleanupFiles(allDiskPaths);
        throw new AppError(400, "INVALID_FILE_SIGNATURE", sigResult.reason, {
          fileName: originalFileName,
          fileFormat,
        });
      }

      const fileHash = await computeFileSha256(file.path);
      const storedFileName = path.basename(file.path);

      inspectedFiles.push({
        index,
        diskPath: file.path,
        relativeStoredPath: `${env.uploadRelativeDir}/${storedFileName}`,
        storedFileName,
        originalFileName,
        size: file.size,
        mimetype: file.mimetype,
        fileFormat,
        fileHash,
      });
    }
  } catch (error) {
    await cleanupFiles(allDiskPaths);
    throw error;
  }

  // 2. Check existing Statement hashes in PostgreSQL + duplicates within this request
  const uniqueHashes = [...new Set(inspectedFiles.map((f) => f.fileHash))];
  let existingStatements = [];
  try {
    existingStatements = await prisma.statement.findMany({
      where: { userId, fileHash: { in: uniqueHashes } },
      select: {
        id: true,
        importBatchId: true,
        originalFileName: true,
        fileHash: true,
        fileFormat: true,
      },
    });
  } catch (error) {
    await cleanupFiles(allDiskPaths);
    throw error;
  }

  const existingByHash = new Map(existingStatements.map((stmt) => [stmt.fileHash, stmt]));
  const firstSeenInRequestByHash = new Map();

  const filesToRegister = [];
  const duplicateFiles = [];
  const duplicateDiskPaths = [];

  for (const item of inspectedFiles) {
    const existingInDb = existingByHash.get(item.fileHash);
    if (existingInDb) {
      duplicateDiskPaths.push(item.diskPath);
      duplicateFiles.push({
        index: item.index,
        status: "duplicate",
        duplicateSource: "database",
        originalFileName: item.originalFileName,
        fileHash: item.fileHash,
        fileFormat: item.fileFormat,
        existingStatementId: existingInDb.id,
        existingBatchId: existingInDb.importBatchId,
        existingFileName: existingInDb.originalFileName,
        message: "Duplicate file detected; an identical file is already registered.",
      });
      continue;
    }

    const firstInRequest = firstSeenInRequestByHash.get(item.fileHash);
    if (firstInRequest) {
      duplicateDiskPaths.push(item.diskPath);
      duplicateFiles.push({
        index: item.index,
        status: "duplicate",
        duplicateSource: "same_request",
        originalFileName: item.originalFileName,
        fileHash: item.fileHash,
        fileFormat: item.fileFormat,
        duplicateOfFileName: firstInRequest.originalFileName,
        message: "Duplicate file within the same upload request; skipped.",
      });
      continue;
    }

    firstSeenInRequestByHash.set(item.fileHash, item);
    filesToRegister.push(item);
  }

  // Remove temp files for duplicates immediately
  if (duplicateDiskPaths.length > 0) {
    await cleanupFiles(duplicateDiskPaths);
  }

  // If every uploaded file was already in the database, return duplicate summary without creating an empty batch
  if (filesToRegister.length === 0) {
    return {
      allDuplicates: true,
      batch: null,
      registeredCount: 0,
      duplicateCount: duplicateFiles.length,
      files: duplicateFiles.sort((a, b) => a.index - b.index).map(({ index: _i, ...rest }) => rest),
    };
  }

  // 3. Register new ImportBatch and Statements inside a transaction
  const registeredDiskPaths = filesToRegister.map((f) => f.diskPath);
  let createdBatch;
  let createdStatements;

  try {
    const txResult = await prisma.$transaction(async (tx) => {
      const batch = await tx.importBatch.create({
        data: {
          userId,
          label: options.label || null,
          status: "PENDING",
          totalFiles: filesToRegister.length,
          processedFiles: 0,
          totalRows: 0,
          validRows: 0,
          errorRows: 0,
        },
      });

      const statements = [];
      for (const item of filesToRegister) {
        const statement = await tx.statement.create({
          data: {
            userId,
            importBatchId: batch.id,
            originalFileName: item.originalFileName,
            storedFilePath: item.relativeStoredPath,
            fileHash: item.fileHash,
            fileSizeBytes: item.size,
            mimeType: item.mimetype,
            fileFormat: item.fileFormat,
            statementType: options.statementType || "UNKNOWN",
            status: "PENDING",
            totalRows: 0,
            parsedRows: 0,
            skippedRows: 0,
            errorRows: 0,
          },
        });
        statements.push({ item, statement });
      }

      return { batch, statements };
    });

    createdBatch = txResult.batch;
    createdStatements = txResult.statements;
  } catch (error) {
    // Clean up newly uploaded files so failed DB transactions never leave orphans
    await cleanupFiles(registeredDiskPaths);

    // Concurrent upload race: another request inserted the same fileHash milliseconds earlier
    if (error?.code === "P2002") {
      const winningRows = await prisma.statement.findMany({
        where: { userId, fileHash: { in: filesToRegister.map((f) => f.fileHash) } },
        select: { id: true, importBatchId: true, originalFileName: true, fileHash: true },
      });
      throw new AppError(
        409,
        "DUPLICATE_FILE",
        "Duplicate file detected during concurrent upload.",
        {
          existingStatements: winningRows.map((row) => ({
            existingStatementId: row.id,
            existingBatchId: row.importBatchId,
            existingFileName: row.originalFileName,
            fileHash: row.fileHash,
          })),
        }
      );
    }

    throw error;
  }

  // Map created statement IDs back onto registered & same-request duplicate results
  const registeredByHash = new Map();
  const registeredResults = createdStatements.map(({ item, statement }) => {
    const formatted = formatStatementMetadata(statement);
    registeredByHash.set(item.fileHash, formatted);
    return {
      index: item.index,
      status: "registered",
      statement: formatted,
    };
  });

  const enrichedDuplicates = duplicateFiles.map((dup) => {
    if (dup.duplicateSource === "same_request") {
      const primary = registeredByHash.get(dup.fileHash);
      return {
        ...dup,
        existingStatementId: primary?.id || null,
        existingBatchId: createdBatch.id,
      };
    }
    return dup;
  });

  const orderedResults = [...registeredResults, ...enrichedDuplicates]
    .sort((a, b) => a.index - b.index)
    .map(({ index: _i, ...rest }) => rest);

  return {
    allDuplicates: false,
    batch: {
      id: createdBatch.id,
      label: createdBatch.label,
      status: createdBatch.status,
      totalFiles: createdBatch.totalFiles,
      processedFiles: createdBatch.processedFiles,
      totalRows: createdBatch.totalRows,
      validRows: createdBatch.validRows,
      errorRows: createdBatch.errorRows,
      createdAt: createdBatch.createdAt,
    },
    registeredCount: registeredResults.length,
    duplicateCount: enrichedDuplicates.length,
    files: orderedResults,
  };
}

/**
 * Fetches an ImportBatch and its registered Statement metadata.
 * @param {string} batchId
 */
export async function getBatchDetails(batchId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const batch = await prisma.importBatch.findFirst({
    where: { id: batchId, userId: tenantUserId },
    include: {
      statements: {
        where: { userId: tenantUserId },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (!batch) {
    throw new AppError(404, "BATCH_NOT_FOUND", "Import batch not found.");
  }

  return {
    id: batch.id,
    label: batch.label,
    status: batch.status,
    totalFiles: batch.totalFiles,
    processedFiles: batch.processedFiles,
    totalRows: batch.totalRows,
    validRows: batch.validRows,
    errorRows: batch.errorRows,
    startedAt: batch.startedAt,
    completedAt: batch.completedAt,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    statements: batch.statements.map(formatStatementMetadata),
  };
}

/**
 * Fetches registered file metadata for a given ImportBatch.
 * @param {string} batchId
 */
export async function getBatchFiles(batchId, userId) {
  const tenantUserId = assertTenantUserId(userId);
  const batch = await prisma.importBatch.findFirst({
    where: { id: batchId, userId: tenantUserId },
    select: {
      id: true,
      status: true,
      totalFiles: true,
      statements: {
        where: { userId: tenantUserId },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (!batch) {
    throw new AppError(404, "BATCH_NOT_FOUND", "Import batch not found.");
  }

  return {
    batchId: batch.id,
    batchStatus: batch.status,
    totalFiles: batch.totalFiles,
    files: batch.statements.map(formatStatementMetadata),
  };
}

/**
 * Lists uploaded ImportBatches with associated Statements & Account metadata (paginated).
 */
export async function listImportBatches({ status, page = 1, limit = 20, userId } = {}) {
  const tenantUserId = assertTenantUserId(userId);
  const where = {
    userId: tenantUserId,
    ...(status ? { status } : {}),
  };
  const skip = (page - 1) * limit;

  const [total, batches] = await Promise.all([
    prisma.importBatch.count({ where }),
    prisma.importBatch.findMany({
      where,
      include: {
        statements: {
          where: { userId: tenantUserId },
          include: {
            account: {
              select: {
                id: true,
                name: true,
                accountType: true,
                maskedIdentifier: true,
                currency: true,
              },
            },
          },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
  ]);

  return {
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
    batches: batches.map((batch) => ({
      id: batch.id,
      label: batch.label,
      status: batch.status,
      totalFiles: batch.totalFiles,
      processedFiles: batch.processedFiles,
      totalRows: batch.totalRows,
      validRows: batch.validRows,
      errorRows: batch.errorRows,
      startedAt: batch.startedAt,
      completedAt: batch.completedAt,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      statements: batch.statements.map((s) => ({
        ...formatStatementMetadata(s),
        detectedProfile: s.detectedProfile,
        processedAt: s.processedAt,
        account: s.account || null,
      })),
    })),
  };
}
