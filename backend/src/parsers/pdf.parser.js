import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { env } from "../config/env.js";
import { AppError } from "../utils/AppError.js";
import { BaseStatementParser, buildExtractionResult } from "./base.parser.js";
import {
  buildColumnMapping,
  containsNulByte,
  detectHeaderRow,
  evaluateExtractedRow,
  isRecognizableAmountText,
  isRecognizableDateText,
  isSummaryOrFooterRow,
  sanitizePostgresNulBytes,
} from "./columnDetector.js";

const require = createRequire(import.meta.url);
pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(
  require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs")
).href;

const LINE_Y_TOLERANCE_PT = 3.5;
const CELL_MERGE_GAP_PT = 2.5;

/**
 * Projects a PDF text item's transform into normalized reading coordinates
 * (handling /Rotate 0/90/180/270 and unusual Tm orientations).
 */
function projectItemCoordinates(viewport, item) {
  const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
  const absX = Math.abs(tx[0]);
  const absY = Math.abs(tx[1]);
  const isSideways = absY > absX;

  let lineCoord;
  let colCoord;

  if (!isSideways) {
    lineCoord = tx[0] >= 0 ? tx[5] : -tx[5];
    colCoord = tx[0] >= 0 ? tx[4] : -tx[4];
  } else {
    lineCoord = tx[1] >= 0 ? -tx[4] : tx[4];
    colCoord = tx[1] >= 0 ? tx[5] : -tx[5];
  }

  const width = Number.isFinite(item.width) ? Math.abs(item.width) : 0;
  const height = Number.isFinite(item.height) ? Math.abs(item.height) : 0;

  return {
    str: item.str,
    lineCoord,
    colCoord,
    colEnd: colCoord + width,
    rawX: Number(item.transform?.[4] ?? 0),
    rawY: Number(item.transform?.[5] ?? 0),
    vx: Number(tx[4] ?? 0),
    vy: Number(tx[5] ?? 0),
    width,
    height,
    isSideways,
  };
}

/**
 * Groups projected text items into visual lines and merges tightly spaced fragments
 * into cell chunks while keeping column-separated chunks distinct.
 */
function groupItemsIntoLines(projectedItems) {
  if (projectedItems.length === 0) return [];

  const sorted = [...projectedItems].sort((a, b) => {
    const dy = a.lineCoord - b.lineCoord;
    if (Math.abs(dy) > LINE_Y_TOLERANCE_PT) return dy;
    return a.colCoord - b.colCoord;
  });

  const lineClusters = [];
  for (const item of sorted) {
    const lastCluster = lineClusters[lineClusters.length - 1];
    if (lastCluster && Math.abs(item.lineCoord - lastCluster.anchorLineCoord) <= LINE_Y_TOLERANCE_PT) {
      lastCluster.items.push(item);
    } else {
      lineClusters.push({
        anchorLineCoord: item.lineCoord,
        items: [item],
      });
    }
  }

  return lineClusters.map((cluster, idx) => {
    const items = cluster.items.sort((a, b) => a.colCoord - b.colCoord);

    // Merge closely adjacent fragments on the same line (e.g., split words within one cell)
    const cells = [];
    for (const item of items) {
      const text = item.str;
      if (!text || !text.trim()) continue;

      const prev = cells[cells.length - 1];
      if (prev && item.colCoord - prev.colEnd <= CELL_MERGE_GAP_PT) {
        const needsSpace =
          !prev.text.endsWith(" ") && !text.startsWith(" ") && item.colCoord - prev.colEnd > 1.2;
        prev.text = `${prev.text}${needsSpace ? " " : ""}${text}`.trim();
        prev.colEnd = Math.max(prev.colEnd, item.colEnd);
        prev.xMax = Math.max(prev.xMax, item.vx + item.width);
        prev.yMax = Math.max(prev.yMax, item.vy + item.height);
        prev.xMin = Math.min(prev.xMin, item.vx);
        prev.yMin = Math.min(prev.yMin, item.vy);
      } else {
        cells.push({
          text: text.trim(),
          colStart: item.colCoord,
          colEnd: Math.max(item.colEnd, item.colCoord + Math.max(item.width, 4)),
          colCenter: (item.colCoord + Math.max(item.colEnd, item.colCoord + item.width)) / 2,
          xMin: item.vx,
          yMin: item.vy,
          xMax: item.vx + item.width,
          yMax: item.vy + item.height,
        });
      }
    }

    const rawText = cells.map((c) => c.text).join(" ").trim();
    const bbox =
      cells.length > 0
        ? {
            xMin: Number(Math.min(...cells.map((c) => c.xMin)).toFixed(2)),
            yMin: Number(Math.min(...cells.map((c) => c.yMin)).toFixed(2)),
            xMax: Number(Math.max(...cells.map((c) => c.xMax)).toFixed(2)),
            yMax: Number(Math.max(...cells.map((c) => c.yMax)).toFixed(2)),
          }
        : null;

    return {
      lineNumber: idx + 1,
      lineCoord: Number(cluster.anchorLineCoord.toFixed(2)),
      cells,
      texts: cells.map((c) => c.text),
      rawText,
      boundingBox: bbox,
    };
  }).filter((line) => line.cells.length > 0 && line.rawText !== "");
}

