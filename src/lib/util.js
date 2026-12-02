/*
 * Copyright (C) 2015-present CloudBeat Limited
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

/**
 * Helper module for internal Oxygen use
 */
const path = require('path');
const fs = require('fs');
const moment = require('moment');
const crypto = require('crypto');
const util = require('util');
const Module = require('module');
const { pipeline } = require('stream/promises');
const password = require('../../package.json').encryptionKey;
const key = crypto.scryptSync(password, 'GfG', 24);
const iv = Buffer.alloc(16, 0);
const algorithm = 'aes-192-cbc';
import got from 'got';

import OxygenError from '../errors/OxygenError';
import errorHelper from '../errors/helper';

// Hooks running right now, and the require() they wrapped - see executeTestHook
const hookRequire = { running: 0, original: null };

function DecryptResult(result) {
    const decryptResult = result;

    this.getDecryptResult = () => {
        return decryptResult;
    };
}

const DUMMY_HOOKS = {
    beforeTest: () => {},
    beforeSuite: () => {},
    beforeCase: () => {},
    beforeCommand: () => {},
    afterCommand: () => {},
    afterTest: () => {},
    afterSuite: () => {},
    afterCase: () => {},
};

const CB_ATTACHMENTS_DIR_NAME = '.cb-attachments';
const DOWNLOAD_RETRIES = 40;
const DOWNLOAD_RETRY_WAIT_TIME = 2500;

const getCwd = (options) => {
    let cwd = process.cwd();

    if (options && options.cwd) {
        cwd = options.cwd;
    }
    else if (options && options.rootPath) {
        cwd = options.rootPath;
    }

    return cwd.trim();
};

