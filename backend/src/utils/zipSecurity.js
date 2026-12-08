import yauzl from "yauzl";
import { AppError } from "./AppError.js";

/**
 * Inspects an XLSX archive's ZIP Central Directory using yauzl without
 * decompressing entries or extracting anything to disk.
 *
 * Limits prevent ZIP-bomb DoS (e.g., gigabyte XML expansion or entry floods)
 * before SheetJS allocates memory to parse XML parts.
 *
 * @param {string} filePath
 * @param {{
 *   maxUncompressedBytes: number,
 *   maxZipEntries: number,
 *   maxCompressionRatio: number,
 *   compressionRatioMinBytes: number,
 * }} limits
 */
export async function inspectXlsxZipArchive(filePath, limits) {
  let zipfile;
  try {
    zipfile = await yauzl.openPromise(filePath, {
      validateEntrySizes: true,
    });
  } catch (err) {
    throw new AppError(
      422,
      "MALFORMED_WORKBOOK",
      `Invalid or malformed XLSX ZIP archive: ${err?.message || "ZIP read failed"}`
    );
  }

  try {
    // Reject immediately if End-of-Central-Directory already declares too many entries
    if (zipfile.entryCount > limits.maxZipEntries) {
      throw new AppError(
        422,
        "ZIP_ENTRY_LIMIT_EXCEEDED",
        `XLSX archive declares ${zipfile.entryCount} entries, exceeding maximum allowed ${limits.maxZipEntries}.`
      );
    }

    let seenEntries = 0;
    let totalUncompressedBytes = 0;

    for await (const entry of zipfile.eachEntry()) {
      seenEntries += 1;
      if (seenEntries > limits.maxZipEntries) {
        throw new AppError(
          422,
          "ZIP_ENTRY_LIMIT_EXCEEDED",
          `XLSX archive contains more than ${limits.maxZipEntries} entries.`
        );
      }

      const uncompressed = Number(entry.uncompressedSize) || 0;
      const compressed = Number(entry.compressedSize) || 0;

      if (uncompressed < 0 || compressed < 0) {
        throw new AppError(422, "MALFORMED_WORKBOOK", "XLSX ZIP entry has invalid negative size.");
      }

      totalUncompressedBytes += uncompressed;
      if (totalUncompressedBytes > limits.maxUncompressedBytes) {
        throw new AppError(
          422,
          "ZIP_BOMB_DETECTED",
          `XLSX archive uncompressed size exceeds maximum allowed ${Math.round(
            limits.maxUncompressedBytes / (1024 * 1024)
          )} MB.`
        );
      }

      // Check compression ratio only on larger entries to avoid false positives on tiny XML boilerplate
      if (uncompressed > limits.compressionRatioMinBytes) {
        const ratio = compressed === 0 ? Infinity : uncompressed / compressed;
        if (ratio > limits.maxCompressionRatio) {
          throw new AppError(
            422,
            "ZIP_BOMB_DETECTED",
            `XLSX entry '${entry.fileName}' exceeds maximum compression ratio (${limits.maxCompressionRatio}:1).`
          );
        }
      }
    }

    return {
      entryCount: seenEntries,
      totalUncompressedBytes,
    };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(
      422,
      "MALFORMED_WORKBOOK",
      `Malformed XLSX ZIP central directory: ${err?.message || "corrupt entry"}`
    );
  } finally {
    try {
      zipfile.close();
    } catch {
      // Ignore close errors after failure
    }
  }
}

export default inspectXlsxZipArchive;
