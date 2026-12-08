import { AppError } from "../utils/AppError.js";
import { CsvStatementParser } from "./csv.parser.js";
import { ExcelStatementParser } from "./excel.parser.js";
import { PdfStatementParser } from "./pdf.parser.js";

class ParserRegistry {
  constructor() {
    this.parsers = new Map();
  }

  register(parser) {
    for (const format of parser.supportedFormats) {
      this.parsers.set(format, parser);
    }
  }

  getParser(fileFormat) {
    const parser = this.parsers.get(fileFormat);
    if (!parser) {
      throw new AppError(
        400,
        "PARSER_NOT_IMPLEMENTED",
        `Extraction parser for '${fileFormat}' format is not enabled yet. Supported formats: ${this.listSupportedFormats().join(", ")}.`
      );
    }
    return parser;
  }

  listSupportedFormats() {
    return [...this.parsers.keys()];
  }
}

export const parserRegistry = new ParserRegistry();
parserRegistry.register(new CsvStatementParser());
parserRegistry.register(new ExcelStatementParser());
parserRegistry.register(new PdfStatementParser());

export default parserRegistry;
