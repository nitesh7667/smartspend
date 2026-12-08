import fsp from "node:fs/promises";
import { parse as parseCsvSync } from "csv-parse/sync";
import { AppError } from "../utils/AppError.js";
import { BaseStatementParser, buildExtractionResult } from "./base.parser.js";
import {
  containsNulByte,
  detectHeaderRow,
  evaluateExtractedRow,
  sanitizePostgresNulBytes,
} from "./columnDetector.js";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Picks delimiter conservatively: comma by default, falling back to semicolon,
 * tab, or pipe only if the first non-empty lines contain no commas.
 */
function detectCsvDelimiter(csvText) {
  const sampleLines = csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 5);

  const sampleText = sampleLines.join("\n");
  if (sampleText.includes(",")) return ",";

  const candidates = [";", "\t", "|"];
  let bestDelim = ",";
  let bestCount = 0;

  for (const candidate of candidates) {
    const count = sampleText.split(candidate).length - 1;
    if (count > bestCount) {
      bestCount = count;
      bestDelim = candidate;
    }
  }

  return bestCount > 0 ? bestDelim : ",";
}

export class CsvStatementParser extends BaseStatementParser {
  constructor() {
    super("csv-parser", ["CSV"]);
  }

  async parse({ filePath, originalFileName, fileFormat = "CSV" }) {
    const fileBuffer = await fsp.readFile(filePath);
    if (fileBuffer.length === 0) {
      throw new AppError(422, "EMPTY_CSV", "CSV file is empty and contains no data.");
    }

    let text;
    try {
      text = utf8FatalDecoder.decode(fileBuffer);
    } catch {
      throw new AppError(422, "INVALID_CSV_ENCODING", "CSV file is not valid UTF-8 text.");
    }

    if (text.replace(/^\uFEFF/, "").trim().length === 0) {
      throw new AppError(422, "EMPTY_CSV", "CSV file contains only whitespace or BOM.");
    }

    const delimiter = detectCsvDelimiter(text);

    let parsedItems;
    try {
      parsedItems = parseCsvSync(text, {
        columns: false,
        bom: true,
        delimiter,
        relax_column_count: true,
        relax_quotes: false,
        skip_empty_lines: false,
        info: true,
        raw: true,
      });
    } catch (err) {
      throw new AppError(422, "MALFORMED_CSV", `Malformed CSV syntax: ${err.message}`, {
        csvErrorCode: err.code || "CSV_PARSE_ERROR",
        line: err.lines ?? null,
      });
    }

    if (!Array.isArray(parsedItems) || parsedItems.length === 0) {
      throw new AppError(422, "EMPTY_CSV", "CSV file contains no parseable records.");
    }

    const records = parsedItems.map((item) => item.record);
    const headerDetection = detectHeaderRow(records);

    if (!headerDetection.found) {
      throw new AppError(
        422,
        "UNRECOGNIZED_CSV_HEADERS",
        "Could not identify a valid transaction header row in this CSV file."
      );
    }

    const { headerIndex, headers, columnMapping } = headerDetection;
    const headerRecordNumber = parsedItems[headerIndex]?.info?.records ?? headerIndex + 1;

    const warnings = [];
    if (delimiter !== ",") {
      warnings.push({
        code: "NON_COMMA_DELIMITER_DETECTED",
        message: `Detected '${delimiter === "\t" ? "\\t" : delimiter}' delimiter instead of comma.`,
      });
    }

    const metadataLines = [];
    const extractedRows = [];

    for (let i = 0; i < parsedItems.length; i += 1) {
      const item = parsedItems[i];
      const record = item.record;
      const recordNumber = item.info?.records ?? i + 1;
      const rawText = (item.raw || "").replace(/\r?\n$/, "");
      const isBlank = record.every((cell) => String(cell ?? "").trim() === "");

      // Preserve pre-header metadata lines (bank name, account header, period, etc.)
      if (i < headerIndex) {
        if (isBlank) continue;

        const hasNul = record.some(containsNulByte) || containsNulByte(rawText);
        const metadataRow = {
          rowNumber: recordNumber,
          pageNumber: 1,
          sheetName: "",
          rawData: sanitizePostgresNulBytes({ _metadataCells: record }),
          rawText: sanitizePostgresNulBytes(rawText),
          parseStatus: hasNul ? "ERROR" : "SKIPPED_SUMMARY",
          validationIssues: [
            {
              code: "PRE_HEADER_METADATA",
              message: "Statement metadata row appearing before transaction header.",
            },
            ...(hasNul
              ? [
                  {
                    code: "INVALID_NUL_BYTE_CHARACTER",
                    severity: "error",
                    message:
                      "Row contained PostgreSQL-incompatible NUL (\\u0000) character(s); escaped safely for audit.",
                  },
                ]
              : []),
          ],
          rowClassification: "metadata",
        };
        metadataLines.push({ rowNumber: recordNumber, rawText: metadataRow.rawText });
        extractedRows.push(metadataRow);
        continue;
      }

      // Header row is captured in detectedHeaders/headerRowNumber
      if (i === headerIndex) {
        continue;
      }

      if (isBlank) {
        continue;
      }

      // Build immutable rawData keyed by detected header names
      let hasNulByte = containsNulByte(rawText);
      const rawData = {};
      for (let colIdx = 0; colIdx < headers.length; colIdx += 1) {
        const val = record[colIdx] ?? "";
        if (containsNulByte(val)) hasNulByte = true;
        rawData[headers[colIdx]] = val;
      }

      const extraColumnCount = Math.max(0, record.length - headers.length);
      if (extraColumnCount > 0) {
        const extraCols = record.slice(headers.length);
        if (extraCols.some(containsNulByte)) hasNulByte = true;
        rawData._extraColumns = extraCols;
      }

      const safeRawData = sanitizePostgresNulBytes(rawData);
      const safeRawText = sanitizePostgresNulBytes(rawText);
      const extraIssues = hasNulByte
        ? [
            {
              code: "INVALID_NUL_BYTE_CHARACTER",
              severity: "error",
              message:
                "Cell contained PostgreSQL-incompatible NUL (\\u0000) character(s); escaped safely for audit.",
            },
          ]
        : [];

      const evaluation = evaluateExtractedRow(
        safeRawData,
        columnMapping,
        extraColumnCount,
        extraIssues
      );

      if (evaluation.rowClassification === "summary") {
        metadataLines.push({ rowNumber: recordNumber, rawText: safeRawText });
      }

      extractedRows.push({
        rowNumber: recordNumber,
        pageNumber: 1,
        sheetName: "",
        rawData: safeRawData,
        rawText: safeRawText,
        parseStatus: hasNulByte ? "ERROR" : evaluation.parseStatus,
        validationIssues: evaluation.validationIssues,
        rowClassification: evaluation.rowClassification,
      });
    }

    const transactionRowCount = extractedRows.filter(
      (row) => row.rowClassification === "transaction"
    ).length;

    if (transactionRowCount === 0) {
      warnings.push({
        code: "NO_TRANSACTION_ROWS",
        message: "Header row was found, but the CSV contains no transaction rows.",
      });
    }

    const result = buildExtractionResult({
      parserName: this.name,
      fileFormat,
      sourceFileName: originalFileName,
      detectedHeaders: headers,
      columnMapping,
      headerRowNumber: headerRecordNumber,
      metadataLines,
      rows: extractedRows,
      warnings,
    });

    if (result.stats.errorRows > 0) {
      result.warnings.push({
        code: "ROW_VALIDATION_ERRORS",
        message: `${result.stats.errorRows} row(s) had missing or unrecognizable required transaction fields.`,
      });
    }
    if (result.stats.warningRows > 0) {
      result.warnings.push({
        code: "ROW_VALIDATION_WARNINGS",
        message: `${result.stats.warningRows} row(s) had missing optional fields or layout warnings.`,
      });
    }

    return result;
  }
}

export default CsvStatementParser;