/**
 * Builds horizontal column ranges from detected header cells so split debit/credit
 * or missing optional columns align by X-position rather than array index.
 */
function buildColumnAnchors(headerCells, headers) {
  const centers = headerCells.map((cell) => (cell.colStart + cell.colEnd) / 2);
  return headers.map((headerName, idx) => {
    const leftBound = idx === 0 ? -Infinity : (centers[idx - 1] + centers[idx]) / 2;
    const rightBound = idx === headers.length - 1 ? Infinity : (centers[idx] + centers[idx + 1]) / 2;
    return {
      headerName,
      colIndex: idx,
      center: centers[idx],
      leftBound,
      rightBound,
    };
  });
}

/**
 * Maps a line's cells onto header columns using horizontal coordinate overlap/nearest center.
 */
function mapLineToColumns(line, anchors) {
  const rawData = {};
  const countsByColumn = {};
  for (const anchor of anchors) {
    rawData[anchor.headerName] = "";
    countsByColumn[anchor.headerName] = 0;
  }

  const unmappedSegments = [];
  let hasColumnCollision = false;

  for (const cell of line.cells) {
    const cellCenter = (cell.colStart + cell.colEnd) / 2;
    let target = anchors.find((a) => cellCenter >= a.leftBound && cellCenter < a.rightBound);

    if (!target && anchors.length > 0) {
      target = anchors.reduce((best, curr) =>
        Math.abs(curr.center - cellCenter) < Math.abs(best.center - cellCenter) ? curr : best
      );
      unmappedSegments.push({ text: cell.text, x: cellCenter });
    }

    if (target) {
      countsByColumn[target.headerName] += 1;
      if (countsByColumn[target.headerName] > 1) {
        hasColumnCollision = true;
      }
      rawData[target.headerName] = rawData[target.headerName]
        ? `${rawData[target.headerName]} ${cell.text}`
        : cell.text;
    }
  }

  return { rawData, unmappedSegments, hasColumnCollision };
}

function isRepeatedHeaderLine(lineTexts, expectedHeaders) {
  if (lineTexts.length < 2 || expectedHeaders.length < 2) return false;
  const normalizedExpected = expectedHeaders.map((h) => h.toLowerCase().trim());
  const normalizedLine = lineTexts.map((t) => t.toLowerCase().trim());
  let matches = 0;
  for (const expected of normalizedExpected) {
    if (normalizedLine.includes(expected)) matches += 1;
  }
  return matches >= Math.max(2, Math.ceil(expectedHeaders.length * 0.6));
}

function rowHasMoneyValue(rawData, columnMapping) {
  const candidates = [
    columnMapping.amount ? rawData[columnMapping.amount] : "",
    columnMapping.debit ? rawData[columnMapping.debit] : "",
    columnMapping.credit ? rawData[columnMapping.credit] : "",
  ];
  return candidates.some((val) => isRecognizableAmountText(val));
}

function rowHasDateValue(rawData, columnMapping) {
  const dateText = columnMapping.date ? String(rawData[columnMapping.date] ?? "").trim() : "";
  return Boolean(dateText && isRecognizableDateText(dateText));
}

