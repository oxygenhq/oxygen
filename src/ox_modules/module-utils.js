/*
 * Copyright (C) 2015-present CloudBeat Limited
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

/**
 * @name utils
 * @description Provides miscellaneous utility methods.
 */

const MODULE_NAME = 'utils';
import { XMLParser as FastXMLParser } from 'fast-xml-parser';
import OxygenModule from '../core/OxygenModule';
import utils from './utils';
import libUtils from '../lib/util';
import OxError from '../errors/OxygenError';
import errorHelper from '../errors/helper';
import * as spreadsheet from '../lib/spreadsheet';
import os from 'os';
import path from 'path';

// a relative path is relative to the working folder of the test (the same as for the pdf module), ~ is the home folder
function wrapXlsxError(e) {
    return e instanceof OxError ? e : new OxError(errorHelper.errorCode.XLSX_ERROR, e.message);
}

function resolveFilePath(filePath, options) {
    utils.assertArgumentNonEmptyString(filePath, 'filePath');
    const trimmed = filePath.trim();
    if (trimmed[0] === '~') {
        return path.join(os.homedir(), trimmed.slice(1));
    }
    return path.resolve((options && options.cwd) || process.cwd(), trimmed);
}

export default class UtilsModule extends OxygenModule {
    constructor(options, context, rs, logger, modules, services) {
        super(options, context, rs, logger, modules, services);
        this._alwaysInitialized = true;
        this._isInitialized = true;
    }

    /*
     * @summary Gets module name
     * @function name
     * @return {String} Constant value "utils".
     */
    get name() {
        return MODULE_NAME;
    }

    /**
     * @summary Pause test execution for the given amount of milliseconds.
     * @function pause
     * @param {Number} ms - Milliseconds to pause the execution for.
     */
    async pause(ms) {
        utils.assertArgumentNumberNonNegative(ms, 'ms');
        await libUtils.sleep(ms);
    }

    /**
     * @summary Decrypt text
     * @function decrypt
     * @param {String} text - Text
     * @return {Object} DecryptResult Object with getDecryptResult method
     * @example <caption>[javascript] Usage example</caption>
     * // to encrypt plaintext into ciphertext 
     * const encrypt = utils.encrypt('https://www.wikipedia.org');
     * log.info(encrypt); // will print b757ba2c2fc50fbb511d596816ca06c4fa56f4e98ce222f30bc58d5251ed635e
     * 
     * // to decrypt ciphertext and use it in script  
     * const decrypt = utils.decrypt(encrypt);
     * log.info(decrypt); // will print ENCRYPTED
     * 
     * web.init();
     * web.open(decrypt); // will open https://www.wikipedia.org
     * 
     * // to get original plaintext use getDecryptResult
     * const value = decrypt.getDecryptResult();
     * log.info(value); //will print https://www.wikipedia.org
     */
    decrypt(text) {
        return libUtils.decrypt(text);
    }

    /**
     * @summary Encrypt text
     * @function encrypt
     * @param {String} text - Text
     * @return {String} Encrypted text
     * @example <caption>[javascript] Usage example</caption>
     * // to encrypt plaintext into ciphertext 
     * const encrypt = utils.encrypt('https://www.wikipedia.org');
     * log.info(encrypt); // will print b757ba2c2fc50fbb511d596816ca06c4fa56f4e98ce222f30bc58d5251ed635e
     * 
     * // to decrypt ciphertext and use it in script  
     * const decrypt = utils.decrypt(encrypt);
     * log.info(decrypt); // will print ENCRYPTED
     * 
     * web.init();
     * web.open(decrypt); // will open https://www.wikipedia.org
     * 
     * // to get original plaintext use getDecryptResult
     * const value = decrypt.getDecryptResult();
     * log.info(value); //will print https://www.wikipedia.org
     */
    encrypt(text) {
        return libUtils.encrypt(text);
    }
    /**
     * @summary Reads data from csv file
     * @function readCsv
     * @param {String} filePath - Absolute path to file, or a path relative to the working folder.
     * @param {Object=} options - [Options](https://csv.js.org/parse/options/) such as `delimiter`, `columns` (false: return
     *  an array of arrays, without treating the first row as the column names), `cast` (convert numbers and dates) and `from_line`.
     *  Also accepts `encoding` (default "utf8"): the encoding of the file when it is not UTF-8, e.g. "windows-1255" or "utf-16le".
     */
    readCsv(filePath, options = {}) {
        const { parse } = require('csv-parse/sync');
        var fs = require('fs');
        const { encoding = 'utf8', ...parseOptions } = options || {};

        filePath = resolveFilePath(filePath, this.options);

        var ext = path.extname(filePath);
        if (ext !== '.csv' && ext !== '.txt') {
            throw new OxError(errorHelper.errorCode.CSV_ERROR, 'Unsupported file extension: ' + ext);
        }

        var data;
        try {
            const content = fs.readFileSync(filePath);
            data = /^utf-?8$/i.test(encoding) ? content.toString('utf8') : new TextDecoder(encoding).decode(content);
        } catch (e) {
            if (e instanceof RangeError) {
                throw new OxError(errorHelper.errorCode.CSV_ERROR, 'Unsupported encoding: ' + encoding);
            }
            throw new OxError(errorHelper.errorCode.CSV_ERROR, 'Unable to read parameters file: ' + e);
        }

        // CSVs produced by OS X Excel have header terminated with 0d0d0a
        data = data.replace(/\r\r/g, '\r');

        // strip BOM for UTF-8
        var bom = false;
        // catches 0xEFBBBF (UTF-8 BOM) because the buffer-to-string
        // conversion translates it to 0xFEFF (UTF-16 BOM)
        if (data.charCodeAt(0) === 0xFEFF) {
            bom = true;
        }

        try {
            var table = parse(data, { bom: bom, columns: true, trim: true, ...parseOptions });
        } catch (e) {
            throw new OxError(errorHelper.errorCode.CSV_ERROR, e.message);
        }

        return table;
    }

