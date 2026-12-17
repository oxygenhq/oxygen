const babel = require('@babel/core');
const modulesCommonjsPlugin = require('@babel/plugin-transform-modules-commonjs');
const crypto = require('crypto');
const fs = require('fs');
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
    if (!parent || parent.type !== 'CallExpression') {
        return false;
    }
    if (!parent.arguments.includes(path.node)) {
        return false;
    }
    const callee = parent.callee;
    if (!callee || callee.type !== 'MemberExpression') {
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

function isSyncArrayCallback(path) {
    const parent = path.parent;
    if (!parent || parent.type !== 'CallExpression') {
        return false;
    }
    if (!parent.arguments.includes(path.node)) {
        return false;
    }
    const callee = parent.callee;
    if (!callee || callee.type !== 'MemberExpression') {
        return false;
    }
    const propertyName = callee.property && (callee.property.name || callee.property.value);
    // a forEach callback that calls anything is kept async and driven by __oxygenForEach (see below)
    if (path.listKey === 'arguments' && path.key === 0 && isAwaitableForEachCall(path.parentPath)) {
        return false;
    }
    return SYNC_ARRAY_CALLBACK_METHODS.has(propertyName);
}

// `list.forEach(function (el) { ... web.getText(el) ... })`. In Oxygen 1.x every command was
// synchronous, so a forEach over findElements() results just worked. Now each command is async,
// and forEach neither waits for its callback nor uses what it returns: the commands ran out of
// order, a command's result was a Promise, and its failure was never reported. Unlike map/filter/...
// forEach returns nothing, so the whole call can instead be replaced with a helper that runs the
// (now async) callback for each element, one after another, and is awaited - what a for-of loop does.
// Only done when the callback calls something: one that doesn't (`list.forEach(x => sum += x)`)
// stays as written.
function isAwaitableForEachCall(callPath) {
    const node = callPath.node;
    if (!node || node.type !== 'CallExpression' || node.arguments.length < 1 || node.arguments.length > 2) {
        return false;
    }
    const callee = node.callee;
    if (!callee || callee.type !== 'MemberExpression' || callee.computed ||
        !callee.property || callee.property.name !== 'forEach') {
        return false;
    }
    const callback = node.arguments[0];
    if (!callback || (callback.type !== 'FunctionExpression' && callback.type !== 'ArrowFunctionExpression') ||
        callback.generator || callback.async) {
        return false;
    }
    let found = false;
    callPath.get('arguments.0').traverse({
        CallExpression(inner) {
            found = true;
            inner.stop();
        }
    });
    return found;
}

const OXYGEN_FOREACH_HELPER_NAME = '__oxygenForEach';

function buildOxygenForEachHelperDecl() {
    // Array.prototype.forEach semantics (skips holes, passes (item, index, list), thisArg), but waits
    // for each call. Anything that is not an array (Map, Set, ...) keeps its own forEach, and all
    // of its callbacks are awaited together.
    return babel.template.statement.ast(`
        async function ${OXYGEN_FOREACH_HELPER_NAME}(list, callback, thisArg) {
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
    let callee = node.callee;
    while (callee && callee.type === 'MemberExpression') {
        callee = callee.object;
    }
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
// exactly as before, then — only if the result carries a `__ready` promise (see
// the Program.enter wrapping below) — returns that promise instead, resolving to
// the module once it's actually finished its top-level work. Ordinary requires
// (npm packages, plain data/page-object files with no top-level Oxygen calls)
// have no `__ready`, so this is a transparent passthrough for them.
function buildOxygenRequireHelperDecl(t) {
    const idParam = t.identifier('id');
    const mVar = t.identifier('m');
    const mDecl = t.variableDeclaration('var', [
        t.variableDeclarator(mVar, t.callExpression(t.identifier('require'), [idParam]))
    ]);
    const readyMember = t.memberExpression(mVar, t.identifier('__ready'));
    const thenMember = t.memberExpression(readyMember, t.identifier('then'));
    const condition = t.logicalExpression('&&',
        t.logicalExpression('&&',
            mVar,
            t.binaryExpression('===', t.unaryExpression('typeof', mVar), t.stringLiteral('object'))
        ),
        t.logicalExpression('&&',
            readyMember,
            t.binaryExpression('===', t.unaryExpression('typeof', thenMember), t.stringLiteral('function'))
        )
    );
    // The module is read again once it is ready: a file that does `module.exports = {...}` in its (now
    // async) top level has replaced the object `m` that was captured before that happened.
    const thenCallback = t.functionExpression(null, [], t.blockStatement([
        t.returnStatement(t.callExpression(t.identifier('require'), [t.cloneNode(idParam)]))
    ]));
    const ifStmt = t.ifStatement(
        condition,
        t.blockStatement([t.returnStatement(t.callExpression(thenMember, [thenCallback]))])
    );
    return t.functionDeclaration(
        t.identifier(OXYGEN_REQUIRE_HELPER_NAME),
        [idParam],
        t.blockStatement([mDecl, ifStmt, t.returnStatement(mVar)])
    );
}

// true if `node` (a top-level statement of a Program) contains an Oxygen-namespace
// call directly at that top level — i.e. not nested inside any function, where it
// would already be safely awaited on its own.
function programHasTopLevelOxygenCall(programPath) {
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
        CallExpression(callPath) {
            if (isOxygenNamespaceCall(callPath.node) || isUserFunctionCall(callPath)) {
                found = true;
                callPath.stop();
            }
        }
    });
    return found;
}

const isRelativePath = (value) => typeof value === 'string' && /^\.{1,2}[\\/]/.test(value);

// true if the call is to a function of the user's own code: one declared in this file, or taken
// from another of the user's files (`import x from './x'`, `const { f } = require('./x')`).
// Every function in a script is made async (see the visitors below), so such a call returns a
// Promise even when the function does nothing asynchronous itself. At the top level of a support
// file the call must therefore be awaited - `const p = helpers.getFilePath('a.pfx')` used to leave
// a Promise in `p` - which is only possible once the top level is wrapped (see Program.enter).
function isUserFunctionCall(callPath) {
    let callee = callPath.node.callee;
    while (callee && callee.type === 'MemberExpression') {
        callee = callee.object;
    }
    if (!callee || callee.type !== 'Identifier') {
        return false;
    }
    const binding = callPath.scope.getBinding(callee.name);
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
        while (init && init.type === 'MemberExpression') {
            init = init.object;
        }
        return !!init && init.type === 'CallExpression' && isRequireCall(init) &&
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
function buildUserCodeError(path, message) {
    const err = path.buildCodeFrameError(message);
    if (path.node.loc && path.node.loc.start) {
        err.loc = path.node.loc.start;
    }
    return err;
}

function createAsyncTransformPlugin() {
    return ({ types: t }) => ({
        visitor: {
            FunctionDeclaration(path) {
                if (isBabelModuleHelper(path)) { path.skip(); return; }
                if (isBrowserExecuteCallback(path) || isSyncArrayCallback(path)) { path.skip(); return; }
                hoistParameterDefaults(path, t);
                if (!path.node.async) path.node.async = true;
            },
            FunctionExpression(path) {
                if (isBrowserExecuteCallback(path) || isSyncArrayCallback(path)) { path.skip(); return; }
                hoistParameterDefaults(path, t);
                if (!path.node.async) path.node.async = true;
            },
            ArrowFunctionExpression(path) {
                if (isBrowserExecuteCallback(path) || isSyncArrayCallback(path)) { path.skip(); return; }
                hoistParameterDefaults(path, t);
                if (!path.node.async) path.node.async = true;
            },
            // ES2015 method-shorthand syntax (`{ foo() {...} }` in an object
            // literal, or a method inside a `class`) is represented by Babel as
            // ObjectMethod/ClassMethod/ClassPrivateMethod — a different node type
            // than FunctionExpression/ArrowFunctionExpression above, so it needs
            // its own visitor. Without this, such a method never gets marked
            // async, yet calls inside it still get wrapped in `await` by the
            // CallExpression visitor below (which only checks for *any* enclosing
            // function, not specifically an async-eligible one) — producing
            // "await is only valid in async functions" at runtime.
            ObjectMethod(path) {
                if (isNonAsyncableMethod(path.node)) return;
                if (isBrowserExecuteCallback(path) || isSyncArrayCallback(path)) { path.skip(); return; }
                hoistParameterDefaults(path, t);
                if (!path.node.async) path.node.async = true;
            },
            ClassMethod(path) {
                if (isNonAsyncableMethod(path.node)) return;
                hoistParameterDefaults(path, t);
                if (!path.node.async) path.node.async = true;
            },
            ClassPrivateMethod(path) {
                if (isNonAsyncableMethod(path.node)) return;
                hoistParameterDefaults(path, t);
                if (!path.node.async) path.node.async = true;
            },
            CallExpression(path, state) {
                if (path.parentPath.isAwaitExpression()) return;
                // don't await constructor arguments
                if (path.parentPath.isNewExpression()) return;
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
                // (ERR_REQUIRE_ASYNC_MODULE). Calls inside nested functions, or inside
                // a Program.enter-wrapped top level, are unaffected — both have a real
                // function parent to await inside.
                const functionParent = path.getFunctionParent();
                const nonAsyncable = !!functionParent && isNonAsyncableMethod(functionParent.node);
                const willBeAwaited = (state.opts.wrapInIIFE || state.wrapTopLevelInReady || !!functionParent) && !nonAsyncable;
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
                if (isAwaitableForEachCall(path)) {
                    const [callback, thisArg] = path.node.arguments;
                    state.needsOxygenForEachHelper = true;
                    const helperCall = t.callExpression(t.identifier(OXYGEN_FOREACH_HELPER_NAME),
                        [path.node.callee.object, callback, ...(thisArg ? [thisArg] : [])]);
                    const forEachAwait = t.awaitExpression(helperCall);
                    if (path.node.loc) {
                        forEachAwait.loc = path.node.loc;
                        forEachAwait.start = path.node.start;
                        forEachAwait.end = path.node.end;
                    }
                    path.replaceWith(forEachAwait);
                    return;
                }
                const awaitExpr = t.awaitExpression(t.cloneNode(path.node));
                // copy source location so retainLines: true keeps it on the original line
                if (path.node.loc) {
                    awaitExpr.loc = path.node.loc;
                    awaitExpr.start = path.node.start;
                    awaitExpr.end = path.node.end;
                }
                path.replaceWith(awaitExpr);
            },
            Program: {
                enter(path, state) {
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
                    state.wrapTopLevelInReady = programHasTopLevelOxygenCall(path);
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
                        path.node.body.unshift(buildOxygenRequireHelperDecl(t));
                    }
                    if (state.needsOxygenForEachHelper) {
                        path.node.body.unshift(buildOxygenForEachHelperDecl());
                    }
                    if (!state.opts.wrapInIIFE) {
                        if (state.wrapTopLevelInReady) {
                            const readyBody = [...path.node.body];
                            const readyIIFE = t.callExpression(
                                t.arrowFunctionExpression([], t.blockStatement(readyBody), true),
                                []
                            );
                            path.node.body = [t.expressionStatement(
                                t.assignmentExpression('=',
                                    t.memberExpression(
                                        t.memberExpression(t.identifier('module'), t.identifier('exports')),
                                        t.identifier('__ready')
                                    ),
                                    readyIIFE
                                )
                            )];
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
    });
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
