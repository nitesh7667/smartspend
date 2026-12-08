import fsp from "node:fs/promises";
import * as XLSX from "xlsx";
import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";
import { inspectXlsxZipArchive } from "../utils/zipSecurity.js";
import { BaseStatementParser, buildExtractionResult } from "./base.parser.js";
import {
  containsNulByte,
  detectHeaderRow,
  evaluateExtractedRow,
  sanitizePostgresNulBytes,
} from "./columnDetector.js";

const CELL_ADDRESS_REGEX = /^[A-Z]{1,3}\d+$/;
const MAX_MERGES_PER_SHEET = 5000;

/**
 * Formats an Excel date without shifting timezone unexpectedly when `cell.w` is absent.
 */
function formatFallbackDate(dateObj) {
  if (!(dateObj instanceof Date) || Number.isNaN(dateObj.getTime())) {
    return String(dateObj ?? "");
  }
  const yyyy = dateObj.getFullYear();
  const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
  const dd = String(dateObj.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Extracts display text, optional raw typed metadata, and uncached formula flags
 * from a SheetJS cell without ever executing Excel formulas.
 */
function readCellRepresentation(cell) {
  if (!cell || cell.t === "z") {
    if (cell?.f) {
      return {
        text: "",
        hasRawMeta: false,
        uncachedFormula: String(cell.f),
      };
    }
    return { text: "", hasRawMeta: false };
  }

  // Formula cell whose writer omitted a cached result value
  if (cell.f && (cell.v === undefined || cell.v === null) && cell.w === undefined) {
    return {
      text: "",
      hasRawMeta: false,
      uncachedFormula: String(cell.f),
    };
  }

  if (cell.t === "d") {
    const displayText = cell.w ? String(cell.w).trim() : formatFallbackDate(cell.v);
    return {
      text: displayText,
      hasRawMeta: true,
      rawMeta: {
        type: "date",
        rawValue: cell.v instanceof Date ? cell.v.toISOString() : String(cell.v ?? ""),
        format: cell.z || null,
      },
    };
  }

  if (cell.t === "n") {
    const displayText = cell.w !== undefined ? String(cell.w).trim() : String(cell.v);
    return {
      text: displayText,
      hasRawMeta: cell.w !== undefined && String(cell.w).trim() !== String(cell.v),
      rawMeta: {
        type: "number",
        rawValue: cell.v,
        format: cell.z || null,
      },
    };
  }

  if (cell.t === "b") {
    return { text: cell.w ?? String(cell.v), hasRawMeta: false };
  }

  if (cell.t === "e") {
    return { text: cell.w ?? "#ERROR", hasRawMeta: false };
  }

  const text = cell.w !== undefined ? String(cell.w) : String(cell.v ?? "");
  return { text, hasRawMeta: false };
}

/**
 * Validates worksheet dimensions and populated cell bounds before building a
 * sparse-safe grid. Never blindly iterates the full !ref rectangle.
 */
export function extractSheetGrid(sheet, sheetName, limits) {
  if (sheet["!ref"]) {
    const refRange = XLSX.utils.decode_range(sheet["!ref"]);
    const refRows = refRange.e.r - refRange.s.r + 1;
    const refCols = refRange.e.c - refRange.s.c + 1;

    if (refRange.e.r + 1 > limits.maxRowsPerSheet || refRows > limits.maxRowsPerSheet) {
      throw new AppError(
        422,
        "WORKSHEET_LIMIT_EXCEEDED",
        `Worksheet '${sheetName}' exceeds maximum allowed rows (${limits.maxRowsPerSheet}).`
      );
    }
    if (refRange.e.c + 1 > limits.maxColsPerSheet || refCols > limits.maxColsPerSheet) {
      throw new AppError(
        422,
        "WORKSHEET_LIMIT_EXCEEDED",
        `Worksheet '${sheetName}' exceeds maximum allowed columns (${limits.maxColsPerSheet}).`
      );
    }
  }

  const merges = Array.isArray(sheet["!merges"]) ? sheet["!merges"] : [];
  if (merges.length > MAX_MERGES_PER_SHEET) {
    throw new AppError(
      422,
      "WORKSHEET_LIMIT_EXCEEDED",
      `Worksheet '${sheetName}' exceeds maximum allowed merged ranges (${MAX_MERGES_PER_SHEET}).`
    );
  }

  // Validate merge bounds BEFORE expanding horizontal merges
  const horizontalMergeOrigin = new Map();
  for (const merge of merges) {
    if (merge.e.r + 1 > limits.maxRowsPerSheet || merge.e.c + 1 > limits.maxColsPerSheet) {
      throw new AppError(
        422,
        "WORKSHEET_LIMIT_EXCEEDED",
        `Merged range in worksheet '${sheetName}' exceeds worksheet row/column limits.`
      );
    }
    const horizontalSpan = merge.e.c - merge.s.c + 1;
    if (horizontalSpan > limits.maxMergeSpan) {
      throw new AppError(
        422,
        "WORKSHEET_LIMIT_EXCEEDED",
        `Horizontal merged cell span (${horizontalSpan}) in worksheet '${sheetName}' exceeds limit (${limits.maxMergeSpan}).`
      );
    }
    if (merge.s.r === merge.e.r && merge.e.c > merge.s.c) {
      const originAddr = XLSX.utils.encode_cell({ r: merge.s.r, c: merge.s.c });
      for (let c = merge.s.c + 1; c <= merge.e.c; c += 1) {
        horizontalMergeOrigin.set(`${merge.s.r}:${c}`, originAddr);
      }
    }
  }

  // Scan ONLY actual populated cell addresses rather than trusting !ref alone
  const populatedByRow = new Map();
  let maxPopulatedCol = -1;

  for (const key of Object.keys(sheet)) {
    if (key.startsWith("!")) continue;
    if (!CELL_ADDRESS_REGEX.test(key)) continue;

    const { r, c } = XLSX.utils.decode_cell(key);
    if (r + 1 > limits.maxRowsPerSheet) {
      throw new AppError(
        422,
        "WORKSHEET_LIMIT_EXCEEDED",
        `Worksheet '${sheetName}' contains a cell at row ${r + 1}, exceeding limit (${limits.maxRowsPerSheet}).`
      );
    }
    if (c + 1 > limits.maxColsPerSheet) {
      throw new AppError(
        422,
        "WORKSHEET_LIMIT_EXCEEDED",
        `Worksheet '${sheetName}' contains a cell at column ${c + 1}, exceeding limit (${limits.maxColsPerSheet}).`
      );
    }

    if (c > maxPopulatedCol) {
      maxPopulatedCol = c;
    }

    let rowMap = populatedByRow.get(r);
    if (!rowMap) {
      rowMap = new Map();
      populatedByRow.set(r, rowMap);
    }
    rowMap.set(c, sheet[key]);
  }

  // Account for horizontal merge columns on populated rows (bounded by maxColsPerSheet)
  for (const merge of merges) {
    if (merge.s.r === merge.e.r && populatedByRow.has(merge.s.r) && merge.e.c > maxPopulatedCol) {
      maxPopulatedCol = merge.e.c;
    }
  }

  const sortedRowIndices = [...populatedByRow.keys()].sort((a, b) => a - b);
  const rows = [];

  for (const r of sortedRowIndices) {
    const rowMap = populatedByRow.get(r);
    const cells = [];

    for (let c = 0; c <= maxPopulatedCol; c += 1) {
      let cell = rowMap.get(c);
      if ((!cell || cell.t === "z") && horizontalMergeOrigin.has(`${r}:${c}`)) {
        cell = sheet[horizontalMergeOrigin.get(`${r}:${c}`)];
      }
      cells.push(readCellRepresentation(cell));
    }

    rows.push({
      excelRowNumber: r + 1,
      cells,
      texts: cells.map((item) => item.text),
    });
  }

  return { rows, mergeCount: merges.length };
}

export class ExcelStatementParser extends BaseStatementParser {
  constructor() {
    super("excel-parser", ["XLS", "XLSX"]);
  }

  async parse({ filePath, originalFileName, fileFormat }) {
    const limits = env.excelLimits;

    // Pre-flight ZIP Central Directory inspection before SheetJS inflates any XLSX XML
    if (fileFormat === "XLSX") {
      await inspectXlsxZipArchive(filePath, limits);
    }

    const fileBuffer = await fsp.readFile(filePath);
    if (fileBuffer.length === 0) {
      throw new AppError(422, "EMPTY_WORKBOOK", "Excel workbook file is empty.");
    }

    let workbook;
    try {
      workbook = XLSX.read(fileBuffer, {
        type: "buffer",
        cellDates: true,
        cellNF: true,
        cellText: true,
        bookVBA: false,
        sheetRows: limits.maxRowsPerSheet + 1,
      });
    } catch (err) {
      const msg = String(err?.message || "");
      const lower = msg.toLowerCase();
      if (lower.includes("password")) {
        throw new AppError(
          422,
          "UNSUPPORTED_WORKBOOK",
          "Password-protected or encrypted Excel workbooks are not supported."
        );
      }
      throw new AppError(422, "MALFORMED_WORKBOOK", `Malformed Excel workbook: ${msg}`);
    }

    if (!workbook || !Array.isArray(workbook.SheetNames) || workbook.SheetNames.length === 0) {
      throw new AppError(
        422,
        "MALFORMED_WORKBOOK",
        "Excel workbook is corrupt or does not contain any readable worksheets."
      );
    }

    if (workbook.SheetNames.length > limits.maxSheets) {
      throw new AppError(
        422,
        "WORKSHEET_LIMIT_EXCEEDED",
        `Workbook contains ${workbook.SheetNames.length} worksheets, exceeding maximum allowed (${limits.maxSheets}).`
      );
    }

    const warnings = [];
    const metadataLines = [];
    const extractedRows = [];
    const sheetSummaries = [];

    let primaryHeaders = [];
    let primaryColumnMapping = {};
    let primaryHeaderRowNumber = null;
    let sheetsWithTransactionHeaders = 0;
    let nonEmptySheetsWithoutHeaders = 0;

    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      if (!sheet || (!sheet["!ref"] && Object.keys(sheet).every((k) => k.startsWith("!")))) {
        warnings.push({
          code: "EMPTY_WORKSHEET",
          sheetName,
          message: `Worksheet '${sheetName}' is empty and contains no cells.`,
        });
        sheetSummaries.push({
          sheetName,
          status: "empty",
          totalRows: 0,
        });
        continue;
      }

      const { rows: sheetGrid, mergeCount } = extractSheetGrid(sheet, sheetName, limits);
      const nonBlankRows = sheetGrid.filter((row) =>
        row.texts.some((val) => String(val ?? "").trim() !== "")
      );

      if (nonBlankRows.length === 0) {
        warnings.push({
          code: "EMPTY_WORKSHEET",
          sheetName,
          message: `Worksheet '${sheetName}' contains only blank cells.`,
        });
        sheetSummaries.push({
          sheetName,
          status: "empty",
          totalRows: 0,
        });
        continue;
      }

      const textMatrix = sheetGrid.map((row) => row.texts);
      const headerDetection = detectHeaderRow(textMatrix);

      if (!headerDetection.found) {
        nonEmptySheetsWithoutHeaders += 1;
        warnings.push({
          code: "WORKSHEET_WITHOUT_TRANSACTION_HEADERS",
          sheetName,
          message: `Worksheet '${sheetName}' did not match a transaction table header; rows preserved as summary/metadata.`,
        });

        for (const row of nonBlankRows) {
          if (extractedRows.length >= limits.maxTotalRows) {
            throw new AppError(
              422,
              "WORKBOOK_ROW_LIMIT_EXCEEDED",
              `Workbook exceeds maximum allowed extracted rows (${limits.maxTotalRows}).`
            );
          }

          const hasNul = row.texts.some(containsNulByte);
          const rawText = sanitizePostgresNulBytes(row.texts.filter(Boolean).join(" | "));
          metadataLines.push({ sheetName, rowNumber: row.excelRowNumber, rawText });
          extractedRows.push({
            rowNumber: row.excelRowNumber,
            pageNumber: 1,
            sheetName,
            rawData: sanitizePostgresNulBytes({ _metadataCells: row.texts }),
            rawText,
            parseStatus: hasNul ? "ERROR" : "SKIPPED_SUMMARY",
            validationIssues: [
              {
                code: "NON_TRANSACTION_WORKSHEET_ROW",
                message: `Row from worksheet '${sheetName}' without transaction headers.`,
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
          });
        }

        sheetSummaries.push({
          sheetName,
          status: "metadata_only",
          totalRows: nonBlankRows.length,
          mergeCount,
        });
        continue;
      }

      sheetsWithTransactionHeaders += 1;
      const { headerIndex, headers, columnMapping } = headerDetection;
      const headerExcelRowNumber = sheetGrid[headerIndex].excelRowNumber;
      const safeHeaders = headers.map((h) => sanitizePostgresNulBytes(h));

      if (primaryHeaders.length === 0) {
        primaryHeaders = safeHeaders;
        primaryColumnMapping = sanitizePostgresNulBytes(columnMapping);
        primaryHeaderRowNumber = headerExcelRowNumber;
      }

      let sheetRowCount = 0;

      for (let i = 0; i < sheetGrid.length; i += 1) {
        const gridRow = sheetGrid[i];
        const isBlank = gridRow.texts.every((val) => String(val ?? "").trim() === "");
        if (isBlank) continue;

        if (extractedRows.length >= limits.maxTotalRows) {
          throw new AppError(
            422,
            "WORKBOOK_ROW_LIMIT_EXCEEDED",
            `Workbook exceeds maximum allowed extracted rows (${limits.maxTotalRows}).`
          );
        }

        if (i < headerIndex) {
          const hasNul = gridRow.texts.some(containsNulByte);
          const rawText = sanitizePostgresNulBytes(gridRow.texts.filter(Boolean).join(" | "));
          metadataLines.push({ sheetName, rowNumber: gridRow.excelRowNumber, rawText });
          extractedRows.push({
            rowNumber: gridRow.excelRowNumber,
            pageNumber: 1,
            sheetName,
            rawData: sanitizePostgresNulBytes({ _metadataCells: gridRow.texts }),
            rawText,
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
          });
          sheetRowCount += 1;
          continue;
        }

        if (i === headerIndex) {
          continue;
        }

        let hasNulByte = false;
        const rawData = {};
        const rawCellValues = {};
        const formulaCells = {};
        const extraIssues = [];
        let hasAnyRawCellMeta = false;
        let hasAnyUncachedFormula = false;

        for (let colIdx = 0; colIdx < safeHeaders.length; colIdx += 1) {
          const headerKey = safeHeaders[colIdx];
          const cellRep = gridRow.cells[colIdx] || { text: "", hasRawMeta: false };
          if (containsNulByte(cellRep.text)) {
            hasNulByte = true;
          }
          rawData[headerKey] = cellRep.text;

          if (cellRep.hasRawMeta) {
            rawCellValues[headerKey] = cellRep.rawMeta;
            hasAnyRawCellMeta = true;
          }
          if (cellRep.uncachedFormula) {
            formulaCells[headerKey] = cellRep.uncachedFormula;
            hasAnyUncachedFormula = true;
            extraIssues.push({
              code: "FORMULA_WITHOUT_CACHED_VALUE",
              message: `Cell in column '${headerKey}' contains formula (=${cellRep.uncachedFormula}) without a cached value.`,
            });
          }
        }

        if (hasAnyRawCellMeta) {
          rawData._rawCellValues = rawCellValues;
        }
        if (hasAnyUncachedFormula) {
          rawData._formulaCells = formulaCells;
        }

        const extraColumnCount = Math.max(0, gridRow.cells.length - safeHeaders.length);
        if (extraColumnCount > 0) {
          const extraTexts = gridRow.texts.slice(safeHeaders.length);
          if (extraTexts.some(containsNulByte)) {
            hasNulByte = true;
          }
          if (extraTexts.some((v) => String(v ?? "").trim() !== "")) {
            rawData._extraColumns = extraTexts;
          }
        }

        if (hasNulByte) {
          extraIssues.push({
            code: "INVALID_NUL_BYTE_CHARACTER",
            severity: "error",
            message:
              "Cell contained PostgreSQL-incompatible NUL (\\u0000) character(s); escaped safely for audit.",
          });
        }

        const safeRawData = sanitizePostgresNulBytes(rawData);
        const evaluation = evaluateExtractedRow(
          safeRawData,
          columnMapping,
          safeRawData._extraColumns ? safeRawData._extraColumns.length : 0,
          extraIssues
        );

        const rawText = sanitizePostgresNulBytes(
          gridRow.texts
            .map((t) => String(t ?? "").trim())
            .filter((t) => t !== "")
            .join(" | ")
        );

        if (evaluation.rowClassification === "summary") {
          metadataLines.push({ sheetName, rowNumber: gridRow.excelRowNumber, rawText });
        }

        extractedRows.push({
          rowNumber: gridRow.excelRowNumber,
          pageNumber: 1,
          sheetName,
          rawData: safeRawData,
          rawText,
          parseStatus: hasNulByte ? "ERROR" : evaluation.parseStatus,
          validationIssues: evaluation.validationIssues,
          rowClassification: evaluation.rowClassification,
        });
        sheetRowCount += 1;
      }

      sheetSummaries.push({
        sheetName,
        status: "parsed",
        headerRowNumber: headerExcelRowNumber,
        detectedHeaders: safeHeaders,
        columnMapping: sanitizePostgresNulBytes(columnMapping),
        totalRows: sheetRowCount,
        mergeCount,
      });
    }

    // Reject workbooks that contain data but zero recognizable statement tables
    if (sheetsWithTransactionHeaders === 0 && nonEmptySheetsWithoutHeaders > 0) {
      throw new AppError(
        422,
        "UNSUPPORTED_WORKBOOK",
        "No worksheet in this workbook contains a recognizable transaction statement layout."
      );
    }

    const transactionRowCount = extractedRows.filter(
      (row) => row.rowClassification === "transaction"
    ).length;

    if (transactionRowCount === 0) {
      warnings.push({
        code: "NO_TRANSACTION_ROWS",
        message: "Workbook contains no transaction rows.",
      });
    }

    const result = buildExtractionResult({
      parserName: this.name,
      fileFormat,
      sourceFileName: originalFileName,
      detectedHeaders: primaryHeaders,
      columnMapping: primaryColumnMapping,
      headerRowNumber: primaryHeaderRowNumber,
      metadataLines,
      rows: extractedRows,
      warnings,
    });

    result.sheets = sheetSummaries;

    if (result.stats.errorRows > 0) {
      result.warnings.push({
        code: "ROW_VALIDATION_ERRORS",
        message: `${result.stats.errorRows} row(s) had missing or unrecognizable required transaction fields.`,
      });
    }
    if (result.stats.warningRows > 0) {
      result.warnings.push({
        code: "ROW_VALIDATION_WARNINGS",
        message: `${result.stats.warningRows} row(s) had missing optional fields, uncached formulas, or layout warnings.`,
      });
    }

    return result;
  }
}

export default ExcelStatementParser;