    /**
     * @summary Writes data into csv file
     * @function writeCsv
     * @param {String} filePath - Absolute path to file, or a path relative to the working folder.
     * @param {Array} data - CSV data in format [{column_name_1: 'foo', column_name_2: 'bar'}]
     * @param {Object=} options - Writing options:
     *  `columns` (array of column names, default: all the keys found in `data`, in the order they first appear),
     *  `delimiter` (default ","),
     *  `header` (boolean, default true: write the column names as the first row),
     *  `append` (boolean, default false: add the rows to the end of the existing file; if the file already has a header row,
     *  its columns are used and the rows must not have other keys),
     *  `bom` (boolean, default false: start a new file with a UTF-8 BOM so that Excel shows Unicode correctly),
     *  `escapeFormulas` (boolean, default false: text values starting with =, +, - or @ get a leading apostrophe so
     *  spreadsheet apps don't treat them as formulas; off by default so values such as phone numbers ("+972...") are
     *  written exactly as given).
     *  Values are written as text: numbers as they are, booleans as true/false, dates in ISO format, objects and arrays as JSON,
     *  and null/undefined as an empty value.
     */
    async writeCsv(filePath, data, options = {}) {
        try {
            const fs = require('fs');
            const XLSX = require('xlsx');
            filePath = resolveFilePath(filePath, this.options);
            const { columns, delimiter = ',', header = true, append = false, bom = false, escapeFormulas = false } = options || {};

            if (!Array.isArray(data)) {
                throw new Error('The data must be an array of objects.');
            }
            for (const row of data) {
                if (row === null || typeof row !== 'object' || Array.isArray(row)) {
                    throw new Error('The data must contain only objects.');
                }
            }
            if (typeof delimiter !== 'string' || delimiter === '') {
                throw new Error('The delimiter must be a non-empty string.');
            }

            let writeHeader = header;
            let writeBom = bom;
            let cols = columns;
            if (cols !== undefined && (!Array.isArray(cols) || cols.length === 0)) {
                throw new Error('The columns must be a non-empty array of column names.');
            }

            if (append && fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
                // the file already has its content (and header, if there is one)
                writeHeader = false;
                writeBom = false;
                if (header && !cols) {
                    const { parse } = require('csv-parse/sync');
                    const existing = fs.readFileSync(filePath, 'utf8');
                    const [firstRow] = parse(existing, { bom: true, delimiter, to_line: 1, relax_column_count: true });
                    cols = firstRow;
                    const unknown = [...new Set(data.flatMap(row => Object.keys(row)))].filter(key => !cols.includes(key));
                    if (unknown.length) {
                        throw new Error('Unable to append: the file has no column named ' + unknown.join(', ') + '.');
                    }
                }
            }

            if (!cols) {
                cols = [...new Set(data.flatMap(row => Object.keys(row)))];
            }

            // eslint-disable-next-line no-control-regex
            const formulaPrefix =/^(?:[\s\x00-\x1f]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|[\t\r\n])/;
            // convert the values to text here: the XLSX library would otherwise format them its own way (e.g. TRUE, 1/2/26, 1.23457E+19)
            const toText = (value) => {
                if (value === null || value === undefined) {
                    return '';
                }
                if (value instanceof Date) {
                    return isNaN(value) ? '' : value.toISOString();
                }
                if (typeof value === 'object') {
                    return JSON.stringify(value);
                }
                if (typeof value === 'string' && escapeFormulas && formulaPrefix.test(value)) {
                    return "'" + value;
                }
                return String(value);
            };

            const rows = data.map(row => cols.map(col => toText(row[col])));
            if (writeHeader) {
                rows.unshift(cols.map(col => String(col)));
            }

            let text = '';
            if (rows.length && cols.length) {
                text = XLSX.utils.sheet_to_csv(XLSX.utils.aoa_to_sheet(rows), { FS: delimiter, RS: '\n', blankrows: true }) + '\n';
            }
            if (writeBom && text) {
                text = '\uFEFF' + text;
            }
            await fs.promises.writeFile(filePath, text, { encoding: 'utf8', flag: append ? 'a' : 'w' });
        } catch (e) {
            throw new OxError(errorHelper.errorCode.CSV_ERROR, e.message);
        }
    }

