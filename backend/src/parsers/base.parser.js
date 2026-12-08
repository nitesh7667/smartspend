/**
 * Base contract for all SmartSpend statement parsers (CSV, Excel, PDF).
 * Keeping parsers behind a common contract lets us add new formats without
 * modifying extraction orchestration, API routes, or database persistence.
 */
export class BaseStatementParser {
  /**
   * @param {string} name
   * @param {string[]} supportedFormats - Values from StatementFileFormat enum
   */
  constructor(name, supportedFormats = []) {
    this.name = name;
    this.supportedFormats = supportedFormats;
  }

  /**
   * @param {string} fileFormat
   * @returns {boolean}
   */
  supports(fileFormat) {
    return this.supportedFormats.includes(fileFormat);
  }

  /**
   * Parses a statement file into a standardized extraction result.
   * Subclasses must preserve raw values and never normalize/invent amounts.
   * @param {{ filePath: string, originalFileName: string, fileFormat: string, statementType?: string }} _context
   * @returns {Promise<object>}
   */
  async parse(_context) {
    throw new Error(`${this.name} must implement parse(context).`);
  }
}

/**
 * Builds a consistent extraction result envelope returned by all parsers.
 */
export function buildExtractionResult({
  parserName,
  fileFormat,
  sourceFileName,
  detectedHeaders = [],
  columnMapping = {},
  headerRowNumber = null,
  metadataLines = [],
  rows = [],
  warnings = [],
}) {
  let validRows = 0;
  let warningRows = 0;
  let errorRows = 0;
  let skippedSummaryRows = 0;

  for (const row of rows) {
    if (row.parseStatus === "VALID") validRows += 1;
    else if (row.parseStatus === "WARNING") warningRows += 1;
    else if (row.parseStatus === "ERROR") errorRows += 1;
    else if (row.parseStatus === "SKIPPED_SUMMARY") skippedSummaryRows += 1;
  }

  return {
    parserName,
    fileFormat,
    sourceFileName,
    detectedHeaders,
    columnMapping,
    headerRowNumber,
    metadataLines,
    rows,
    warnings,
    stats: {
      totalRows: rows.length,
      validRows,
      warningRows,
      errorRows,
      skippedSummaryRows,
    },
  };
}
