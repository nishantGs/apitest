import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** One row of a data file: column name -> value. Every value is a string, like any variable. */
export type DataRow = Record<string, string>;

export interface DataSet {
  rows: DataRow[];
  /** Column names, in file order (CSV header, or the keys of the JSON objects as first seen). */
  columns: string[];
}

/**
 * CSV as RFC 4180: the first line holds the column names; fields may be quoted
 * ("a, b", "say ""hi"""), quoted fields may span lines. A UTF-8 BOM, CRLF line
 * ends and blank lines are fine. A row shorter than the header leaves the
 * missing columns out; a longer one is an error.
 */
export function parseCsv(text: string): DataSet {
  const records = splitCsv(text.replace(/^﻿/, ''));
  const header = records.shift();
  if (!header) throw new Error('The CSV file is empty');
  const columns = header.map((h) => h.trim());
  columns.forEach((c, i) => {
    if (!c) throw new Error(`Column ${i + 1} of the CSV header has no name`);
    if (columns.indexOf(c) !== i) throw new Error(`The CSV header has "${c}" twice`);
  });
  const rows = records.map((fields, n) => {
    if (fields.length > columns.length) {
      throw new Error(`CSV row ${n + 2} has ${fields.length} fields, but the header has ${columns.length} columns`);
    }
    const row: DataRow = {};
    fields.forEach((v, i) => (row[columns[i]] = v));
    return row;
  });
  return { rows, columns };
}

/** Splits CSV text into records of fields. Blank lines are skipped. */
function splitCsv(text: string): string[][] {
  const records: string[][] = [];
  let fields: string[] = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  /** Some field of the current record was quoted, so `""` alone on a line is a record. */
  let wasQuotedRecord = false;
  let line = 1;
  let quoteLine = 0;

  const endField = () => {
    fields.push(field);
    field = '';
    wasQuoted = false;
  };
  const endRecord = () => {
    endField();
    // A line with nothing on it is not a record.
    if (!(fields.length === 1 && fields[0] === '' && !wasQuotedRecord)) records.push(fields);
    fields = [];
    wasQuotedRecord = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field !== '' || wasQuoted) throw new Error(`CSV line ${line}: a quote in the middle of a field must itself be quoted ("")`);
      quoted = true;
      wasQuoted = true;
      wasQuotedRecord = true;
      quoteLine = line;
    } else if (ch === ',') {
      endField();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
      line++;
    } else {
      if (wasQuoted) throw new Error(`CSV line ${line}: unexpected text after a closing quote`);
      field += ch;
    }
  }
  if (quoted) throw new Error(`CSV line ${quoteLine}: a quoted field is never closed`);
  if (field !== '' || fields.length || wasQuoted) endRecord();
  return records;
}

/**
 * A JSON array of objects. Strings are kept as they are; numbers, booleans,
 * objects and arrays become their JSON text; null becomes an empty string.
 */
export function parseJsonData(text: string): DataSet {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`The data file is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(data)) throw new Error('A JSON data file must be an array of objects, e.g. [{"name": "Ram"}]');
  const columns: string[] = [];
  const rows = data.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Item ${i + 1} of the JSON data file is not an object`);
    const row: DataRow = {};
    for (const [k, v] of Object.entries(item)) {
      if (!columns.includes(k)) columns.push(k);
      row[k] = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
    }
    return row;
  });
  return { rows, columns };
}

/** Parses a data file's text: JSON for `.json` (or text starting with `[`), CSV otherwise. */
export function parseDataFile(text: string, fileName = ''): DataSet {
  const ext = path.extname(fileName).toLowerCase();
  const json = ext === '.json' || (ext !== '.csv' && text.replace(/^﻿/, '').trimStart().startsWith('['));
  const set = json ? parseJsonData(text) : parseCsv(text);
  if (!set.rows.length) throw new Error(`${path.basename(fileName) || 'The data file'} has no rows`);
  return set;
}

/** Reads a CSV or JSON data file for a data-driven run. */
export async function loadDataFile(file: string): Promise<DataSet> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    throw new Error(`Could not read the data file ${file}: ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : (err as Error).message}`);
  }
  try {
    return parseDataFile(text, file);
  } catch (err) {
    throw new Error(`${path.basename(file)}: ${(err as Error).message}`);
  }
}