    /**
     * @summary Reads data from an Excel file (xlsx or xls)
     * @function readXlsx
     * @param {String} filePath - Absolute path to file, or a path relative to the working folder.
     * @param {Object=} options - Reading options:
     *  `sheet` (sheet name or zero-based index, default: the first sheet),
     *  `header` (boolean, default true: the first row has the column names and the rows are returned as objects;
     *  false: the rows are returned as arrays),
     *  `range` (zero-based number of the row to start from, or an A1-style range such as "B2:D10"),
     *  `defval` (value of empty cells, default ""),
     *  `dates` (boolean, default false: date cells are returned as Excel serial numbers; true: as text such as
     *  "2026-03-04" or "2026-03-04T10:30:00").
     * @return {Array} - Array of rows
     */
    async readXlsx(filePath, options = {}) {
        try {
            return spreadsheet.readSheet(resolveFilePath(filePath, this.options), options);
        } catch (e) {
            throw wrapXlsxError(e);
        }
    }

    /**
     * @summary Returns the names of the sheets of an Excel file
     * @function getXlsxSheets
     * @param {String} filePath - Absolute path to file, or a path relative to the working folder.
     * @return {Array} - Array of sheet names
     */
    async getXlsxSheets(filePath) {
        try {
            return spreadsheet.getSheetNames(resolveFilePath(filePath, this.options));
        } catch (e) {
            throw wrapXlsxError(e);
        }
    }

    /**
     * @summary Writes data into an Excel file (xlsx or xls)
     * @function writeXlsx
     * @param {String} filePath - Absolute path to file, or a path relative to the working folder.
     * @param {Array|Object} data - Rows in format [{column_name_1: 'foo', column_name_2: 'bar'}], or an object with
     *  the rows of each sheet: {Sheet1: [...], Sheet2: [...]}
     * @param {Object=} options - Writing options:
     *  `sheetName` (default "Sheet1", when `data` is an array),
     *  `columns` (array of column names, default: all the keys found in the rows; when `data` has several sheets, an object
     *  with such an array for each sheet),
     *  `header` (boolean, default true: write the column names as the first row),
     *  `append` (boolean, default false: add the rows below the existing rows of the same sheet in an existing file;
     *  other sheets are kept. The file is rewritten, so formatting other than number and date formats may be lost).
     *  Numbers, booleans and dates keep their type; other values are written as text.
     */
    async writeXlsx(filePath, data, options = {}) {
        try {
            spreadsheet.writeSheets(resolveFilePath(filePath, this.options), data, options);
        } catch (e) {
            throw wrapXlsxError(e);
        }
    }

    /**
     * @summary Uses the DNS protocol to resolve a host name
     * @function dnsResolve
     * @param {String} hostname - Host name to resolve.
     * @param {String=} rrType - Resource record type. Default: 'A'.
     * @return {String[] | Object} - Array or Object of resource records. The type and structure of individual results vary based on rrtype
     */
    async dnsResolve(hostname, rrType = 'A') {
        utils.assertArgumentNonEmptyString(hostname, 'hostname');
        const rrTypes = ['A', 'AAAA', 'ANY', 'CNAME', 'MX', 'NAPTR', 'NS', 'PTR', 'SOA', 'SRV', 'TXT'];

        if (!rrTypes.includes(rrType)) {
            throw new OxError(errorHelper.errorCode.SCRIPT_ERROR, `Invalid argument - 'rrType'. Available rrType values: ${rrTypes.join(', ')}`);
        }

        const dnsPromises = require('dns').promises;
        try {
            return await dnsPromises.resolve(hostname, rrType);
        } catch (e) {
            throw new OxError(errorHelper.errorCode.DNS_ERROR, e.message);
        }
    }

    /**
     * @summary Parse XML data to JS object 
     * @function xmlToJson
     * @param {string|Buffer} xmlDataStr - Like <root a="nice" b="very nice" ><a>wow</a></root>
     * @param {boolean|Object} options - [Options](https://github.com/NaturalIntelligence/fast-xml-parser/blob/master/docs/v4/2.XMLparseOptions.md) 
     */
    xmlToJson(xmlDataStr, options = {}) {
        try {
            const parser = new FastXMLParser(options);
            const output = parser.parse(xmlDataStr);
            return output;
        } catch (e) {
            throw new OxError(errorHelper.errorCode.XML_ERROR, e.message);
        }
    }

    /**
     * @summary Opens new transaction.
     * @description The transaction will persist untill a new one is opened. Transaction names must be unique.
     * @function transaction
     * @param {String} name - The transaction name.
     */
    async transaction(name) {
        if (!name) {
            return;
        }
        // just in case user passed a complex object by mistake
        name = name.toString();

        // limit the name length (since we can't store values larger than 512B in the database)
        name = name.slice(0, 512);

        global._lastTransactionName = name;
    }
}