export class PdfStatementParser extends BaseStatementParser {
  constructor() {
    super("pdf-parser", ["PDF"]);
  }

  async parse({ filePath, originalFileName, fileFormat = "PDF" }) {
    const limits = env.pdfLimits;
    const fileBuffer = await fsp.readFile(filePath);

    if (fileBuffer.length === 0) {
      throw new AppError(422, "EMPTY_PDF", "PDF file is empty and contains no data.");
    }

    const pdfBytes = new Uint8Array(fileBuffer);
    const parseStartedAt = Date.now();
    let loadingTask = null;
    let pdfDocument = null;
    let timeoutId = null;
    let timedOut = false;

    const triggerAbortTimeout = () => {
      timedOut = true;
      if (loadingTask) {
        Promise.resolve(loadingTask.destroy()).catch(() => {});
      }
    };

    const assertWithinTimeout = () => {
      if (timedOut || Date.now() - parseStartedAt >= limits.parseTimeoutMs) {
        triggerAbortTimeout();
        throw new AppError(
          408,
          "PDF_PARSE_TIMEOUT",
          `PDF parsing exceeded the configured timeout of ${limits.parseTimeoutMs} ms.`
        );
      }
    };

    try {
      loadingTask = pdfjsLib.getDocument({
        data: pdfBytes,
        isEvalSupported: false,
        useSystemFonts: false,
        disableFontFace: true,
        verbosity: 0,
      });

      const timeoutPromise = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          triggerAbortTimeout();
          reject(
            new AppError(
              408,
              "PDF_PARSE_TIMEOUT",
              `PDF parsing exceeded the configured timeout of ${limits.parseTimeoutMs} ms.`
            )
          );
        }, limits.parseTimeoutMs);
        if (typeof timeoutId.unref === "function") timeoutId.unref();
      });

      const extractPromise = (async () => {
        pdfDocument = await loadingTask.promise;

        if (timedOut) {
          throw new AppError(408, "PDF_PARSE_TIMEOUT", "PDF parsing timed out.");
        }

        const numPages = pdfDocument.numPages || 0;
        if (numPages === 0) {
          throw new AppError(422, "EMPTY_PDF", "PDF document contains zero pages.");
        }
        if (numPages > limits.maxPages) {
          throw new AppError(
            422,
            "PDF_PAGE_LIMIT_EXCEEDED",
            `PDF contains ${numPages} pages, exceeding maximum allowed (${limits.maxPages}).`
          );
        }

        let totalTextItems = 0;
        let totalExtractedTextBytes = 0;
        const pageRecords = [];
        const scannedPages = [];
        const warnings = [];

        for (let pageNumber = 1; pageNumber <= numPages; pageNumber += 1) {
          assertWithinTimeout();

          let page = null;
          try {
            page = await pdfDocument.getPage(pageNumber);
            assertWithinTimeout();
            const viewport = page.getViewport({ scale: 1 });

            if (
              !Number.isFinite(viewport.width) ||
              !Number.isFinite(viewport.height) ||
              viewport.width <= 0 ||
              viewport.height <= 0 ||
              viewport.width > limits.maxPageDimensionPt ||
              viewport.height > limits.maxPageDimensionPt
            ) {
              throw new AppError(
                422,
                "PDF_PAGE_DIMENSION_EXCEEDED",
                `PDF page ${pageNumber} has invalid or excessive dimensions (${viewport.width}x${viewport.height} pt).`
              );
            }

            const textContent = await page.getTextContent();
            const items = Array.isArray(textContent?.items) ? textContent.items : [];

            if (items.length > limits.maxTextItemsPerPage) {
              throw new AppError(
                422,
                "PDF_TEXT_LIMIT_EXCEEDED",
                `PDF page ${pageNumber} contains ${items.length} text items, exceeding per-page limit (${limits.maxTextItemsPerPage}).`
              );
            }

            totalTextItems += items.length;
            if (totalTextItems > limits.maxTotalTextItems) {
              throw new AppError(
                422,
                "PDF_TEXT_LIMIT_EXCEEDED",
                `PDF exceeds maximum allowed total text items (${limits.maxTotalTextItems}).`
              );
            }

            let pageNonWhitespaceChars = 0;
            const projectedItems = [];

            for (const item of items) {
              if (!item || typeof item.str !== "string") continue;
              const trimmed = item.str.trim();
              if (!trimmed) continue;

              totalExtractedTextBytes += Buffer.byteLength(item.str, "utf8");
              if (totalExtractedTextBytes > limits.maxExtractedTextBytes) {
                throw new AppError(
                  422,
                  "PDF_TEXT_LIMIT_EXCEEDED",
                  `PDF extracted text exceeds maximum allowed size (${Math.round(
                    limits.maxExtractedTextBytes / (1024 * 1024)
                  )} MB).`
                );
              }

              pageNonWhitespaceChars += trimmed.length;
              projectedItems.push(projectItemCoordinates(viewport, item));
            }

            const isScanned = pageNonWhitespaceChars < limits.minTextCharsNonScanned;
            if (isScanned) {
              scannedPages.push(pageNumber);
              warnings.push({
                code: "SCANNED_PAGE_DETECTED",
                pageNumber,
                message: `Page ${pageNumber} contains no meaningful extractable text (${pageNonWhitespaceChars} chars) and appears to be scanned/image-only.`,
              });
            }

            const lines = isScanned ? [] : groupItemsIntoLines(projectedItems);

            pageRecords.push({
              pageNumber,
              rotation: page.rotate || 0,
              width: Number(viewport.width.toFixed(2)),
              height: Number(viewport.height.toFixed(2)),
              itemCount: items.length,
              nonWhitespaceChars: pageNonWhitespaceChars,
              isScanned,
              lines,
            });
          } finally {
            if (page) {
              try {
                await page.cleanup();
              } catch {
                // Ignore page cleanup errors
              }
            }
          }
        }

        // If every page has no meaningful extractable text, report SCANNED_PDF_OCR_REQUIRED
        if (scannedPages.length === numPages) {
          throw new AppError(
            422,
            "SCANNED_PDF_OCR_REQUIRED",
            "PDF contains no meaningful extractable text on any page and appears to be scanned/image-only. OCR is required.",
            { numPages, scannedPages }
          );
        }

        // Locate primary transaction header across extractable pages
        let primaryHeaders = [];
        let primaryColumnMapping = {};
        let primaryAnchors = [];
        let primaryHeaderPage = null;
        let primaryHeaderLineNumber = null;

        for (const p of pageRecords) {
          if (p.isScanned || p.lines.length === 0) continue;
          const matrix = p.lines.map((l) => l.texts);
          const detection = detectHeaderRow(matrix, 40);
          if (detection.found) {
            const headerLine = p.lines[detection.headerIndex];
            if (headerLine.cells.length === detection.headers.length) {
              primaryHeaders = detection.headers.map((h) => sanitizePostgresNulBytes(h));
              primaryColumnMapping = sanitizePostgresNulBytes(detection.columnMapping);
              primaryAnchors = buildColumnAnchors(headerLine.cells, primaryHeaders);
              primaryHeaderPage = p.pageNumber;
              primaryHeaderLineNumber = headerLine.lineNumber;
              break;
            }
          }
        }

        if (primaryHeaders.length === 0) {
          throw new AppError(
            422,
            "UNRECOGNIZED_PDF_HEADERS",
            "Could not identify a transaction table header row in this PDF document."
          );
        }

        const metadataLines = [];
        const extractedRows = [];

        for (const p of pageRecords) {
          if (p.isScanned) continue;

          let currentAnchors = primaryAnchors;
          let seenHeaderOnThisPage = p.pageNumber !== primaryHeaderPage;

          // On subsequent pages, check if page repeats the header row and refresh X-anchors
          if (p.pageNumber > primaryHeaderPage) {
            seenHeaderOnThisPage = false;
          }

          let lastTransactionEntry = null;

          for (const line of p.lines) {
            const safeRawText = sanitizePostgresNulBytes(line.rawText);
            const hasLineNul = containsNulByte(line.rawText);

            // Pre-header metadata on the first header page
            if (p.pageNumber === primaryHeaderPage && line.lineNumber < primaryHeaderLineNumber) {
              metadataLines.push({ pageNumber: p.pageNumber, rowNumber: line.lineNumber, rawText: safeRawText });
              extractedRows.push({
                rowNumber: line.lineNumber,
                pageNumber: p.pageNumber,
                sheetName: "",
                rawData: sanitizePostgresNulBytes({
                  _metadataCells: line.texts,
                  _pdfMeta: {
                    pageNumber: p.pageNumber,
                    sourceLines: [line.lineNumber],
                    boundingBox: line.boundingBox,
                    rotation: p.rotation,
                  },
                }),
                rawText: safeRawText,
                parseStatus: hasLineNul ? "ERROR" : "SKIPPED_SUMMARY",
                validationIssues: [
                  {
                    code: "PRE_HEADER_METADATA",
                    message: "Statement metadata row appearing before transaction header.",
                  },
                  ...(hasLineNul
                    ? [{ code: "INVALID_NUL_BYTE_CHARACTER", severity: "error", message: "NUL byte escaped." }]
                    : []),
                ],
                rowClassification: "metadata",
              });
              lastTransactionEntry = null;
              continue;
            }

            // Skip primary header line itself
            if (p.pageNumber === primaryHeaderPage && line.lineNumber === primaryHeaderLineNumber) {
              lastTransactionEntry = null;
              continue;
            }

            // Detect repeated page header on Page 2+ and update column X-anchors
            if (p.pageNumber > primaryHeaderPage && !seenHeaderOnThisPage) {
              const matrixMatch = isRepeatedHeaderLine(line.texts, primaryHeaders);
              if (matrixMatch && line.cells.length === primaryHeaders.length) {
                currentAnchors = buildColumnAnchors(line.cells, primaryHeaders);
                seenHeaderOnThisPage = true;
                metadataLines.push({ pageNumber: p.pageNumber, rowNumber: line.lineNumber, rawText: safeRawText });
                extractedRows.push({
                  rowNumber: line.lineNumber,
                  pageNumber: p.pageNumber,
                  sheetName: "",
                  rawData: sanitizePostgresNulBytes({
                    _metadataCells: line.texts,
                    _pdfMeta: {
                      pageNumber: p.pageNumber,
                      sourceLines: [line.lineNumber],
                      boundingBox: line.boundingBox,
                      rotation: p.rotation,
                    },
                  }),
                  rawText: safeRawText,
                  parseStatus: "SKIPPED_SUMMARY",
                  validationIssues: [
                    {
                      code: "REPEATED_PAGE_HEADER",
                      message: `Repeated table header on page ${p.pageNumber}.`,
                    },
                  ],
                  rowClassification: "header",
                });
                lastTransactionEntry = null;
                continue;
              }
            }

            // Map line cells to columns using horizontal coordinates
            const {
              rawData: mappedData,
              unmappedSegments,
              hasColumnCollision,
            } = mapLineToColumns(line, currentAnchors);
            const safeMappedData = sanitizePostgresNulBytes(mappedData);

            // Check summary/footer lines (Page X of Y, Opening/Closing Balance, Total)
            const summaryCheck = isSummaryOrFooterRow(safeMappedData, primaryColumnMapping);
            if (summaryCheck.isSummary) {
              metadataLines.push({ pageNumber: p.pageNumber, rowNumber: line.lineNumber, rawText: safeRawText });
              extractedRows.push({
                rowNumber: line.lineNumber,
                pageNumber: p.pageNumber,
                sheetName: "",
                rawData: {
                  ...safeMappedData,
                  _pdfMeta: {
                    pageNumber: p.pageNumber,
                    sourceLines: [line.lineNumber],
                    boundingBox: line.boundingBox,
                    rotation: p.rotation,
                  },
                },
                rawText: safeRawText,
                parseStatus: hasLineNul ? "ERROR" : "SKIPPED_SUMMARY",
                validationIssues: [
                  { code: "NON_TRANSACTION_ROW", message: summaryCheck.reason },
                  ...(hasLineNul
                    ? [{ code: "INVALID_NUL_BYTE_CHARACTER", severity: "error", message: "NUL byte escaped." }]
                    : []),
                ],
                rowClassification: "summary",
              });
              lastTransactionEntry = null;
              continue;
            }

            const hasDate = rowHasDateValue(safeMappedData, primaryColumnMapping);
            const hasMoney = rowHasMoneyValue(safeMappedData, primaryColumnMapping);
            const descCol = primaryColumnMapping.description;
            const descText = descCol ? String(safeMappedData[descCol] ?? "").trim() : "";

            // Case 1: Wrapped description continuation (no date, no money, attaches to previous transaction)
            if (lastTransactionEntry && !hasDate && !hasMoney && (descText || safeRawText)) {
              const prevData = lastTransactionEntry.rawData;
              if (descCol) {
                const addition = descText || safeRawText;
                prevData[descCol] = prevData[descCol]
                  ? `${prevData[descCol]}\n${addition}`
                  : addition;
              }
              lastTransactionEntry.rawText = `${lastTransactionEntry.rawText}\n${safeRawText}`;
              lastTransactionEntry.rawData._pdfMeta.sourceLines.push(line.lineNumber);
              lastTransactionEntry.rawData._pdfMeta.wrappedLineCount += 1;
              if (line.boundingBox && lastTransactionEntry.rawData._pdfMeta.boundingBox) {
                const b = lastTransactionEntry.rawData._pdfMeta.boundingBox;
                b.xMin = Math.min(b.xMin, line.boundingBox.xMin);
                b.yMin = Math.min(b.yMin, line.boundingBox.yMin);
                b.xMax = Math.max(b.xMax, line.boundingBox.xMax);
                b.yMax = Math.max(b.yMax, line.boundingBox.yMax);
              }
              if (hasLineNul) {
                lastTransactionEntry.parseStatus = "ERROR";
                lastTransactionEntry.validationIssues = [
                  ...(lastTransactionEntry.validationIssues || []),
                  { code: "INVALID_NUL_BYTE_CHARACTER", severity: "error", message: "NUL byte escaped." },
                ];
              }
              continue;
            }

            // Case 2: Split transaction across two lines (Line 1 had Date without Money; Line 2 has Money without Date)
            if (
              lastTransactionEntry &&
              !hasDate &&
              hasMoney &&
              lastTransactionEntry._needsAmountCompletion
            ) {
              const prevData = lastTransactionEntry.rawData;
              for (const headerKey of primaryHeaders) {
                const incoming = String(safeMappedData[headerKey] ?? "").trim();
                if (!incoming) continue;
                if (!prevData[headerKey]) {
                  prevData[headerKey] = incoming;
                } else if (headerKey === descCol) {
                  prevData[headerKey] = `${prevData[headerKey]}\n${incoming}`;
                }
              }
              lastTransactionEntry.rawText = `${lastTransactionEntry.rawText}\n${safeRawText}`;
              lastTransactionEntry.rawData._pdfMeta.sourceLines.push(line.lineNumber);
              lastTransactionEntry.rawData._pdfMeta.splitMerged = true;
              if (line.boundingBox && lastTransactionEntry.rawData._pdfMeta.boundingBox) {
                const b = lastTransactionEntry.rawData._pdfMeta.boundingBox;
                b.xMin = Math.min(b.xMin, line.boundingBox.xMin);
                b.yMin = Math.min(b.yMin, line.boundingBox.yMin);
                b.xMax = Math.max(b.xMax, line.boundingBox.xMax);
                b.yMax = Math.max(b.yMax, line.boundingBox.yMax);
              }

              const reEval = evaluateExtractedRow(prevData, primaryColumnMapping, 0);
              lastTransactionEntry.parseStatus = hasLineNul ? "ERROR" : reEval.parseStatus;
              lastTransactionEntry.validationIssues = reEval.validationIssues;
              lastTransactionEntry._needsAmountCompletion = false;
              continue;
            }

            const extraIssues = [];
            if (hasLineNul) {
              extraIssues.push({
                code: "INVALID_NUL_BYTE_CHARACTER",
                severity: "error",
                message:
                  "Cell contained PostgreSQL-incompatible NUL (\\u0000) character(s); escaped safely for audit.",
              });
            }
            if (hasColumnCollision || unmappedSegments.length > 0) {
              extraIssues.push({
                code: "UNCERTAIN_COLUMN_ALIGNMENT",
                message:
                  "Multiple or unaligned text segments mapped into the same column; original coordinates preserved.",
              });
            }

            const evaluation = evaluateExtractedRow(
              safeMappedData,
              primaryColumnMapping,
              0,
              extraIssues
            );

            const entry = {
              rowNumber: line.lineNumber,
              pageNumber: p.pageNumber,
              sheetName: "",
              rawData: {
                ...safeMappedData,
                _pdfMeta: {
                  pageNumber: p.pageNumber,
                  sourceLines: [line.lineNumber],
                  boundingBox: line.boundingBox,
                  rotation: p.rotation,
                  wrappedLineCount: 0,
                  splitMerged: false,
                  ...((hasColumnCollision || unmappedSegments.length > 0)
                    ? {
                        uncertainColumnAlignment: true,
                        items: line.cells.map((c) => ({
                          text: sanitizePostgresNulBytes(c.text),
                          xMin: Number(c.xMin.toFixed(2)),
                          yMin: Number(c.yMin.toFixed(2)),
                          xMax: Number(c.xMax.toFixed(2)),
                          yMax: Number(c.yMax.toFixed(2)),
                        })),
                      }
                    : {}),
                },
              },
              rawText: safeRawText,
              parseStatus: hasLineNul ? "ERROR" : evaluation.parseStatus,
              validationIssues: evaluation.validationIssues,
              rowClassification: evaluation.rowClassification,
              _needsAmountCompletion: hasDate && !hasMoney,
            };

            extractedRows.push(entry);
            lastTransactionEntry = entry;
          }
        }

        // Strip internal helper flag before returning rows
        const cleanRows = extractedRows.map(({ _needsAmountCompletion: _flag, ...row }) => row);

        const transactionRowCount = cleanRows.filter(
          (row) => row.rowClassification === "transaction"
        ).length;
        if (transactionRowCount === 0) {
          warnings.push({
            code: "NO_TRANSACTION_ROWS",
            message: "PDF header row was found, but no transaction rows were extracted.",
          });
        }

        const result = buildExtractionResult({
          parserName: this.name,
          fileFormat,
          sourceFileName: originalFileName,
          detectedHeaders: primaryHeaders,
          columnMapping: primaryColumnMapping,
          headerRowNumber: primaryHeaderLineNumber,
          metadataLines,
          rows: cleanRows,
          warnings,
        });

        result.pdfMeta = {
          numPages,
          scannedPages,
          extractablePages: numPages - scannedPages.length,
          totalTextItems,
          totalExtractedTextBytes,
          headerPage: primaryHeaderPage,
          pages: pageRecords.map((p) => ({
            pageNumber: p.pageNumber,
            width: p.width,
            height: p.height,
            rotation: p.rotation,
            itemCount: p.itemCount,
            nonWhitespaceChars: p.nonWhitespaceChars,
            isScanned: p.isScanned,
          })),
        };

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
      })();

      return await Promise.race([extractPromise, timeoutPromise]);
    } catch (err) {
      if (timedOut) {
        throw new AppError(
          408,
          "PDF_PARSE_TIMEOUT",
          `PDF parsing exceeded the configured timeout of ${limits.parseTimeoutMs} ms.`
        );
      }
      if (err instanceof AppError) {
        throw err;
      }
      if (err?.name === "PasswordException") {
        throw new AppError(
          422,
          "ENCRYPTED_PDF_UNSUPPORTED",
          "Password-protected or encrypted PDF documents are not supported."
        );
      }
      if (err?.name === "InvalidPDFException" || err?.name === "FormatError") {
        throw new AppError(422, "MALFORMED_PDF", `Malformed PDF structure: ${err.message}`);
      }
      throw new AppError(422, "MALFORMED_PDF", `Failed to parse PDF document: ${err?.message || "Unknown PDF error"}`);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      if (pdfDocument) {
        try {
          await pdfDocument.cleanup();
        } catch {
          // Ignore document cleanup errors
        }
      }
      if (loadingTask) {
        try {
          await loadingTask.destroy();
        } catch {
          // Ignore loadingTask destroy errors
        }
      }
    }
  }
}

export default PdfStatementParser;