var self = module.exports = {

    getAttachmentPath: function(fileName, options) {
        const cwd = getCwd(options);
        const attachmentsDirPath = path.join(cwd, CB_ATTACHMENTS_DIR_NAME);
        if (!fs.existsSync(attachmentsDirPath)) {
            fs.mkdirSync(attachmentsDirPath);
        }
        return path.join(attachmentsDirPath, fileName);
    },

    generateUniqueId: function() {
        return crypto.randomBytes(4).toString('hex');
    },

    getTimeStamp: function() {
        return moment.utc().valueOf();
    },

    generateTestSuiteFromJson: async function(suiteDef, testConfig, iterationCount = 1) {
        var suite = new require('../model/testsuite.js')();
        suite.id = null;
        suite.name = suiteDef.name;
        suite.id = suiteDef.id;
        suite.iterationCount = suiteDef.iterations || suiteDef.iterationCount || testConfig.iterations || iterationCount;
        const suiteFilePath = suiteDef.path || path.join(testConfig.target.cwd, 'suites', `${suiteDef.name}.json`);
        suite.paramManager = await self.getParameterManager(suiteFilePath, testConfig.parameters, testConfig.target.cwd);
        if (suite.paramManager && suite.paramManager.getMode() == 'all') {
            suite.iterationCount = suite.paramManager.rows;
        }
        suite.capabilities = suiteDef.capabilities || testConfig.capabilities || {};
        suite.environment = testConfig.environment || null;
        suite.options = testConfig.options || null;
        suite.parallel = suiteDef.parallel || testConfig.parallel || testConfig.concurrency || 1;
        // initialize each test case
        const paramMode = (testConfig.parameters && testConfig.parameters.mode) || 'seq';
        for (const caseDef of suiteDef.cases) {
            // initialize testcase object
            const tc = new require('../model/testcase.js')();
            if (caseDef.name)
                tc.name = caseDef.name;
            else
                tc.name = self.getFileNameWithoutExt(caseDef.path);
            tc.path = self.resolvePath(caseDef.path, testConfig.target.cwd);
            tc.format = 'js';
            tc.iterationCount = caseDef.iterations || caseDef.iterationCount || 1;
            // A script's own parameter file (cases/login.csv next to cases/login.js) is used
            // in a suite just as when the script runs alone - before, a data-driven case in a
            // suite ran with its ${...} placeholders unresolved. Mode 'all' runs every row.
            tc.paramManager = await self.loadParameterManager(tc.path, null, paramMode, true);
            if (tc.paramManager && paramMode == 'all' && !caseDef.iterations && !caseDef.iterationCount) {
                tc.iterationCount = tc.paramManager.rows;
            }
            suite.cases.push(tc);
        }
        return suite;
    },

    generateTestSuiteFromJSFile: async function (filePath, paramFile = null, paramMode = null, noParamAutoSearch = true, iterationCount = 1) {
        var fileNameNoExt = self.getFileNameWithoutExt(filePath);

        var testcase = new require('../model/testcase.js')();
        testcase.name = fileNameNoExt;
        testcase.path = filePath;
        testcase.format = 'js';
        testcase.iterationCount = 1;

        var suite = new require('../model/testsuite.js')();
        suite.name = testcase.name;
        suite.id = testcase.id;
        suite.iterationCount = iterationCount;
        suite.cases.push(testcase);
        if (testcase.reopenSession) {
            suite.reopenSession = testcase.reopenSession;
        }
        const cwd = path.dirname(filePath);
        suite.paramManager = await self.getParameterManager(filePath, { file: paramFile, mode: paramMode }, cwd);
        // if parameter reading mode is 'all' then change iterationCount to the amount of rows in the param file
        if (suite.paramManager && paramMode == 'all') {
            suite.iterationCount = suite.paramManager.rows;
        }
        return suite;
    },

    getParameterManager: async function(mainFilePath, paramOpts = null, cwd = null, autoSearch = true) {
        let paramFilePath = paramOpts && paramOpts.file ? paramOpts.file : null;
        let paramMode = paramOpts && paramOpts.mode ? paramOpts.mode : 'seq';

        if (paramFilePath && !path.isAbsolute(paramFilePath)) {
            paramFilePath = self.resolveParameterFile(paramFilePath, cwd);
        }

        return await self.loadParameterManager(mainFilePath, paramFilePath, paramMode, autoSearch);
    },

    /*
     * A relative parameter file ("-p data/users.csv") is relative to the folder the command
     * runs in, like any other path on a command line. It used to be resolved against the
     * script's folder only, so "oxygen cases/login.js -p cases/login.csv" looked for
     * cases/cases/login.csv; that location is still tried when the file isn't found from the
     * current folder, so existing command lines keep working.
     */
    resolveParameterFile: function(paramFile, scriptDir = null, currentDir = process.cwd()) {
        const fromCurrent = path.resolve(currentDir, paramFile);
        if (fs.existsSync(fromCurrent) || !scriptDir) {
            return fromCurrent;
        }
        const fromScript = path.resolve(scriptDir, paramFile);
        return fs.existsSync(fromScript) ? fromScript : fromCurrent;
    },

    generateTestSuiteFromJsonFile: async function (filePath, paramFile, paramMode = null, options = {}) {
        const testConfig = {
            ...options || {},
        };
        if (paramFile) {
            testConfig.parameters = {
                file: paramFile,
                mode: paramMode,
            };
        }
        return await self.generateTestSuiteFromJson(require(filePath), testConfig);
    },

    getFileNameWithoutExt: function (filePath) {
        var fileName = path.basename(filePath);
        var fileExt = path.extname(filePath);
        var filePathNoExt = fileName.substring(0, fileName.lastIndexOf(fileExt));
        return filePathNoExt;
    },

    loadParameterManager: async function(mainFile, paramFile, paramMode, autoSearch = false) {
        var paramManager = null;
        // if param file is not specified, then check if JS file is coming in pair with a parameter file 
        // (currently supporting CSV or TXT)
        if (!paramFile && autoSearch) {
            var fileNameNoExt = self.getFileNameWithoutExt(mainFile);
            var csvParamFile = path.join(path.dirname(mainFile), fileNameNoExt + '.csv');
            var txtParamFile = path.join(path.dirname(mainFile), fileNameNoExt + '.txt');
            var xlsParamFile = path.join(path.dirname(mainFile), fileNameNoExt + '.xls');
            var xlsxParamFile = path.join(path.dirname(mainFile), fileNameNoExt + '.xlsx');

            if (fs.existsSync(csvParamFile)) {
                paramFile = csvParamFile;
            } else if (fs.existsSync(txtParamFile)) {
                paramFile = txtParamFile;
            } else if (fs.existsSync(xlsParamFile)) {
                paramFile = xlsParamFile;
            } else if (fs.existsSync(xlsxParamFile)) {
                paramFile = xlsxParamFile;
            }
        }
        if (paramFile) {
            paramManager = new require('./param-manager')(paramFile, paramMode || 'seq');
            await paramManager.init();
            return paramManager;
        }
        return null;
    },

    resolvePath: function(pathToResolve, baseFolder) {
        if (path.isAbsolute(pathToResolve))
            return pathToResolve;
        return path.resolve(baseFolder, pathToResolve);
    },

    makeSerializable: function(err) {
        if (typeof err === 'object') {
            return destroyCircular(err, []);
        }
        return err;

        // https://github.com/jonpacker/destroy-circular
        function destroyCircular(from, seen) {
            var to = Array.isArray(from) ? [] : {};
            seen.push(from);
            Object.keys(from).forEach(function(key) {
                if (!from[key] || (typeof from[key] != 'object' && !Array.isArray(from[key]))) {
                    to[key] = from[key];
                } else if (seen.indexOf(from[key]) == -1) {
                    to[key] = destroyCircular(from[key], seen.slice(0));
                } else to[key] = '[Circular]';
            });
            return to;
        }
    },

    getMethodSignature: function(moduleName, methodName, methodArgs) {
        return moduleName + '.' + methodName + '(' + self.stringify(methodArgs, 0) + ')';
    },

    /*
     * Used to serialize oxygen command parameters. Produces a non-compliant JSON serialization.
     */
    stringify: function (args, indentation = 0) {
        // return strings as is (otherwise if we serialize string it will get wrapped in double quotes)
        if (typeof args === 'string' || args instanceof String) {
            return args;
        } else if (args.length === 1 && (typeof args[0] === 'string' || args[0] instanceof String)) {
            return args[0];
        }

        let str;
        try {
            str = JSON.stringify(args, (key, value) => {
                if (typeof value === 'bigint') {    // https://github.com/GoogleChromeLabs/jsbi/issues/30
                    return value.toString();
                } else if (typeof value === 'function') {
                    // dumping the full function source (value.toString()) doesn't scale:
                    // an object graph with many functions — e.g. a page object repository
                    // passed to log.info() — can turn a single log call into a multi-megabyte
                    // string and many seconds/minutes of blocking JSON.stringify work, since
                    // JSON.stringify re-serializes a shared sub-object every time it's reachable
                    // via a different property path. A short signature is enough for a log line.
                    // prefer the property key (e.g. "openSystem" for `module.exports.openSystem =
                    // (...) => {}`) over value.name, since that assignment style — common in page
                    // object files — never gets a JS-inferred function name.
                    const fnName = key || value.name;
                    return fnName ? `[Function: ${fnName}]` : '[Function (anonymous)]';
                } else if (typeof value === 'undefined') {
                    // if undefined is inside an array then it will be serialized as null.
                    // however if we just return 'undefined' here as string, it will be enclosed in quotes.
                    // so return magic string instead and trim the quotes later on
                    return '__UNDEFINED';
                } else if (value instanceof Error) {
                    return value.toString();
                } else if (value instanceof RegExp) {
                    return '/' + value.source + '/' + value.flags;
                }
                return value;
            }, indentation);
            // trim the enclosing array and any whitespace
            str = str.replace(/^\[{1}\s*|\s*\]{1}$/g, '');
            // remove space before last } and ], to make indentation mtch the opening bracket
            if (str.endsWith('  }')) {
                str = str.substring(0, str.length - 3) + '}';
            }
            if (str.endsWith('  ]')) {
                str = str.substring(0, str.length - 3) + ']';
            }
            // convert magic 'undefined' string to proper representation
            str = str.replace(/"__UNDEFINED"/g, 'undefined');
            // guard against pathologically large output (e.g. huge arrays/objects) still
            // blocking the event loop or ballooning log storage even without function dumping
            const MAX_LENGTH = 10000;
            if (str.length > MAX_LENGTH) {
                str = str.substring(0, MAX_LENGTH) + `... [truncated, ${str.length} chars total]`;
            }
        } catch (e) {
            console.warn('Failed to serialize command arguments: ', e);
            // if JSON.stringify fails, then fallback to util.inspect.
            // (we don't use util.inspect initialy because it doesn't support output indentation)
            return util.inspect(args[0], { depth: 3 });
        }
        return str;
    },

    isInDebugMode: function() {
        // this always true;
        // const argv = process.execArgv.join();

        // console.log('process.debugPort', process.debugPort);
        // console.log("argv.includes('inspect')", argv.includes('inspect'));
        // console.log("argv.includes('inspect-brk')", argv.includes('inspect-brk'));
        // console.log("argv.includes('debug')", argv.includes('debug'));

        // return process.debugPort || argv.includes('inspect') || argv.includes('inspect-brk') || argv.includes('debug');

        return false;
    },

    loadTestHooks: function(options) {
        let hooks;
        if (options && options.target && options.target.configPath && options.target.configPath.endsWith('oxygen.conf.js')) {
            try {
                hooks = require(options.target.configPath).hooks;
            }
            catch (e) {
                console.warn('Error loading user hooks:', e);
            }
        }
        return hooks || DUMMY_HOOKS;
    },

    executeTestHook: async function(hooks, method, args) {
        // if hook is not defined, just quietly ignore it
        if (!hooks || !method || !hooks[method] || typeof hooks[method] !== 'function') {
            return null;
        }

        // clear transaction name when executing hooks (except command start/end hooks)
        // otherwise test steps will be messed up. e.g. transaction from case 1 will be shown in case 2, etc.
        if (['beforeTest', 'beforeSuite', 'beforeCase', 'afterCase', 'afterSuite', 'afterTest'].includes(method)) {
            global._lastTransactionName = null;
        }

        // Let require('chai') inside a user hook resolve, since chai lives in oxygen-cli's own
        // node_modules, not the test project's. Only while hooks are running, so it can't affect
        // unrelated require()s elsewhere in the process.
        // Hooks can run concurrently - beforeCommand/afterCommand calls arrive over IPC without
        // waiting for each other - so the first running hook installs the wrapper and the last
        // one removes it. Wrapping and restoring per call leaked a wrapper layer whenever two
        // calls finished out of order, until require() overflowed the stack.
        if (hookRequire.running++ === 0) {
            const chai = require('chai');
            const originalRequire = hookRequire.original = Module.prototype.require;
            Module.prototype.require = function(id) {
                if (id === 'chai') {
                    return chai;
                }
                return originalRequire.apply(this, arguments);
            };
        }

        try {
            await hooks[method].apply(undefined, args);
        }
        catch (e) {
            console.error(`Hook "${method}" has thrown an error: ${e.toString()}`);
            throw e;
        }
        finally {
            if (--hookRequire.running === 0) {
                Module.prototype.require = hookRequire.original;
                hookRequire.original = null;
            }
        }
    },

    getOxModulesDir: function() {
        return path.join(__dirname, '..', 'ox_modules');
    },

    hookLogs(logger) {
        const origlog = console.log;
        const origDebug = console.debug;
        const origInfo = console.info;
        const origWarn = console.warn;
        const origError = console.error;

        const processArgs = (argumentArray) => {
            let result = [];

            if (argumentArray && argumentArray.map) {
                argumentArray.map((item) => {
                    if (typeof item === 'string') {
                        result.push(`${item}`);
                    } else {
                        result.push(`${util.inspect(item)}`);
                    }
                });
            }

            return result.join(' ');
        };

        console.log = function (...argumentArray) {
            origlog.apply(this, argumentArray);
            logger.info(processArgs(argumentArray));
        };
        console.debug = function (...argumentArray) {
            origDebug.apply(this, argumentArray);
            logger.debug(processArgs(argumentArray));
        };
        console.info = function (...argumentArray) {
            origInfo.apply(this, argumentArray);
            logger.info(processArgs(argumentArray));
        };
        console.warn = function (...argumentArray) {
            origWarn.apply(this, argumentArray);
            logger.warn(processArgs(argumentArray));
        };
        console.error = function (...argumentArray) {
            origError.apply(this, argumentArray);
            logger.error(processArgs(argumentArray));
        };
    },

    makeTransactionFailedIfStepFailed(steps) {
        if (steps && steps.length && steps.length > 0) {
            let lastFindedTransactionIndex = false;
            const newSteps = [...steps];
            steps.map((item, idx) => {
                if (item.name && item.name.includes && item.name.includes('.transaction(')) {
                    lastFindedTransactionIndex = idx;
                }

                if (typeof lastFindedTransactionIndex === 'number' && item.status && item.status === 'failed') {
                    newSteps[lastFindedTransactionIndex]['status'] = 'failed';
                }
            });

            return newSteps;
        }

        return steps;
    },

    decrypt(text) {
        try {
            let encryptedText = Buffer.from(text, 'hex');
            let decipher = crypto.createDecipheriv(algorithm, key, iv);
            let decrypted = decipher.update(encryptedText);
            decrypted = Buffer.concat([decrypted, decipher.final()]);
            const retVal = decrypted.toString();
            return new DecryptResult(retVal);
        } catch (e) {
            throw new OxygenError(errorHelper.errorCode.CRYPTO_ERROR, "The provided argument doesn't seem to be a valid cipher produced by 'utils.encrypt'");
        }
    },

    encrypt(text) {
        let cipher = crypto.createCipheriv(algorithm, key, iv);
        let encrypted = cipher.update(text);
        encrypted = Buffer.concat([encrypted, cipher.final()]);
        return encrypted.toString('hex');
    },

    sleep: function(timeout) {
        return new Promise((resolve) => setTimeout(resolve, timeout));
    },

    // replaces the 'when' package's defer() - only its {promise, resolve, reject} deferred
    // shape is used anywhere in this codebase, which a native Promise constructor gives for free
    defer: function() {
        let resolve, reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return { promise, resolve, reject };
    },

    downloadVideo: async function(fileName, videoUrl, options) {
        const localVideoFilePath = self.getAttachmentPath(fileName, options);
        let error;
        for (let i=0; i<DOWNLOAD_RETRIES; i++) {
            error = undefined;
            try {
                // stream to the file - videos can be large, so do not hold them in memory
                await pipeline(got.stream(videoUrl), fs.createWriteStream(localVideoFilePath));
                break;
            }
            catch (e) {
                error = e;
            }
            await self.sleep(DOWNLOAD_RETRY_WAIT_TIME);
        }
        if (!error) {
            // delete the video file from the server
            try {
                await got.delete(videoUrl, { https: { rejectUnauthorized: false } });
                return localVideoFilePath;
            }
            catch (e) {
                console.warn('Unable to delete video file from the remote server: ', e.message);
            }
        }
        else {
            // don't leave a partially downloaded file behind
            fs.rmSync(localVideoFilePath, { force: true });
            console.warn('Unable to download and save video attachment: ', error.message);
        }
    },
};
