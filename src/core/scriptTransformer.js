const babel = require('@babel/core');
const modulesCommonjsPlugin = require('@babel/plugin-transform-modules-commonjs');
const crypto = require('crypto');
const fs = require('fs');
const nodePath = require('path');
const Module = require('module');

// true if `path` is a function passed directly as an argument to a `.execute(...)`
// call (e.g. `web.execute(function() { ... }, arg)`). Such functions are not run by
// Oxygen's own Node process at all — webdriverio serializes them (via .toString())
// and injects them into the browser page to run there, so they commonly reference
// browser-only globals (document, window, XPathResult, etc.) and must stay exactly
// as the user wrote them. Marking them async / wrapping their calls in await would
// change what actually executes in the browser: an async function returns a Promise
// immediately instead of the synchronous result WebDriver's execute-script expects.
function isBrowserExecuteCallback(path) {
    const parent = path.parent;
    if (!parent || (parent.type !== 'CallExpression' && parent.type !== 'OptionalCallExpression')) {
        return false;
    }
    if (!parent.arguments.includes(path.node)) {
        return false;
    }
    const callee = parent.callee;
    if (!callee || (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression')) {
        return false;
    }
    const propertyName = callee.property && (callee.property.name || callee.property.value);
    return propertyName === 'execute';
}

// Array.prototype methods that invoke their callback synchronously and use its return value
// synchronously: a boolean for filter/some/every/find*, a comparison number for sort, an
// accumulator for reduce*, a mapped value for map/flatMap. None of them await, collect, or
// otherwise wait on a Promise their callback might return - so marking such a callback async
// doesn't make it awaited, it just changes what these methods receive. filter/some/every/find*
// get a Promise object instead of the real boolean, which is always truthy, so filter keeps
// everything and find/some/every effectively always match. map/flatMap build an array of
// unresolved Promises instead of the mapped values - and since nothing here (there's no
// Promise.all inserted) ever resolves those elements, a later .sort() on that array hands its
// comparator two Promise objects with none of the properties the real values would have had.
// That's exactly the failure mode this was added for: a .map(...).sort(...) chain whose
// comparator read .mtime off what turned out to be a Promise, not the file's stat.
// Unlike .execute() (see isBrowserExecuteCallback above), nothing here serializes the callback
// for a different runtime - it always runs in this same Node process - so there's no reason to
// leave it async: these methods can't wait for async work inside their callback regardless.
const SYNC_ARRAY_CALLBACK_METHODS = new Set([
    'map', 'filter', 'sort', 'forEach', 'reduce', 'reduceRight',
    'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap'
]);

const isCallNode = (node) => !!node && (node.type === 'CallExpression' || node.type === 'OptionalCallExpression');
const isMemberNode = (node) => !!node && (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression');

// the identifier (or `this`) a member chain starts from: `a` for a.b.c
function rootOf(node) {
    while (isMemberNode(node)) {
        node = node.object;
    }
    return node;
}

function isSyncArrayCallback(path, accessors) {
    const parent = path.parent;
    // an `async` callback the user wrote is transformed like any other function
    if (!isCallNode(parent) || path.node.async) {
        return false;
    }
    if (!parent.arguments.includes(path.node)) {
        return false;
    }
    const callee = parent.callee;
    if (!isMemberNode(callee)) {
        return false;
    }
    const propertyName = callee.property && (callee.property.name || callee.property.value);
    // a callback that has to be waited for is kept async, and its call is driven by a helper (see below)
    if (path.listKey === 'arguments' && getAwaitableArrayMethod(path.parentPath, accessors) &&
        path.key === (propertyName === 'from' ? 1 : 0)) {
        return false;
    }
    return SYNC_ARRAY_CALLBACK_METHODS.has(propertyName);
}

// `list.forEach(function (el) { ... web.getText(el) ... })`, `list.find(tab => web.getText(tab) == name)`.
// In Oxygen 1.x every command was synchronous, so callbacks like these just worked. Now each command is
// async, and these methods neither wait for their callback nor use more than its truthiness: forEach ran
// the commands out of order, find/filter/some/every took a Promise (always truthy, or compared it with a
// string: never equal), and the failure of a command was never reported. So the whole call is replaced with
// a helper that runs the (now async) callback for each element, one after another, and is awaited - what a
// for-of loop does. Only done when the callback can be async: one that calls nothing
// (`list.forEach(x => sum += x)`) stays as written, and so does sort, whose comparator is kept sync.
const AWAITABLE_ARRAY_METHODS = new Set([
    'forEach', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'filter', 'map', 'flatMap',
    'reduce', 'reduceRight'
]);

// the name of the array method if `callPath` is one of the calls above whose callback has to be awaited.
// `Array.from(list, callback)` counts as a map.
function getAwaitableArrayMethod(callPath, accessors) {
    const node = callPath.node;
    if (!isCallNode(node) || !isMemberNode(node.callee) || node.callee.computed ||
        node.arguments.some(argument => argument.type === 'SpreadElement')) {
        return null;
    }
    const { object, property } = node.callee;
    let method = property.name;
    let index = 0;
    if (method === 'from' && object.type === 'Identifier' && object.name === 'Array') {
        method = 'map';
        index = 1;
    }
    else if (!AWAITABLE_ARRAY_METHODS.has(method) ||
        (object.type === 'Identifier' && OXYGEN_NAMESPACES.has(object.name))) {
        return null;
    }
    const callback = node.arguments[index];
    if (!callback || node.arguments.length > index + 2) {
        return null;
    }
    // a function passed by name (`els.forEach(clickElement)`, `els.filter(this.isOpen)`, `els.map(web.getText)`)
    // is a command or one of the user's own functions
    if (callback.type === 'Identifier' || isMemberNode(callback)) {
        const reference = callPath.get(`arguments.${index}`);
        const isAwaited = method === 'forEach' || isUserCallableReference(reference) ||
            (callback !== rootOf(callback) && OXYGEN_NAMESPACES.has(rootOf(callback).name));
        return isAwaited ? method : null;
    }
    if (callback.type !== 'FunctionExpression' && callback.type !== 'ArrowFunctionExpression') {
        return null;
    }
    if (callback.generator) {
        return null;
    }
    // an inline `async` callback: its Promises are awaited. Not for map, where `list.map(async ...)` followed
    // by Promise.all is the way to run them all at once.
    if (callback.async) {
        return method === 'map' || method === 'flatMap' ? null : method;
    }
    return needsAsync(callPath.get(`arguments.${index}`), accessors) ? method : null;
}

const OXYGEN_FOREACH_HELPER_NAME = '__oxygenForEach';
const OXYGEN_ARRAY_HELPER_NAME = '__oxygenArray';

function buildOxygenForEachHelperDecl() {
    // Array.prototype.forEach semantics (skips holes, passes (item, index, list), thisArg), but waits
    // for each call. Anything that is not an array (Map, Set, ...) keeps its own forEach, and all
    // of its callbacks are awaited together.
    return babel.template.statement.ast(`
        async function ${OXYGEN_FOREACH_HELPER_NAME}(list, callback, thisArg, optional) {
            if (optional && (list === null || list === undefined)) {
                return;
            }
            if (!Array.isArray(list)) {
                if (list && typeof list.forEach === 'function') {
                    const pending = [];
                    list.forEach(function () { pending.push(callback.apply(thisArg, arguments)); });
                    await Promise.all(pending);
                    return;
                }
                return list.forEach(callback, thisArg);
            }
            for (let i = 0; i < list.length; i++) {
                if (i in list) {
                    await callback.call(thisArg, list[i], i, list);
                }
            }
        }
    `);
}

function buildOxygenArrayHelperDecl() {
    // the other array methods above, except that the callback is awaited for each element in turn (and the walk
    // stops as soon as the result is known). It goes by index, so the replacements webdriverio puts on the
    // arrays of elements it returns are not involved. A method starting with '?' comes from `list?.find(...)`.
    return babel.template.statement.ast(`
        async function ${OXYGEN_ARRAY_HELPER_NAME}(method, list, callback, thisArg) {
            if (method[0] === '?') {
                if (list === null || list === undefined) {
                    return undefined;
                }
                method = method.slice(1);
            }
            if (!Array.isArray(list)) {
                return await list[method](...[...arguments].slice(2));
            }
            const length = list.length;
            if (method === 'reduce' || method === 'reduceRight') {
                const indexes = [...Array(length).keys()].filter(i => i in list);
                if (method === 'reduceRight') {
                    indexes.reverse();
                }
                let total = thisArg;
                if (arguments.length < 4) {
                    if (!indexes.length) {
                        throw new TypeError('Reduce of empty array with no initial value');
                    }
                    total = list[indexes.shift()];
                }
                for (const i of indexes) {
                    total = await callback(total, list[i], i, list);
                }
                return total;
            }
            const isFind = method === 'find' || method === 'findLast';
            const isFindIndex = method === 'findIndex' || method === 'findLastIndex';
            const backwards = method === 'findLast' || method === 'findLastIndex';
            const result = method === 'filter' || method === 'map' || method === 'flatMap' ? [] : undefined;
            for (let n = 0; n < length; n++) {
                const i = backwards ? length - 1 - n : n;
                if (!(i in list)) {
                    continue;
                }
                const value = await callback.call(thisArg, list[i], i, list);
                if (method === 'map') {
                    result[i] = value;
                } else if (method === 'flatMap') {
                    result.push(...[value].flat());
                } else if (value && (isFind || isFindIndex || method === 'some')) {
                    return isFind ? list[i] : isFindIndex ? i : true;
                } else if (!value && method === 'every') {
                    return false;
                } else if (value && method === 'filter') {
                    result.push(list[i]);
                }
            }
            if (method === 'map') {
                result.length = length;
            }
            return isFindIndex ? -1 : method === 'some' ? false : method === 'every' ? true : result;
        }
    `);
}

// true if the function expression/arrow passed by name is one of the user's own: a function declared in
// this file, a method of the class (`this.isOpen`), or something taken from another of the user's files.
function isUserCallableReference(refPath) {
    const node = rootOf(refPath.node);
    if (node && node.type === 'ThisExpression') {
        return true;
    }
    if (!node || node.type !== 'Identifier') {
        return false;
    }
    return isUserBinding(refPath.scope.getBinding(node.name));
}

// Which functions have to be async. Making every function async breaks the ones JavaScript itself calls and
// expects a value from: toString, toJSON, valueOf, sort comparators, the callbacks of String.replace and
// JSON.stringify, generators, iterators, ... So a function is made async only when it has something to wait
// for: it awaits, or it calls something that may be a command or a function of the user's, or it uses a getter
// that runs commands. Calls of built-in functions and of the methods of strings, numbers and dates don't count.
const BUILTIN_FUNCTIONS = new Set([
    'String', 'Number', 'Boolean', 'BigInt', 'Symbol', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
    'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent'
]);
const BUILTIN_OBJECTS = new Set(['Math', 'JSON', 'Object', 'Array', 'Number', 'String', 'Date', 'console']);
const VALUE_METHODS = new Set([
    'toUpperCase', 'toLowerCase', 'toLocaleUpperCase', 'toLocaleLowerCase', 'trim', 'trimStart', 'trimEnd',
    'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'split', 'slice', 'substring', 'substr',
    'charAt', 'charCodeAt', 'concat', 'padStart', 'padEnd', 'repeat', 'replace', 'replaceAll', 'join',
    'localeCompare', 'toString', 'valueOf', 'toFixed', 'toPrecision', 'toLocaleString', 'toISOString',
    'getTime', 'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds'
]);

function isBuiltinCall(callPath) {
    const { callee } = callPath.node;
    if (!callee) {
        return false;
    }
    if (callee.type === 'Identifier') {
        return BUILTIN_FUNCTIONS.has(callee.name) && !callPath.scope.getBinding(callee.name);
    }
    if (!isMemberNode(callee) || callee.computed) {
        return false;
    }
    const root = rootOf(callee.object);
    if (root && root.type === 'Identifier') {
        if (BUILTIN_OBJECTS.has(root.name) && root === callee.object && !callPath.scope.getBinding(root.name)) {
            return true;
        }
        // a command, or a function of another file of the user's
        if (OXYGEN_NAMESPACES.has(root.name) || isUserBinding(callPath.scope.getBinding(root.name))) {
            return false;
        }
    }
    // `this.trim()` and `super.trim()` are methods of the user's own
    return callee.object.type !== 'ThisExpression' && callee.object.type !== 'Super' &&
        VALUE_METHODS.has(callee.property.name);
}

function needsAsync(fnPath, accessors) {
    const { node } = fnPath;
    // code generated by Babel (no location), e.g. the getters of `export { a } from './b'`, stays as it is
    if (node.async || !node.loc) {
        return !!node.async;
    }
    let found = false;
    const mark = (p) => {
        found = true;
        p.stop();
    };
    fnPath.traverse({
        Function(p) {
            p.skip();
        },
        AwaitExpression: mark,
        ForOfStatement(p) {
            if (p.node.await) {
                mark(p);
            }
        },
        'CallExpression|OptionalCallExpression|TaggedTemplateExpression'(p) {
            if (getAwaitableArrayMethod(p, accessors) || !isBuiltinCall(p)) {
                mark(p);
            }
        },
        'MemberExpression|OptionalMemberExpression'(p) {
            if (isAccessorRead(p, accessors)) {
                mark(p);
            }
        }
    });
    return found;
}

// Global module namespaces exposed to user scripts. Every command on one of these is
// async - either a built-in Oxygen command, or a page-object/support function, which
// this same transform also unconditionally marks async (see the FunctionDeclaration/
// FunctionExpression/ArrowFunctionExpression/ObjectMethod visitors below) - so a call to
// any of these can never safely be left un-awaited. 'po' covers the page-object namespace
// itself (e.g. po.encryption.getEncryptedValue(...)), not just its own commands.
const OXYGEN_NAMESPACES = new Set([
    'web', 'mob', 'win', 'log', 'assert', 'utils', 'db', 'http', 'email', 'eyes',
    'pdf', 'soap', 'serial', 'shell', 'mailinator', 'mongo', 'twilio', 'date', 'po'
]);

// true if `node` is a call whose callee is rooted at one of the namespaces above -
// web.click(...), log.info(...), po.encryption.getEncryptedValue(...), etc. - regardless
// of how many .property hops separate the root identifier from the call itself.
function isOxygenNamespaceCall(node) {
    const callee = rootOf(node.callee);
    return !!callee && callee.type === 'Identifier' && OXYGEN_NAMESPACES.has(callee.name);
}

// object/class methods with these `kind`s can never be declared `async`
// (constructors can't be async; getters/setters must return a value/accept a
// setter argument synchronously per the language spec) — marking one async,
// or awaiting a call inside one, is a syntax error.
function isNonAsyncableMethod(node) {
    return !!node && (node.kind === 'constructor' || node.kind === 'get' || node.kind === 'set');
}

// true if `node` is a direct call to the real, un-renamed `require(...)` —
// not `require.resolve(...)` (callee is a MemberExpression, not an Identifier)
// and not an already-rewritten call (see OXYGEN_REQUIRE_HELPER_NAME below).
function isRequireCall(node) {
    return !!node.callee && node.callee.type === 'Identifier' && node.callee.name === 'require' &&
        node.arguments.length >= 1;
}

const OXYGEN_REQUIRE_HELPER_NAME = '__oxygenRequire';

// Builds the runtime helper this plugin rewrites require() calls to go through
// (see the CallExpression visitor). It does the real, synchronous require(id)
// exactly as before, then — only if the result carries a `__ready` promise, i.e.
// it is still loading (see buildOxygenTopLevelHelperDecl) — returns that promise
// instead, resolving to the module once it's actually finished its top-level work.
// Anything else (npm packages, plain data/page-object files) is passed through.
// The module is read again once it is ready: a file that does `module.exports = {...}`
// after a command has replaced the object captured before that happened.
// A file which (indirectly) requires the one asking is not waited for: it is itself
// waiting for that require(), so neither would ever finish.
function buildOxygenRequireHelperDecl() {
    return babel.template.statement.ast(`
        function ${OXYGEN_REQUIRE_HELPER_NAME}(id) {
            var m = require(id);
            for (var p = module; p; p = p.parent) {
                if (p.exports === m) {
                    return m;
                }
            }
            if (m && m.__ready && typeof m.__ready.then === 'function') {
                return m.__ready.then(function () {
                    return require(id);
                });
            }
            return m;
        }
    `);
}

// true if `node` (a top-level statement of a Program) contains an Oxygen-namespace
// call directly at that top level — i.e. not nested inside any function, where it
// would already be safely awaited on its own.
function programHasTopLevelOxygenCall(programPath, accessors) {
    let found = false;
    programPath.traverse({
        Function(fnPath) {
            fnPath.skip();
        },
        // class property initializers / static blocks run when a class is instantiated or
        // defined, not when the file loads - handled (and rejected) by the CallExpression
        // visitor, never something the file's top level can be wrapped to await.
        'ClassProperty|ClassPrivateProperty|StaticBlock'(initPath) {
            initPath.skip();
        },
        'CallExpression|OptionalCallExpression'(callPath) {
            if (isOxygenNamespaceCall(callPath.node) || isUserFunctionCall(callPath) ||
                getAwaitableArrayMethod(callPath, accessors)) {
                found = true;
                callPath.stop();
            }
        }
    });
    return found;
}

const isRelativePath = (value) => typeof value === 'string' && /^\.{1,2}[\\/]/.test(value);

// true if the top level of the file loads another file rather than a package: `require('./x')`,
// `import x from './x'`, `export * from './x'` or a computed path. That file may still be loading
// (its own top level waiting for a command), so this one has to be able to wait for it.
function programLoadsUserFile(programPath) {
    const isPackageName = (node) => node.type === 'StringLiteral' &&
        !node.value.startsWith('.') && !nodePath.isAbsolute(node.value);
    let found = false;
    programPath.traverse({
        Function(fnPath) {
            fnPath.skip();
        },
        'ClassProperty|ClassPrivateProperty|StaticBlock'(initPath) {
            initPath.skip();
        },
        'ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration'(declPath) {
            found = found || (!!declPath.node.source && !isPackageName(declPath.node.source));
        },
        CallExpression(callPath) {
            found = found || (isRequireCall(callPath.node) && !isPackageName(callPath.node.arguments[0]));
        }
    });
    return found;
}

// true if the call is to a function of the user's own code: one declared in this file, or taken
// from another of the user's files (`import x from './x'`, `const { f } = require('./x')`).
// Every function in a script is made async (see the visitors below), so such a call returns a
// Promise even when the function does nothing asynchronous itself. At the top level of a support
// file the call must therefore be awaited - `const p = helpers.getFilePath('a.pfx')` used to leave
// a Promise in `p` - which is only possible once the top level is wrapped (see Program.enter).
function isUserFunctionCall(callPath) {
    const callee = rootOf(callPath.node.callee);
    if (!callee || callee.type !== 'Identifier') {
        return false;
    }
    return isUserBinding(callPath.scope.getBinding(callee.name));
}

function isUserBinding(binding) {
    if (!binding) {
        return false;
    }
    const bindingPath = binding.path;
    if (binding.kind === 'module') {
        return !!bindingPath.parent && bindingPath.parent.type === 'ImportDeclaration' &&
            isRelativePath(bindingPath.parent.source.value);
    }
    if (bindingPath.isFunctionDeclaration()) {
        return true;
    }
    if (bindingPath.isVariableDeclarator()) {
        let init = bindingPath.node.init;
        if (init && (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression')) {
            return true;
        }
        // by now the require() may have been rewritten to `await __oxygenRequire()` (see the CallExpression visitor)
        while (init && (init.type === 'MemberExpression' || init.type === 'AwaitExpression')) {
            init = init.type === 'AwaitExpression' ? init.argument : init.object;
        }
        return !!init && init.type === 'CallExpression' &&
            (isRequireCall(init) || init.callee.name === OXYGEN_REQUIRE_HELPER_NAME) &&
            init.arguments[0].type === 'StringLiteral' && isRelativePath(init.arguments[0].value);
    }
    return false;
}

// Helper functions @babel/plugin-transform-modules-commonjs injects at the top level of a
// file that uses `import x from` / `import * as x from` (e.g. `function _interopRequireDefault(e)
// { return e && e.__esModule ? e : { default: e }; }`). They are plain synchronous utilities
// called as `_x = _interopRequireDefault(require(...))` - marking one async turns the imported
// module into a Promise, so `x.default` is undefined and every use of it fails with
// "Cannot read properties of undefined". They aren't user code, so leave them (and their
// bodies) untouched.
const BABEL_MODULE_HELPERS = new Set([
    '_interopRequireDefault', '_interopRequireWildcard', '_getRequireWildcardCache'
]);

function isBabelModuleHelper(path) {
    return !!path.node.id && BABEL_MODULE_HELPERS.has(path.node.id.name) && path.parentPath.isProgram();
}

// true if the subtree at `path` contains a call outside any nested function.
function containsCall(path) {
    let found = false;
    path.traverse({
        Function(fnPath) {
            fnPath.skip();
        },
        CallExpression(callPath) {
            found = true;
            callPath.stop();
        }
    });
    return found || path.isCallExpression();
}

// Getters. `get tabList() { return web.findElements(...); }` worked in 1.x, where every command was
// synchronous. A getter can't be `async`, so it can't await its commands and it hands back a Promise,
// which is a surprise at `this.tabList.length`. The getter is rewritten to return a Promise on purpose
// (its body runs in an async arrow function, so the commands in it are awaited as anywhere else), and every
// read of a property with the name of such a getter - in this file and in the user's files it imports -
// is awaited: `(await this.tabList).length`. Awaiting something that is not a Promise changes nothing, so
// an unrelated property that happens to have the same name is harmless.
// `get #name` has the name '#name'
function accessorName(key) {
    if (key.type === 'PrivateName') {
        return '#' + key.id.name;
    }
    return key.type === 'Identifier' ? key.name : null;
}

// `path` is a member expression reading a property which may be a getter that runs commands
function isAccessorRead(path, getters) {
    const { node, parent, parentPath } = path;
    if (!getters || !getters.size || !node.loc || node.computed || node.object.type === 'Super' ||
        !getters.has(accessorName(node.property))) {
        return false;
    }
    return !(
        parentPath.isAwaitExpression() ||
        (isCallNode(parent) && parent.callee === node) ||
        (parent.type === 'AssignmentExpression' && parent.left === node) ||
        parent.type === 'UpdateExpression' ||
        (parent.type === 'UnaryExpression' && parent.operator === 'delete')
    );
}

function wrapGetterBody(path, t, getters) {
    const { node } = path;
    if (node.kind !== 'get' || node.__oxygenGetter || !needsAsync(path, getters)) {
        return;
    }
    const arrow = t.arrowFunctionExpression([], node.body, true);
    node.body = t.blockStatement([t.returnStatement(t.callExpression(arrow, []))]);
    node.__oxygenGetter = true;
}

const _getterScanCache = new Map(); // file -> { mtimeMs, getters, deps }

// the getters of one file - whether they call something, and which properties they read - and the files it imports
function scanForGetters(code, filename) {
    const getters = [];
    const deps = new Set();
    let ast;
    try {
        ast = babel.parseSync(code, {
            filename, sourceType: 'unambiguous', configFile: false, babelrc: false,
            parserOpts: { allowReturnOutsideFunction: true }
        });
    } catch (e) {
        return { getters, deps };
    }
    babel.traverse(ast, {
        'ClassMethod|ObjectMethod|ClassPrivateMethod'(path) {
            const name = !path.node.computed && accessorName(path.node.key);
            if (path.node.kind !== 'get' || !name) {
                return;
            }
            const reads = new Set();
            path.traverse({
                Function(fnPath) {
                    fnPath.skip();
                },
                'MemberExpression|OptionalMemberExpression'(memberPath) {
                    reads.add(accessorName(memberPath.node.property));
                }
            });
            getters.push({ name, calls: needsAsync(path), reads });
        },
        ImportDeclaration(path) {
            deps.add(path.node.source.value);
        },
        CallExpression(path) {
            if (isRequireCall(path.node) && path.node.arguments[0].type === 'StringLiteral') {
                deps.add(path.node.arguments[0].value);
            }
        }
    });
    return { getters, deps };
}

function resolveUserFile(fromFile, spec) {
    if (!isRelativePath(spec)) {
        return null;
    }
    const base = nodePath.resolve(nodePath.dirname(fromFile), spec);
    for (const candidate of [base, base + '.js', nodePath.join(base, 'index.js')]) {
        try {
            if (fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch (e) { /* try the next one */ }
    }
    return null;
}

// the names of the getters (see above) of a file and of the user's files it imports, directly or not
function collectAsyncGetterNames(code, filename) {
    const found = [];
    const visited = new Set([filename]);
    const walk = (file, source) => {
        let entry;
        if (source !== undefined) {
            entry = scanForGetters(source, file);
        } else {
            let mtimeMs;
            try {
                mtimeMs = fs.statSync(file).mtimeMs;
            } catch (e) {
                return;
            }
            entry = _getterScanCache.get(file);
            if (!entry || entry.mtimeMs !== mtimeMs) {
                entry = { mtimeMs, ...scanForGetters(fs.readFileSync(file, 'utf8'), file) };
                _getterScanCache.set(file, entry);
            }
        }
        found.push(...entry.getters);
        for (const spec of entry.deps) {
            const dep = resolveUserFile(file, spec);
            if (dep && !visited.has(dep) && !dep.includes('node_modules')) {
                visited.add(dep);
                walk(dep);
            }
        }
    };
    walk(filename, code);

    const names = new Set(found.filter(getter => getter.calls).map(getter => getter.name));
    // a getter that only reads such a getter (`get count() { return this.items.length; }`) has to wait too
    let size;
    do {
        size = names.size;
        for (const getter of found) {
            if ([...getter.reads].some(name => names.has(name))) {
                names.add(getter.name);
            }
        }
    } while (names.size > size);
    return names;
}

// an `await` can be put here: in an async function, or at a top level that gets wrapped in one
function canAwait(path, state) {
    const enclosing = path.findParent(p =>
        p.isFunction() || p.isClassProperty() || p.isClassPrivateProperty() || p.isStaticBlock());
    if (enclosing && !enclosing.isFunction()) {
        return false;
    }
    return enclosing ? !!enclosing.node.async : !!(state.opts.wrapInIIFE || state.wrapTopLevelInReady);
}

// `command().then(...)`, `.catch`, `.finally`: the script works with the Promise itself
function isPromiseChained(path) {
    const parent = path.parentPath;
    return path.key === 'object' && isMemberNode(parent.node) && !parent.node.computed &&
        ['then', 'catch', 'finally'].includes(parent.node.property.name) &&
        isCallNode(parent.parent) && parent.key === 'callee';
}

// `a?.b().c` becomes `(await a?.b())?.c`, so that a missing `a` still ends the whole chain
function keepShortCircuit(awaitPath) {
    const parent = awaitPath.parentPath;
    if ((parent.isOptionalMemberExpression() && awaitPath.key === 'object') ||
        (parent.isOptionalCallExpression() && awaitPath.key === 'callee')) {
        parent.node.optional = true;
    }
}

// replaces `path` with `await <node>`
function replaceWithAwait(path, node, t) {
    const original = path.node;
    const isOptional = path.isOptionalCallExpression() || path.isOptionalMemberExpression();
    const awaitExpr = t.awaitExpression(node);
    // copy source location so retainLines: true keeps it on the original line
    if (original.loc) {
        awaitExpr.loc = original.loc;
        awaitExpr.start = original.start;
        awaitExpr.end = original.end;
    }
    path.replaceWith(awaitExpr);
    if (isOptional) {
        keepShortCircuit(path);
    }
}

// Every call in a function is awaited, but `await` is a syntax error inside a parameter list
// ("Illegal await-expression in formal parameters of async function"), so a default value such
// as `function (d = date.fromNow('days', 0, 'DD.MM.yyyy')) {...}` made the whole file fail to
// compile. Move such defaults into the body, where they are evaluated the same way
// (`if (d === undefined) d = <default>`) and can be awaited. Once one parameter is moved, every
// later default is moved too, so a default that refers to an earlier parameter still sees its value.
function hoistParameterDefaults(path, t) {
    const node = path.node;
    const params = path.get('params');
    let hoisting = false;
    const prologue = [];
    params.forEach((paramPath, i) => {
        const param = paramPath.node;
        const isDefault = t.isAssignmentPattern(param);
        if (!hoisting) {
            if (!containsCall(paramPath)) {
                return;
            }
            hoisting = true;
        }
        else if (!isDefault) {
            return;
        }
        if (t.isRestElement(param) || !(isDefault || t.isObjectPattern(param) || t.isArrayPattern(param))) {
            throw buildUserCodeError(paramPath,
                'This command can\'t be used in a function\'s parameter list. ' +
                'Move it into the function body.');
        }
        const target = isDefault ? param.left : param;
        const value = isDefault ? param.right : null;
        let name = target;
        if (!t.isIdentifier(target)) {
            name = path.scope.generateUidIdentifier('param');
            prologue.push(t.variableDeclaration('var', [t.variableDeclarator(target, t.cloneNode(name))]));
        }
        node.params[i] = t.cloneNode(name);
        if (isDefault) {
            // inserted before the destructuring declaration (if any), so it sees the defaulted value
            const check = t.ifStatement(
                t.binaryExpression('===', t.cloneNode(name), t.unaryExpression('void', t.numericLiteral(0))),
                t.expressionStatement(t.assignmentExpression('=', t.cloneNode(name), value))
            );
            prologue.splice(t.isIdentifier(target) ? prologue.length : prologue.length - 1, 0, check);
        }
    });
    if (!prologue.length) {
        return;
    }
    if (t.isBlockStatement(node.body)) {
        node.body.body.unshift(...prologue);
    }
    else {
        node.body = t.blockStatement([...prologue, t.returnStatement(node.body)]);
        node.expression = false;
    }
}

// path.buildCodeFrameError() gives a readable message but no `.loc`, so Oxygen's error
// reporting (OxygenError.generateLocation) can't tell where in the user's file it happened and
// falls back to the first stack frame - which is this transformer, not the user's code.
const OXYGEN_TOP_LEVEL_HELPER_NAME = '__oxygenTopLevel';

// Runs the top level of a support file that has something to wait for (see Program.exit). The
// top level is a generator with a `yield` wherever there would be an `await`. While every yielded
// value is a plain value - a call to a helper that runs no commands - the file runs to the end
// synchronously, like any other require(), and gets no `__ready`. Only when a value really is a
// Promise (a command, or a function that runs commands) does the rest run asynchronously, and
// `module.exports.__ready` resolves once it is done. A plain require() made in the meantime gets the
// exports as they are at that moment: reading from them waits for nothing, so it fails with a clear
// error while the file is still loading, and reads the final exports (even if the file replaced
// `module.exports`) once it is done.
function buildOxygenTopLevelHelperDecl() {
    return babel.template.statement.ast(`
        function ${OXYGEN_TOP_LEVEL_HELPER_NAME}(mod, body, self) {
            var isThenable = function (v) {
                return !!v && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function';
            };
            var it = body.call(self);
            var step = it.next();
            while (!step.done && !isThenable(step.value)) {
                step = it.next(step.value);
            }
            if (step.done) {
                return;
            }
            var loading = true;
            var ready = (async function () {
                try {
                    while (!step.done) {
                        var value;
                        var failed = false;
                        try {
                            value = await step.value;
                        } catch (e) {
                            failed = true;
                            value = e;
                        }
                        step = failed ? it.throw(value) : it.next(value);
                    }
                } finally {
                    loading = false;
                    // loaded - a file requiring this one from now on has nothing to wait for
                    if (current && current.__ready === ready) {
                        delete current.__ready;
                    }
                }
            })();
            var current = mod.exports;
            if (!current || (typeof current !== 'object' && typeof current !== 'function')) {
                return;
            }
            current.__ready = ready;
            if (typeof current !== 'object') {
                return;
            }
            var placeholder = new Proxy(current, {
                get: function (target, key, receiver) {
                    if (typeof key === 'symbol' || key in target) {
                        return Reflect.get(target, key, receiver);
                    }
                    if (!loading) {
                        var final = mod.exports;
                        return final === placeholder ? undefined : final[key];
                    }
                    if (key === 'then' || key === 'toJSON' || key === 'constructor' || key === 'inspect' ||
                        key === 'default' || key.charAt(0) === '_' || key.charAt(0) === '$' || key.charAt(0) === '@') {
                        return undefined;
                    }
                    throw new Error(mod.filename + ' has not finished loading, so ' + key + ' is not there yet: its ' +
                        'top level waits for a command or for a function that runs commands. Require it ' +
                        'inside a function or from the test script, or move that call at its top level ' +
                        'into a function.');
                }
            });
            mod.exports = placeholder;
        }
    `);
}

function buildUserCodeError(path, message) {
    const err = path.buildCodeFrameError(message);
    if (path.node.loc && path.node.loc.start) {
        err.loc = path.node.loc.start;
    }
    return err;
}

function createAsyncTransformPlugin() {
    return ({ types: t }) => {
        const makeAsync = (path, state) => {
            const { node } = path;
            if (!needsAsync(path, state.asyncGetters)) {
                return;
            }
            // whoever iterates can't wait: with an async iterator, spreading the object would never end
            if (node.generator && node.computed && isMemberNode(node.key) && node.key.object.name === 'Symbol' &&
                node.key.property.name === 'iterator') {
                throw buildUserCodeError(path,
                    'Commands can\'t be used in [Symbol.iterator]. Return an array from a method instead.');
            }
            hoistParameterDefaults(path, t);
            node.async = true;
        };
        const visitFunction = (path, state) => {
            if (isBabelModuleHelper(path) || isBrowserExecuteCallback(path) ||
                isSyncArrayCallback(path, state.asyncGetters)) {
                path.skip();
                return;
            }
            makeAsync(path, state);
        };
        // ES2015 method-shorthand syntax (`{ foo() {...} }` in an object literal, or a method inside a
        // `class`) is represented by Babel as ObjectMethod/ClassMethod/ClassPrivateMethod - different node
        // types than FunctionExpression/ArrowFunctionExpression, so they need their own visitor.
        const visitMethod = (path, state) => {
            wrapGetterBody(path, t, state.asyncGetters);
            if (isNonAsyncableMethod(path.node)) return;
            makeAsync(path, state);
        };
        return {
            visitor: {
                FunctionDeclaration: visitFunction,
                FunctionExpression: visitFunction,
                ArrowFunctionExpression: visitFunction,
                ObjectMethod: visitMethod,
                ClassMethod: visitMethod,
                ClassPrivateMethod: visitMethod,
                'MemberExpression|OptionalMemberExpression'(path, state) {
                    if (!isAccessorRead(path, state.asyncGetters) || isPromiseChained(path) || !canAwait(path, state)) {
                        return;
                    }
                    replaceWithAwait(path, path.node, t);
                    path.skip();
                },
                'CallExpression|OptionalCallExpression|TaggedTemplateExpression'(path, state) {
                    if (path.parentPath.isAwaitExpression() || isPromiseChained(path)) return;
                    // `new (foo())` is left alone; the arguments of `new` are awaited like any other
                    if (path.parentPath.isNewExpression() && path.key === 'callee') return;
                // A class property initializer (`_otpInput = web.findElements(...)`) or static
                // block is not an async context: `await` there is a syntax error that makes the
                // whole file fail to compile, and leaving the call un-awaited would silently
                // store a Promise in place of the value. An Oxygen command is always async, so
                // reject it with a pointer to the line. A function in between (an arrow-function
                // property, a method) is a normal async context and is handled below.
                    const enclosing = path.findParent(p =>
                    p.isFunction() || p.isClassProperty() || p.isClassPrivateProperty() || p.isStaticBlock());
                    if (enclosing && !enclosing.isFunction()) {
                        if (isOxygenNamespaceCall(path.node)) {
                            throw buildUserCodeError(path,
                            'This command can\'t be used in a class property - only inside a method. ' +
                            'Move it into a method and call that method where you need the value.'
                        );
                        }
                        return;
                    }
                // files that keep their own module.exports (page objects / support
                // files, wrapInIIFE === false) never get their top level wrapped in
                // an async IIFE, UNLESS their top level contains an Oxygen call (see
                // Program.enter below, which wraps exactly that case into
                // `module.exports.__ready = (async () => {...})()`) — awaiting a call
                // sitting directly at an otherwise-unwrapped top level would introduce
                // genuine top-level await, turning the compiled file into an ES module
                // and breaking any later synchronous require() of it
                // (ERR_REQUIRE_ASYNC_MODULE). Constructors, getters, setters and functions
                // with nothing to wait for aren't async, so nothing is awaited in them.
                    const functionParent = path.getFunctionParent();
                    const willBeAwaited = canAwait(path, state);
                // require() itself is never async - but the module it returns may carry
                // a `__ready` promise (see Program.enter) that isn't actually settled
                // yet. Route through a helper that awaits `__ready` when present, but
                // only where the result of doing so will actually be awaited below -
                // otherwise (a require() that stays un-awaited, same as before) the
                // helper could hand back a raw, unresolved Promise in place of the
                // module object it used to return synchronously, which is worse than
                // today's behavior, not better.
                    if (willBeAwaited && isRequireCall(path.node)) {
                        path.node.callee = t.identifier(OXYGEN_REQUIRE_HELPER_NAME);
                        state.needsOxygenRequireHelper = true;
                    }
                    if (!willBeAwaited) {
                        if (!state.opts.wrapInIIFE && !functionParent && isOxygenNamespaceCall(path.node)) {
                        // Defensive fallback: Program.enter (below) wraps any file whose
                        // top level contains an Oxygen call, which should make this
                        // unreachable in practice - but fail loudly rather than silently
                        // hand back an unresolved Promise if some case slips through.
                            throw buildUserCodeError(path,
                            'This command can\'t be used here - only inside a function. Move it into a ' +
                            'function (e.g. module.exports.myFunction = () => { ... }), then call that ' +
                            'function from your test.'
                        );
                        }
                        return;
                    }
                    const arrayMethod = getAwaitableArrayMethod(path, state.asyncGetters);
                    if (!arrayMethod) {
                        replaceWithAwait(path, t.cloneNode(path.node), t);
                        return;
                    }
                    const { callee, arguments: args } = path.node;
                    const isOptional = path.isOptionalCallExpression();
                    const isArrayFrom = callee.property.name === 'from';
                    const list = isArrayFrom ? t.callExpression(callee, [args[0]]) : callee.object;
                    const [callback, thisArg] = isArrayFrom ? args.slice(1) : args;
                    let helperCall;
                    if (arrayMethod === 'forEach') {
                        state.needsOxygenForEachHelper = true;
                        const optionalArgs = isOptional ? [thisArg || t.identifier('undefined'), t.booleanLiteral(true)] :
                        thisArg ? [thisArg] : [];
                        helperCall = t.callExpression(t.identifier(OXYGEN_FOREACH_HELPER_NAME),
                        [list, callback, ...optionalArgs]);
                    } else {
                        state.needsOxygenArrayHelper = true;
                        helperCall = t.callExpression(t.identifier(OXYGEN_ARRAY_HELPER_NAME), [
                        t.stringLiteral((isOptional ? '?' : '') + arrayMethod), list, callback,
                        ...(thisArg ? [thisArg] : [])
                        ]);
                    }
                    replaceWithAwait(path, helperCall, t);
                },
                Program: {
                    enter(path, state) {
                        state.asyncGetters = collectAsyncGetterNames(state.file.code, state.filename || state.file.opts.filename);
                    // wrapInIIFE files (test entry scripts) get their whole top level
                    // wrapped unconditionally in Program.exit below - nothing to do here.
                        if (state.opts.wrapInIIFE) return;
                    // A support/page-object file (wrapInIIFE === false) normally keeps its
                    // top level exactly as written, running synchronously the instant
                    // require() loads it - that's what lets require() stay synchronous.
                    // But if that top level itself calls into an Oxygen namespace, the
                    // call can never safely be left un-awaited (see the CallExpression
                    // visitor above), so instead wrap the whole top level in an async
                    // IIFE and hand callers a promise to wait on: any require()'d module
                    // exposing `module.exports.__ready` isn't fully populated until that
                    // promise resolves. Only decided here (so the CallExpression visitor
                    // knows these calls will end up inside an async function and can be
                    // awaited); the wrapping itself happens in Program.exit, after the
                    // commonjs plugin has converted any import/export statements - wrapping
                    // here would bury them inside the function, where they are invalid.
                        state.wrapTopLevelInReady = programHasTopLevelOxygenCall(path, state.asyncGetters) || programLoadsUserFile(path);
                    },
                    exit(path, state) {
                    // `import x from './y'` becomes a plain top-level require() only here, when
                    // the commonjs plugin runs its own Program.exit - after the CallExpression
                    // visitor has already finished, so it never saw these. When this file's top
                    // level is about to be wrapped in an async function, route them through the
                    // same __ready-aware helper as hand-written require() calls.
                        if (state.opts.wrapInIIFE || state.wrapTopLevelInReady) {
                            path.traverse({
                                Function(fnPath) {
                                    fnPath.skip();
                                },
                                CallExpression(callPath) {
                                    if (callPath.parentPath.isAwaitExpression() || !isRequireCall(callPath.node)) {
                                        return;
                                    }
                                    callPath.node.callee = t.identifier(OXYGEN_REQUIRE_HELPER_NAME);
                                    state.needsOxygenRequireHelper = true;
                                    callPath.replaceWith(t.awaitExpression(callPath.node));
                                    callPath.skip();
                                }
                            });
                        }
                        if (state.needsOxygenRequireHelper) {
                            path.node.body.unshift(buildOxygenRequireHelperDecl());
                        }
                        if (state.needsOxygenForEachHelper) {
                            path.node.body.unshift(buildOxygenForEachHelperDecl());
                        }
                        if (state.needsOxygenArrayHelper) {
                            path.node.body.unshift(buildOxygenArrayHelperDecl());
                        }
                        if (!state.opts.wrapInIIFE) {
                            if (state.wrapTopLevelInReady) {
                                // Not an async function: that would delay the exports even when every
                                // call returns a plain value. A generator lets the helper above run it
                                // synchronously until something really returns a Promise.
                                path.traverse({
                                    Function(fnPath) {
                                        fnPath.skip();
                                    },
                                    AwaitExpression(awaitPath) {
                                        const yieldExpr = t.yieldExpression(awaitPath.node.argument);
                                        yieldExpr.loc = awaitPath.node.loc;
                                        awaitPath.replaceWith(yieldExpr);
                                    }
                                });
                                const topLevel = t.functionExpression(null, [], t.blockStatement([...path.node.body]), true);
                                path.node.body = [
                                    buildOxygenTopLevelHelperDecl(),
                                    t.expressionStatement(t.callExpression(t.identifier(OXYGEN_TOP_LEVEL_HELPER_NAME),
                                        [t.identifier('module'), topLevel, t.thisExpression()]))
                                ];
                            }
                            return;
                        }
                        const body = [...path.node.body];
                        const asyncIIFE = t.callExpression(
                        t.arrowFunctionExpression([], t.blockStatement(body), true),
                        []
                    );
                        const exportStmt = t.expressionStatement(
                        t.assignmentExpression('=',
                            t.memberExpression(t.identifier('module'), t.identifier('exports')),
                            asyncIIFE
                        )
                    );
                        path.node.body = [exportStmt];
                    }
                }
            }
        };
    };
}

// Transformed output per file, reused while the file content is unchanged. User files are
// re-required on every iteration (so each one gets fresh module instances); without this,
// every iteration re-ran Babel over the whole project.
const _transformCache = new Map();

function transform(code, filename, wrapInIIFE = true) {
    const cacheKey = `${filename}\0${wrapInIIFE}`;
    const hash = crypto.createHash('sha1').update(code).digest('hex');
    const cached = _transformCache.get(cacheKey);
    if (cached && cached.hash === hash) {
        return cached.code;
    }
    const transformed = _transform(code, filename, wrapInIIFE);
    _transformCache.set(cacheKey, { hash, code: transformed });
    return transformed;
}

function _transform(code, filename, wrapInIIFE) {
    try {
        const result = babel.transformSync(code, {
            filename,
            // 'unambiguous' lets Babel parse either plain CommonJS scripts (require()/
            // module.exports, the common case) or ES module syntax (import/export) in the
            // same file, detected from whichever the file actually uses - 'script' rejected
            // import/export outright ("'import' and 'export' may appear only with
            // sourceType: 'module'"), which broke any test or page-object file written with
            // ES module syntax instead of require()/module.exports.
            sourceType: 'unambiguous',
            parserOpts: {
                // top-level return is valid in CommonJS module context and inside our async IIFE wrapper
                allowReturnOutsideFunction: true,
            },
            plugins: [
                // mod._compile() below always runs the *output* as CommonJS - it has no
                // knowledge of ES modules at all - so import/export need to actually be
                // converted to require()/exports.x, not just parsed. Without this, a file
                // using import/export would parse fine now but throw "Cannot use import
                // statement outside a module" the moment Node tried to run the transformed
                // output.
                // Passed as the already-require()'d module, not the plugin's name string -
                // Babel resolves name strings by searching the filesystem starting from the
                // *calling test project's* cwd (since that's process.cwd() when this runs),
                // not from oxygen-cli's own install location, so it can't find its own
                // dependency there even though it's genuinely installed. Passing the resolved
                // module directly sidesteps that resolution entirely.
                modulesCommonjsPlugin,
                [createAsyncTransformPlugin(), { wrapInIIFE }]
            ],
            sourceMaps: 'inline',
            retainLines: true,
            configFile: false,
            babelrc: false,
            // the code-frame babel embeds in parse SyntaxError.message is
            // colorized with ANSI escape codes by default (meant for a
            // terminal) — those end up as raw control characters in any
            // downstream consumer that isn't a terminal (e.g. a JSON
            // payload sent to a backend), so disable colorization here and
            // keep only the plain-text preview
            highlightCode: false,
        });
        return result.code;
    } catch (e) {
        // babel doesn't reliably set .filename on its own parse SyntaxError
        // across versions/configs — set it explicitly so error reporting
        // (OxygenError.generateLocation) can point at the actual user script
        // instead of falling back to a stack scan. That fallback can't find
        // this file anyway, since it was parsed from a string, not require()'d
        // as a module, so it never appears in any stack trace.
        if (e && !e.filename) {
            e.filename = filename;
        }
        throw e;
    }
}

let _originalJsExtension = null;

// cwd is unused for gating which files get transformed (see _hookHandler) but
// kept in the signature since callers already pass it and a future use may
// need it again.
function installRequireHook(cwd) { // eslint-disable-line no-unused-vars
    _originalJsExtension = Module._extensions['.js'];
    Module._extensions['.js'] = _hookHandler;
}

function uninstallRequireHook() {
    if (_originalJsExtension) {
        Module._extensions['.js'] = _originalJsExtension;
        _originalJsExtension = null;
    }
}

function _hookHandler(mod, filename) {
    // transform any user-authored file, regardless of where it lives on disk
    // (not just inside the test project's cwd) — page-object/support files
    // are commonly kept in a shared location outside the project folder
    // (e.g. a different drive or a company-wide base-functions repo), and
    // previously such files silently loaded untransformed: every await this
    // system relies on to keep command execution correctly sequenced was
    // missing, causing MODULE_NOT_INITIALIZED_ERROR ("Missing web.init()"),
    // stray Promise objects ending up in place of resolved values, etc.
    // node_modules is still excluded — third-party package internals aren't
    // meant to go through this transform.
    if (!filename.includes('node_modules')) {
        const code = fs.readFileSync(filename, 'utf8');
        // scripts that export an object/function keep their module.exports — only transform their internals.
        // Matches both whole-object assignment (`module.exports = {...}`) and
        // per-property assignment (`module.exports.foo = ...` / `exports.foo = ...`,
        // a common pattern in page-object/support files) — requiring only the
        // exact `module.exports =` form previously missed the per-property style,
        // causing the whole file to be wrapped in an async IIFE whose Promise
        // return value overwrote every property assigned inside it, so requiring
        // the file back gave an object full of `undefined`s. Also matches ES `export`
        // syntax (`export class Foo`, `export default`, `export const x = ...`, `export
        // { x }`) for the same reason - a support file written with ES exports gets
        // converted to exports.x assignments by the commonjs-modules plugin, and those
        // need the same protection from being wrapped and overwritten.
        const hasModuleExports = /\bmodule\.exports\b|\bexports\s*\.\s*\w+\s*=|^\s*export\b/m.test(code);
        const transformed = transform(code, filename, !hasModuleExports);
        mod._compile(transformed, filename);
    } else {
        _originalJsExtension(mod, filename);
    }
}

module.exports = { transform, installRequireHook, uninstallRequireHook };
