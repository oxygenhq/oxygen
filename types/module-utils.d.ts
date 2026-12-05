/// <reference types="@types/node" />
declare namespace Oxygen {
    interface ModuleUtils {
        /**
         * @summary Pause test execution for the given amount of milliseconds.
         * @function pause
         * @param {Number} ms - Milliseconds to pause the execution for.
         */
        pause(ms: number): void;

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
        decrypt(text: string): any;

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
        encrypt(text: string): string;

        /**
         * @summary Reads data from csv file
         * @function readCsv
         * @param {String} filePath - Absolute path to file, or a path relative to the working folder.
         * @param {Object=} options - [Options](https://csv.js.org/parse/options/) such as `delimiter`, `columns` (false: return
         *  an array of arrays, without treating the first row as the column names), `cast` (convert numbers and dates) and `from_line`.
         *  Also accepts `encoding` (default "utf8"): the encoding of the file when it is not UTF-8, e.g. "windows-1255" or "utf-16le".
         */
        readCsv(filePath: string, options?: any | undefined): any;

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
        writeCsv(filePath: string, data: any[], options?: any | undefined): void;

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
        readXlsx(filePath: string, options?: any | undefined): Promise<any[]>;

        /**
         * @summary Returns the names of the sheets of an Excel file
         * @function getXlsxSheets
         * @param {String} filePath - Absolute path to file, or a path relative to the working folder.
         * @return {Array} - Array of sheet names
         */
        getXlsxSheets(filePath: string): Promise<string[]>;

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
        writeXlsx(filePath: string, data: any[] | any, options?: any | undefined): Promise<void>;

        /**
         * @summary Uses the DNS protocol to resolve a host name
         * @function dnsResolve
         * @param {String} hostname - Host name to resolve.
         * @param {String=} rrType - Resource record type. Default: 'A'.
         * @return {String[] | Object} - Array or Object of resource records. The type and structure of individual results vary based on rrtype
         */
        dnsResolve(hostname: string, rrType?: string | undefined): string[] | any;

        /**
         * @summary Parse XML data to JS object
         * @function xmlToJson
         * @param {string|Buffer} xmlDataStr - Like <root a="nice" b="very nice" ><a>wow</a></root>
         * @param {boolean|Object} options - [Options](https://github.com/NaturalIntelligence/fast-xml-parser/blob/master/docs/v4/2.XMLparseOptions.md)
         */
        xmlToJson(xmlDataStr: string | Buffer, options?: boolean | any): any;
    }
}
