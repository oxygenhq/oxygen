/*
 * Copyright (C) 2015-present CloudBeat Limited
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

/**
 * Reading and writing Excel (xlsx, xls) files. Used by the utils module.
 *
 * Dates are handled here and not by the XLSX library: with `cellDates` it converts them using the time zone of the
 * machine (and, on top of that, a few seconds are lost for dates before 1900), so the same file gave different
 * values on different machines. Excel has no time zones: a date is a number of days (the serial number) with a date format,
 * which is converted to and from the year, month, day, hours, minutes and seconds directly.
 */
import fs from 'fs';
import path from 'path';
import XLSX from 'xlsx';

const SUPPORTED_EXTENSIONS = ['.xlsx', '.xls'];
const MAX_CELL_TEXT_LENGTH = 32767; // Excel limit
const DEFAULT_SHEET_NAME = 'Sheet1';
const MAX_SHEET_NAME_LENGTH = 31; // Excel limit
const MAX_COLUMN_WIDTH = 60;
const MIN_COLUMN_WIDTH = 8;
const DATE_FORMAT = 'yyyy-mm-dd';
const DATE_TIME_FORMAT = 'yyyy-mm-dd hh:mm:ss';
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
const MS_IN_DAY = 24 * 60 * 60 * 1000;

function assertSupportedExtension(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.includes(ext)) {
        throw new Error('Unsupported file extension: ' + ext + '. Supported extensions: ' + SUPPORTED_EXTENSIONS.join(', '));
    }
    return ext;
}

function readWorkbook(filePath, options) {
    assertSupportedExtension(filePath);
    try {
        return XLSX.readFile(filePath, options);
    } catch (e) {
        throw new Error('Unable to read file ' + filePath + ': ' + e.message);
    }
}

const pad = (n, length = 2) => String(n).padStart(length, '0');

// converts a date cell (serial number with a date format) to text: 2026-03-04 or 2026-03-04T10:30:00 (or 10:30:00 for a time)
function serialToText(serial) {
    const parts = XLSX.SSF.parse_date_code(serial);
    if (!parts) {
        return null;
    }
    const time = pad(parts.H) + ':' + pad(parts.M) + ':' + pad(Math.floor(parts.S));
    if (serial >= 0 && serial < 1) {
        return time;
    }
    const day = pad(parts.y, 4) + '-' + pad(parts.m) + '-' + pad(parts.d);
    return parts.H || parts.M || parts.S ? day + 'T' + time : day;
}

// converts a JS date to the serial number of its local date and time (what the user sees in a spreadsheet)
function dateToSerial(date) {
    const utc = Date.UTC(
        date.getFullYear(), date.getMonth(), date.getDate(),
        date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds()
    );
    return (utc - EXCEL_EPOCH_UTC) / MS_IN_DAY;
}

function trimmed(value) {
    return typeof value === 'string' ? value.trim() : value;
}

function resolveSheetName(workbook, sheet) {
    const names = workbook.SheetNames;
    if (sheet === undefined || sheet === null) {
        return names[0];
    }
    if (typeof sheet === 'number') {
        if (!Number.isInteger(sheet) || sheet < 0 || sheet >= names.length) {
            throw new Error('There is no sheet with the index ' + sheet + '. The file has ' + names.length + ' sheet(s): ' + names.join(', '));
        }
        return names[sheet];
    }
    if (typeof sheet === 'string') {
        if (!names.includes(sheet)) {
            throw new Error('There is no sheet named "' + sheet + '". The file has these sheets: ' + names.join(', '));
        }
        return sheet;
    }
    throw new Error('The sheet must be a sheet name or a zero-based sheet index.');
}

/**
 * Returns the names of the sheets of a file.
 */
export function getSheetNames(filePath) {
    return readWorkbook(filePath, { bookSheets: true }).SheetNames.slice();
}

/**
 * Reads a sheet into an array of objects (or an array of arrays when `header` is false).
 *
 * @param {String} filePath
 * @param {Object=} options - sheet (name or zero-based index, default: the first sheet), header (default true),
 *  range (zero-based number of the first row, or an A1-style range), defval (value of empty cells, default ''),
 *  dates (boolean: return date cells as text, default false: as serial numbers)
 */
export function readSheet(filePath, options = {}) {
    const { sheet, header = true, range, defval = '', dates = false } = options || {};
    const workbook = readWorkbook(filePath, { cellNF: !!dates });
    if (!workbook.SheetNames.length) {
        return [];
    }
    const worksheet = workbook.Sheets[resolveSheetName(workbook, sheet)];

    if (dates) {
        for (const address of Object.keys(worksheet)) {
            const cell = worksheet[address];
            if (address[0] !== '!' && cell && cell.t === 'n' && cell.z && XLSX.SSF.is_date(cell.z)) {
                const text = serialToText(cell.v);
                if (text !== null) {
                    cell.t = 's';
                    cell.v = text;
                }
            }
        }
    }

    const rows = XLSX.utils.sheet_to_json(worksheet, { defval, range, header: header ? undefined : 1 });
    // there may be extra line breaks and white spaces in the cells and in the column names
    if (!header) {
        return rows.map(row => row.map(trimmed));
    }
    return rows.map(row => {
        const result = {};
        for (const name of Object.keys(row)) {
            result[name.trim()] = trimmed(row[name]);
        }
        return result;
    });
}

