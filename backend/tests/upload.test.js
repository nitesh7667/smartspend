import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import request from "supertest";
import app from "../src/app.js";
import prisma, { disconnectDatabase } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import {
  cleanupTestUser,
  createLazyAuthClient,
  registerTestUser,
} from "./helpers/testAuth.js";

const runTag = crypto.randomUUID();
const createdBatchIds = new Set();
const createdFilesOnDisk = new Set();
let suiteAuth;
const api = createLazyAuthClient(app, () => suiteAuth?.accessToken);

function buildSyntheticCsv(suffix = "1") {
  return Buffer.from(
    `Date,Description,Withdrawal,Deposit\n2026-12-01,SYNTHETIC COFFEE ${runTag}-${suffix},250.00,\n`,
    "utf8"
  );
}

function buildSyntheticXls(suffix = "1") {
  // OLE2 Compound File magic header + synthetic marker bytes
  const header = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const body = Buffer.from(`SYNTHETIC_XLS_${runTag}_${suffix}`, "utf8");
  return Buffer.concat([header, body]);
}

function buildSyntheticXlsx(suffix = "1") {
  // PK ZIP (OOXML) magic header + synthetic marker bytes
  const header = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const body = Buffer.from(`SYNTHETIC_XLSX_${runTag}_${suffix}`, "utf8");
  return Buffer.concat([header, body]);
}

function buildSyntheticPdf(suffix = "1") {
  return Buffer.from(
    `%PDF-1.4\n% Synthetic test statement ${runTag}-${suffix}\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n`,
    "ascii"
  );
}

function trackRegisteredUpload(responseBody) {
  if (responseBody?.data?.batchId) {
    createdBatchIds.add(responseBody.data.batchId);
  }
  for (const item of responseBody?.data?.files || []) {
    if (item.status === "registered" && item.statement?.storedFileName) {
      createdFilesOnDisk.add(path.join(env.uploadDir, item.statement.storedFileName));
    }
  }
}

async function listUploadDirFiles() {
  try {
    return await fsp.readdir(env.uploadDir);
  } catch {
    return [];
  }
}

