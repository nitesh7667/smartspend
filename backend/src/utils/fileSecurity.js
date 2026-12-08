import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const EXTENSION_TO_FORMAT = {
  ".csv": "CSV",
  ".xls": "XLS",
  ".xlsx": "XLSX",
  ".pdf": "PDF",
};

export const ALLOWED_EXTENSIONS = Object.keys(EXTENSION_TO_FORMAT);

export const ALLOWED_MIME_TYPES_BY_EXT = {
  ".csv": ["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel"],
  ".xls": [
    "application/vnd.ms-excel",
    "application/msexcel",
    "application/x-msexcel",
    "application/x-ms-excel",
  ],
  ".xlsx": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ".pdf": ["application/pdf"],
};

const OLE2_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PDF_SIGNATURE = Buffer.from("%PDF-", "ascii");
const MZ_SIGNATURE = Buffer.from([0x4d, 0x5a]); // PE/DOS executable
const ELF_SIGNATURE = Buffer.from([0x7f, 0x45, 0x4c, 0x46]); // ELF executable

/**
 * Checks whether an incoming original filename attempts path traversal or contains null bytes.
 * @param {string} originalName
 * @returns {boolean}
 */
export function hasUnsafeFilename(originalName) {
  if (!originalName || typeof originalName !== "string") return true;
  if (originalName.includes("\0")) return true;
  if (originalName.includes("..") || originalName.includes("/") || originalName.includes("\\")) {
    return true;
  }
  return false;
}

/**
 * Normalizes a safe basename for metadata storage (never used as disk filename).
 * @param {string} originalName
 * @returns {string}
 */
export function sanitizeOriginalFilename(originalName) {
  const base = path.basename(originalName || "statement");
  return base.replace(/[\r\n\t\0]/g, "_").slice(0, 255);
}

/**
 * Generates a collision-resistant, server-controlled filename using UUIDv4.
 * @param {string} extension - Lowercase extension including leading dot (e.g. ".csv")
 * @returns {string}
 */
export function generateSafeStoredFilename(extension) {
  return `${Date.now()}-${crypto.randomUUID()}${extension}`;
}

const CSV_INSPECT_LIMIT = 4096;
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

function getUtf8SequenceLength(leadByte) {
  if (leadByte < 0x80) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 0; // Invalid lead byte
}

/**
 * Resolves a slice end index near CSV_INSPECT_LIMIT so a valid multibyte UTF-8
 * character straddling byte 4096 is completed (up to 3 extra bytes) rather than
 * split mid-character.
 */
function resolveUtf8BoundaryEnd(buffer, bytesRead) {
  if (bytesRead <= CSV_INSPECT_LIMIT) {
    return bytesRead;
  }

  let pos = CSV_INSPECT_LIMIT - 1;
  let continuations = 0;
  while (pos > 0 && continuations < 3 && (buffer[pos] & 0xc0) === 0x80) {
    pos -= 1;
    continuations += 1;
  }

  const seqLen = getUtf8SequenceLength(buffer[pos]);
  if (seqLen > 1 && pos + seqLen > CSV_INSPECT_LIMIT && pos + seqLen <= bytesRead) {
    return pos + seqLen;
  }

  return CSV_INSPECT_LIMIT;
}

/**
 * Validates file magic bytes / structure against the declared statement format.
 * Prevents spoofed MIME types or renamed binaries from passing upload checks.
 * @param {string} filePath
 * @param {"CSV"|"XLS"|"XLSX"|"PDF"} format
 * @returns {Promise<{ valid: boolean, reason?: string }>}
 */
export async function validateFileSignature(filePath, format) {
  const handle = await fsp.open(filePath, "r");
  try {
    // Allocate 4 extra bytes so a multibyte UTF-8 character crossing 4096 bytes can be completed
    const buffer = Buffer.alloc(CSV_INSPECT_LIMIT + 4);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0) {
      return { valid: false, reason: "Uploaded file is empty." };
    }

    const sample = buffer.subarray(0, Math.min(bytesRead, CSV_INSPECT_LIMIT));

    if (format === "PDF") {
      if (bytesRead < PDF_SIGNATURE.length || !sample.subarray(0, 5).equals(PDF_SIGNATURE)) {
        return { valid: false, reason: "File header does not match PDF signature (%PDF-)." };
      }
      return { valid: true };
    }

    if (format === "XLSX") {
      if (bytesRead < ZIP_SIGNATURE.length || !sample.subarray(0, 4).equals(ZIP_SIGNATURE)) {
        return { valid: false, reason: "File header does not match XLSX (OOXML/ZIP) signature." };
      }
      return { valid: true };
    }

    if (format === "XLS") {
      if (bytesRead < OLE2_SIGNATURE.length || !sample.subarray(0, 8).equals(OLE2_SIGNATURE)) {
        return { valid: false, reason: "File header does not match XLS (OLE2) signature." };
      }
      return { valid: true };
    }

    if (format === "CSV") {
      // Reject binary / executable / container signatures disguised as .csv
      if (
        sample.includes(0x00) ||
        sample.subarray(0, 2).equals(MZ_SIGNATURE) ||
        sample.subarray(0, 4).equals(ELF_SIGNATURE) ||
        sample.subarray(0, 5).equals(PDF_SIGNATURE) ||
        sample.subarray(0, 4).equals(ZIP_SIGNATURE) ||
        (bytesRead >= 8 && sample.subarray(0, 8).equals(OLE2_SIGNATURE))
      ) {
        return { valid: false, reason: "Binary or non-text content is not valid for a CSV file." };
      }

      const utf8End = resolveUtf8BoundaryEnd(buffer, bytesRead);
      let decoded;
      try {
        decoded = utf8FatalDecoder.decode(buffer.subarray(0, utf8End));
      } catch {
        return { valid: false, reason: "CSV file contains invalid UTF-8 binary sequences." };
      }

      if (decoded.replace(/^\uFEFF/, "").trim().length === 0) {
        return { valid: false, reason: "CSV file contains no readable data." };
      }
      return { valid: true };
    }

    return { valid: false, reason: `Unsupported format: ${format}` };
  } finally {
    await handle.close();
  }
}

/**
 * Computes the SHA-256 hex digest of a file on disk using streaming I/O.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/**
 * Safely deletes temporary or orphaned uploaded files without throwing on ENOENT.
 * @param {string[]} filePaths
 */
export async function cleanupFiles(filePaths = []) {
  await Promise.all(
    filePaths
      .filter(Boolean)
      .map(async (targetPath) => {
        try {
          await fsp.unlink(targetPath);
        } catch (err) {
          if (err?.code !== "ENOENT") {
            console.error(`Failed to remove file during cleanup: ${err.message}`);
          }
        }
      })
  );
}