function toCell(value, columnName) {
    if (value === null || value === undefined) {
        return null;
    }
    if (value instanceof Date) {
        if (isNaN(value)) {
            return null;
        }
        if (value.getFullYear() < 1900) {
            // Excel can't show these dates correctly
            return { t: 's', v: value.toISOString() };
        }
        const withTime = value.getHours() || value.getMinutes() || value.getSeconds() || value.getMilliseconds();
        return { t: 'n', v: dateToSerial(value), z: withTime ? DATE_TIME_FORMAT : DATE_FORMAT };
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? { t: 'n', v: value } : { t: 's', v: String(value) };
    }
    if (typeof value === 'boolean') {
        return { t: 'b', v: value };
    }
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (text.length > MAX_CELL_TEXT_LENGTH) {
        throw new Error('The text in column "' + columnName + '" is longer than ' + MAX_CELL_TEXT_LENGTH + ' characters, which is the most a cell can hold.');
    }
    return { t: 's', v: text };
}

function cellText(cell) {
    if (!cell) {
        return '';
    }
    return cell.t === 'n' && cell.z ? cell.z : String(cell.v);
}

function setColumnWidths(worksheet, rows) {
    const widths = [];
    for (const row of rows) {
        row.forEach((cell, index) => {
            widths[index] = Math.max(widths[index] || 0, cellText(cell).length);
        });
    }
    worksheet['!cols'] = widths.map(width => ({ wch: Math.min(Math.max(width + 2, MIN_COLUMN_WIDTH), MAX_COLUMN_WIDTH) }));
}

function getColumns(rows, columns) {
    return columns || [...new Set(rows.flatMap(row => Object.keys(row)))];
}

function assertRows(rows, what) {
    if (!Array.isArray(rows)) {
        throw new Error(what + ' must be an array of objects.');
    }
    for (const row of rows) {
        if (row === null || typeof row !== 'object' || Array.isArray(row) || row instanceof Date) {
            throw new Error(what + ' must contain only objects.');
        }
    }
}

function assertSheetName(name) {
    if (typeof name !== 'string' || name === '') {
        throw new Error('The sheet name must be a non-empty string.');
    }
    if (name.length > MAX_SHEET_NAME_LENGTH || /[\\/?*[\]:]/.test(name)) {
        throw new Error('Invalid sheet name "' + name + '": it can have up to ' + MAX_SHEET_NAME_LENGTH + ' characters and none of \\ / ? * [ ] :');
    }
}

/**
 * Writes an array of objects (or several of them: { sheetName: rows }) to an Excel file.
 *
 * @param {String} filePath
 * @param {Array|Object} data - an array of objects (one sheet), or an object with an array of objects for each sheet
 * @param {Object=} options - sheetName (when data is an array, default 'Sheet1'),
 *  columns (array of column names, or - when data has several sheets - an object with such an array for each sheet),
 *  header (default true), append (default false: add the rows to the sheets that already exist in the file)
 */
export function writeSheets(filePath, data, options = {}) {
    const { sheetName = DEFAULT_SHEET_NAME, columns, header = true, append = false } = options || {};
    const bookType = assertSupportedExtension(filePath).slice(1);

    let sheets;
    if (Array.isArray(data)) {
        sheets = { [sheetName]: data };
    } else if (data !== null && typeof data === 'object') {
        sheets = data;
    } else {
        throw new Error('The data must be an array of objects, or an object with an array of objects for each sheet.');
    }
    const sheetNames = Object.keys(sheets);
    if (!sheetNames.length) {
        throw new Error('There is no data to write: the data has no sheets.');
    }
    const columnsOf = (name) => {
        const cols = Array.isArray(data) || Array.isArray(columns) ? columns : columns && columns[name];
        if (cols !== undefined && (!Array.isArray(cols) || !cols.length)) {
            throw new Error('The columns must be a non-empty array of column names.');
        }
        return cols;
    };

    const exists = append && fs.existsSync(filePath);
    // the formats of the cells (such as dates) are only kept when they are read
    const workbook = exists ? readWorkbook(filePath, { cellNF: true }) : XLSX.utils.book_new();

    for (const name of sheetNames) {
        assertSheetName(name);
        const rows = sheets[name];
        assertRows(rows, 'The rows of the sheet "' + name + '"');

        const existing = workbook.Sheets[name];
        let writeHeader = header;
        let cols = columnsOf(name);
        if (existing && existing['!ref']) {
            // the rows are added below the existing ones
            writeHeader = false;
            if (header && !cols) {
                const [headerRow] = XLSX.utils.sheet_to_json(existing, { header: 1, range: 0 });
                cols = (headerRow || []).map(String);
                const unknown = getColumns(rows).filter(key => !cols.includes(key));
                if (unknown.length) {
                    throw new Error('Unable to append to the sheet "' + name + '": it has no column named ' + unknown.join(', ') + '.');
                }
            }
        }
        cols = getColumns(rows, cols);

        const cells = rows.map(row => cols.map(col => toCell(row[col], col)));
        if (writeHeader) {
            cells.unshift(cols.map(col => ({ t: 's', v: String(col) })));
        }

        if (existing && existing['!ref']) {
            XLSX.utils.sheet_add_aoa(existing, cells, { origin: -1 });
        } else {
            const worksheet = XLSX.utils.aoa_to_sheet(cells);
            setColumnWidths(worksheet, cells);
            if (existing) {
                workbook.Sheets[name] = worksheet;
            } else {
                XLSX.utils.book_append_sheet(workbook, worksheet, name);
            }
        }
    }

    try {
        XLSX.writeFile(workbook, filePath, { bookType, bookSST: false });
    } catch (e) {
        throw new Error('Unable to write file ' + filePath + ': ' + e.message);
    }
}