describe("Phase 3 — File Upload APIs (/api/uploads)", () => {
  before(async () => {
    await fsp.mkdir(env.uploadDir, { recursive: true });
    suiteAuth = await registerTestUser("upload");
  });

  after(async () => {
    // Clean up only records and files created by this test run
    if (createdBatchIds.size > 0) {
      await prisma.importBatch.deleteMany({
        where: { id: { in: [...createdBatchIds] } },
      });
    }
    await cleanupTestUser(suiteAuth?.userId);
    for (const filePath of createdFilesOnDisk) {
      try {
        await fsp.unlink(filePath);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
    await disconnectDatabase();
  });

  it("uploads a valid CSV statement and registers ImportBatch + Statement", async () => {
    const res = await api
      .post("/api/uploads")
      .field("label", "CSV Test Batch")
      .field("statementType", "BANK_STATEMENT")
      .attach("files", buildSyntheticCsv("csv1"), {
        filename: "axis_statement.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.ok(res.body.data.batchId);
    assert.equal(res.body.data.registeredCount, 1);
    assert.equal(res.body.data.duplicateCount, 0);
    assert.equal(res.body.data.files[0].status, "registered");
    assert.equal(res.body.data.files[0].statement.fileFormat, "CSV");
    assert.equal(res.body.data.files[0].statement.statementType, "BANK_STATEMENT");
    assert.equal(res.body.data.files[0].statement.originalFileName, "axis_statement.csv");
    assert.equal(res.body.data.files[0].statement.storedFilePath, undefined);
    assert.ok(fs.existsSync(path.join(env.uploadDir, res.body.data.files[0].statement.storedFileName)));

    trackRegisteredUpload(res.body);
  });

  it("uploads a valid XLS statement", async () => {
    const res = await api
      .post("/api/uploads")
      .attach("files", buildSyntheticXls("xls1"), {
        filename: "icici_legacy.xls",
        contentType: "application/vnd.ms-excel",
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.files[0].statement.fileFormat, "XLS");
    trackRegisteredUpload(res.body);
  });

  it("uploads a valid XLSX statement", async () => {
    const res = await api
      .post("/api/uploads")
      .attach("files", buildSyntheticXlsx("xlsx1"), {
        filename: "icici_modern.xlsx",
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.files[0].statement.fileFormat, "XLSX");
    trackRegisteredUpload(res.body);
  });

  it("uploads a valid PDF statement", async () => {
    const res = await api
      .post("/api/uploads")
      .attach("files", buildSyntheticPdf("pdf1"), {
        filename: "hdfc_statement.pdf",
        contentType: "application/pdf",
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.files[0].statement.fileFormat, "PDF");
    trackRegisteredUpload(res.body);
  });

  it("supports multiple files in one request and retrieves batch + file metadata", async () => {
    const res = await api
      .post("/api/uploads")
      .field("label", "Multi Upload")
      .attach("files", buildSyntheticCsv("multi-a"), {
        filename: "bank_a.csv",
        contentType: "text/csv",
      })
      .attach("files", buildSyntheticPdf("multi-b"), {
        filename: "card_b.pdf",
        contentType: "application/pdf",
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.registeredCount, 2);
    assert.equal(res.body.data.batch.totalFiles, 2);
    trackRegisteredUpload(res.body);

    const batchId = res.body.data.batchId;

    const batchRes = await api.get(`/api/uploads/${batchId}`);
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.body.data.id, batchId);
    assert.equal(batchRes.body.data.statements.length, 2);

    const filesRes = await api.get(`/api/uploads/${batchId}/files`);
    assert.equal(filesRes.status, 200);
    assert.equal(filesRes.body.data.batchId, batchId);
    assert.equal(filesRes.body.data.files.length, 2);
  });

  it("detects duplicate file upload across requests by SHA-256 content and cleans up temp file", async () => {
    const sharedContent = buildSyntheticCsv("dup-across");

    const firstRes = await api
      .post("/api/uploads")
      .attach("files", sharedContent, {
        filename: "original_name.csv",
        contentType: "text/csv",
      });
    assert.equal(firstRes.status, 201);
    trackRegisteredUpload(firstRes.body);

    const filesBeforeDup = new Set(await listUploadDirFiles());

    const dupRes = await api
      .post("/api/uploads")
      .attach("files", sharedContent, {
        filename: "renamed_copy.csv",
        contentType: "text/csv",
      });

    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.body.success, false);
    assert.equal(dupRes.body.code, "DUPLICATE_FILE");
    assert.equal(dupRes.body.data.registeredCount, 0);
    assert.equal(dupRes.body.data.duplicateCount, 1);
    assert.equal(dupRes.body.data.files[0].status, "duplicate");
    assert.equal(
      dupRes.body.data.files[0].existingStatementId,
      firstRes.body.data.files[0].statement.id
    );

    const filesAfterDup = await listUploadDirFiles();
    assert.deepEqual(new Set(filesAfterDup), filesBeforeDup);
  });

  it("handles duplicate files within the same multi-file request", async () => {
    const sameBuffer = buildSyntheticCsv("same-req-dup");
    const filesBefore = new Set(await listUploadDirFiles());

    const res = await api
      .post("/api/uploads")
      .attach("files", sameBuffer, {
        filename: "first_copy.csv",
        contentType: "text/csv",
      })
      .attach("files", sameBuffer, {
        filename: "second_copy.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.registeredCount, 1);
    assert.equal(res.body.data.duplicateCount, 1);
    assert.equal(res.body.data.batch.totalFiles, 1);
    assert.equal(res.body.data.files[0].status, "registered");
    assert.equal(res.body.data.files[1].status, "duplicate");
    assert.equal(res.body.data.files[1].duplicateSource, "same_request");

    trackRegisteredUpload(res.body);

    const filesAfter = await listUploadDirFiles();
    const addedFiles = filesAfter.filter((name) => !filesBefore.has(name));
    assert.equal(addedFiles.length, 1);
  });

  it("rejects unsupported file extensions and leaves no temp files", async () => {
    const filesBefore = new Set(await listUploadDirFiles());

    const res = await api
      .post("/api/uploads")
      .attach("files", Buffer.from("plain text"), {
        filename: "notes.txt",
        contentType: "text/plain",
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "UNSUPPORTED_FILE_EXTENSION");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("rejects invalid MIME types for supported extensions", async () => {
    const filesBefore = new Set(await listUploadDirFiles());

    const res = await api
      .post("/api/uploads")
      .attach("files", buildSyntheticPdf("bad-mime"), {
        filename: "statement.pdf",
        contentType: "image/png",
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "INVALID_MIME_TYPE");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("rejects spoofed file signatures and cleans up all temp files", async () => {
    const filesBefore = new Set(await listUploadDirFiles());

    const res = await api
      .post("/api/uploads")
      .attach("files", buildSyntheticCsv("good-before-bad"), {
        filename: "good.csv",
        contentType: "text/csv",
      })
      .attach("files", Buffer.from("NOT_A_REAL_PDF_FILE"), {
        filename: "fake.pdf",
        contentType: "application/pdf",
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "INVALID_FILE_SIGNATURE");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("rejects empty upload (no files provided)", async () => {
    const res = await api.post("/api/uploads");

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "NO_FILES_UPLOADED");
  });

  it("rejects file exceeding configured size limit and cleans up partial files", async () => {
    const filesBefore = new Set(await listUploadDirFiles());
    const oversizedBuffer = Buffer.alloc(env.maxFileSizeBytes + 1024, 0x41); // > 10 MB

    const res = await api
      .post("/api/uploads")
      .attach("files", oversizedBuffer, {
        filename: "huge_statement.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, "FILE_SIZE_EXCEEDED");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("handles missing, malformed, and unknown batch IDs properly", async () => {
    const missingRes = await api.get("/api/uploads");
    assert.equal(missingRes.status, 400);
    assert.equal(missingRes.body.error.code, "MISSING_BATCH_ID");

    const invalidRes = await api.get("/api/uploads/not-a-uuid");
    assert.equal(invalidRes.status, 400);
    assert.equal(invalidRes.body.error.code, "VALIDATION_ERROR");

    const notFoundRes = await api.get(`/api/uploads/${crypto.randomUUID()}`);
    assert.equal(notFoundRes.status, 404);
    assert.equal(notFoundRes.body.error.code, "BATCH_NOT_FOUND");
  });

  it("preserves Phase 2 GET /api/health endpoint", async () => {
    const res = await api.get("/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.database.status, "connected");
  });

  it("rejects zero-byte files and cleans up temp files", async () => {
    const filesBefore = new Set(await listUploadDirFiles());

    const res = await api
      .post("/api/uploads")
      .attach("files", Buffer.alloc(0), {
        filename: "empty.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "INVALID_FILE_SIGNATURE");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("rejects requests exceeding max file count and cleans up partial files", async () => {
    const filesBefore = new Set(await listUploadDirFiles());
    let reqBuilder = api.post("/api/uploads");

    for (let i = 0; i < env.maxFilesPerRequest + 1; i += 1) {
      reqBuilder = reqBuilder.attach("files", buildSyntheticCsv(`too-many-${i}`), {
        filename: `stmt_${i}.csv`,
        contentType: "text/csv",
      });
    }

    const res = await reqBuilder;
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "TOO_MANY_FILES");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("handles concurrent duplicate uploads safely via unique constraint", async () => {
    const sharedBuffer = buildSyntheticCsv("concurrent-dup");
    const filesBefore = new Set(await listUploadDirFiles());

    const [res1, res2] = await Promise.all([
      api
        .post("/api/uploads")
        .attach("files", sharedBuffer, {
          filename: "concurrent_a.csv",
          contentType: "text/csv",
        }),
      api
        .post("/api/uploads")
        .attach("files", sharedBuffer, {
          filename: "concurrent_b.csv",
          contentType: "text/csv",
        }),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);

    const winner = res1.status === 201 ? res1 : res2;
    trackRegisteredUpload(winner.body);

    const filesAfter = await listUploadDirFiles();
    const addedFiles = filesAfter.filter((name) => !filesBefore.has(name));
    assert.equal(addedFiles.length, 1);
  });

  it("rejects valid CSV with invalid statementType and deletes uploaded file", async () => {
    const filesBefore = new Set(await listUploadDirFiles());

    const res = await api
      .post("/api/uploads")
      .field("statementType", "INVALID_STATEMENT_TYPE")
      .attach("files", buildSyntheticCsv("bad-stmt-type"), {
        filename: "valid_but_bad_meta.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, "VALIDATION_ERROR");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("rejects valid CSV with oversized label and deletes uploaded file", async () => {
    const filesBefore = new Set(await listUploadDirFiles());

    const res = await api
      .post("/api/uploads")
      .field("label", "X".repeat(121))
      .attach("files", buildSyntheticCsv("oversized-label"), {
        filename: "valid_but_long_label.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, "VALIDATION_ERROR");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("accepts a valid UTF-8 CSV (with BOM and multibyte char crossing 4096-byte boundary)", async () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const header = Buffer.from("Date,Description,Amount\n", "utf8");
    const padLen = 4095 - (bom.length + header.length);
    const paddingRow = Buffer.from(`2026-12-01,${"A".repeat(padLen - 15)},10\n`, "utf8");
    // Place 3-byte UTF-8 '₹' (E2 82 B9) right at byte offset 4095 so it crosses 4096
    const boundaryPrefix = Buffer.concat([bom, header, paddingRow]);
    assert.equal(boundaryPrefix.length, 4095);
    const tail = Buffer.from(`₹500,${runTag}\n`, "utf8");
    const boundaryCsv = Buffer.concat([boundaryPrefix, tail]);

    const res = await api
      .post("/api/uploads")
      .attach("files", boundaryCsv, {
        filename: "utf8_boundary.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.files[0].statement.fileFormat, "CSV");
    trackRegisteredUpload(res.body);
  });

  it("rejects CSV containing invalid UTF-8 byte sequences and cleans up temp file", async () => {
    const filesBefore = new Set(await listUploadDirFiles());
    const invalidUtf8Csv = Buffer.concat([
      Buffer.from("Date,Description,Amount\n2026-12-01,", "utf8"),
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from(",100.00\n", "utf8"),
    ]);

    const res = await api
      .post("/api/uploads")
      .attach("files", invalidUtf8Csv, {
        filename: "invalid_utf8.csv",
        contentType: "text/csv",
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "INVALID_FILE_SIGNATURE");
    assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
  });

  it("cleans up uploaded files safely when database registration fails", async () => {
    const filesBefore = new Set(await listUploadDirFiles());
    const originalTransaction = prisma.$transaction.bind(prisma);

    prisma.$transaction = async () => {
      throw new Error("Simulated PostgreSQL failure");
    };

    try {
      const res = await api
        .post("/api/uploads")
        .attach("files", buildSyntheticCsv("db-fail"), {
          filename: "db_failure_test.csv",
          contentType: "text/csv",
        });

      assert.equal(res.status, 500);
      assert.equal(res.body.success, false);
      assert.equal(res.body.error.code, "INTERNAL_SERVER_ERROR");
      assert.equal(res.body.error.stack, undefined);
      assert.deepEqual(new Set(await listUploadDirFiles()), filesBefore);
    } finally {
      prisma.$transaction = originalTransaction;
    }
  });
});
