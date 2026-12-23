// Runs against the compiled build (npm run compile), with Node's built-in test runner:
//   node --test test/scriptTransformer.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { transform } = require('../build/core/scriptTransformer');

// runs a transformed test script; every command of the fake `web` is async and takes a different time
async function run(script) {
    const out = [];
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const web = {
        getText: async (el) => { await sleep(el.delay); out.push('got ' + el.name); return el.name; },
        click: async (el) => { await sleep(el.delay); out.push('click ' + el.name); }
    };
    const log = { info: async (msg) => { out.push(msg); } };
    const els = [{ name: 'a', delay: 30 }, { name: 'b', delay: 1 }, { name: 'c', delay: 10 }];
    const module = {};
    new Function('module', 'web', 'log', 'els', transform(script, 'test.js', true))(module, web, log, els);
    await module.exports;
    return out;
}

test('forEach waits for the commands in its callback, one element after another', async () => {
    const out = await run(`
        els.forEach(function (el) { log.info('text: ' + web.getText(el)); });
        log.info('after');
    `);
    assert.deepStrictEqual(out, ['got a', 'text: a', 'got b', 'text: b', 'got c', 'text: c', 'after']);
});

test('forEach with an arrow function, the index and thisArg', async () => {
    const out = await run(`
        els.forEach(function (el, i, list) { web.click(el); log.info(i + '/' + list.length + ' ' + this.tag); }, { tag: 'T' });
    `);
    assert.deepStrictEqual(out, ['click a', '0/3 T', 'click b', '1/3 T', 'click c', '2/3 T']);
});

test('forEach whose callback calls nothing is left alone', () => {
    const code = transform('var s = 0; [1, 2].forEach(x => s += x);', 'test.js', true);
    assert.ok(!code.includes('__oxygenForEach'));
});

test('forEach over a Map still works', async () => {
    const out = await run(`
        new Map([['k', els[0]]]).forEach((el) => { web.click(el); });
        log.info('after');
    `);
    assert.deepStrictEqual(out, ['click a', 'after']);
});

test('an error in the callback fails the script', async () => {
    await assert.rejects(run(`els.forEach(function (el) { throw new Error('boom ' + el.name); });`), /boom a/);
});

test('map, filter and sort callbacks are still not made async', () => {
    const code = transform('var r = els.filter(e => e.ok).sort((a, b) => a.n - b.n);', 'test.js', true);
    // (the script itself is wrapped in an async arrow function with no parameters)
    assert.ok(!/async \(\w/.test(code) && !code.includes('async function'));
});

// a support file that calls a function of another file at its top level, as in
//   import fileServices from '../common/file-services';
//   const filePath = fileServices.getBrowseFilePath('a.pfx');
test('a top-level call to a function of the user\'s own files is awaited in a support file', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { installRequireHook, uninstallRequireHook } = require('../build/core/scriptTransformer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-transformer-'));
    try {
        fs.writeFileSync(path.join(dir, 'helpers.js'),
            'function double(x) { return x * 2; }\nconst base = double(21);\nmodule.exports = { base, double };\n');
        fs.writeFileSync(path.join(dir, 'base.js'),
            "import helpers from './helpers';\nconst value = helpers.double(4);\nexport const creds = { value, base: helpers.base };\n");
        fs.writeFileSync(path.join(dir, 'main.js'),
            "const helpers = require('./helpers');\nconst { creds } = require('./base');\nglobal.__got = [helpers.base, creds.value, creds.base];\n");
        const main = path.join(dir, 'main.js');
        installRequireHook(dir);
        try {
            // a test script (no exports) is wrapped, so its requires wait for the support files
            await require(main);
            assert.deepStrictEqual(global.__got, [42, 8, 42]);
        } finally {
            delete global.__got;
            uninstallRequireHook();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('forEach with a named function or an async callback waits for each element too', async () => {
    const out = await run(`
        function clickEl(el) { web.click(el); }
        els.forEach(clickEl);
        els.forEach(async el => { await web.click(el); log.info('async ' + el.name); });
        log.info('after');
    `);
    assert.deepStrictEqual(out, [
        'click a', 'click b', 'click c',
        'click a', 'async a', 'click b', 'async b', 'click c', 'async c',
        'after'
    ]);
});

test('find, findIndex, some, every, filter and map wait for the commands in their callbacks', async () => {
    const out = await run(`
        var found = els.find(el => web.getText(el) == 'b');
        var missing = els.find(el => web.getText(el) == 'zzz');
        var index = els.findIndex(el => web.getText(el) == 'c');
        var some = els.some(el => web.getText(el) == 'a');
        var every = els.every(el => web.getText(el) != 'a');
        var kept = els.filter(el => web.getText(el) != 'b');
        var mapped = els.map(el => web.getText(el));
        log.info(JSON.stringify([found && found.name, missing, index, some, every, kept.map(e => e.name), mapped]));
    `);
    assert.deepStrictEqual(JSON.parse(out[out.length - 1]), ['b', null, 2, true, false, ['a', 'c'], ['a', 'b', 'c']].map(
        (x, i) => i === 1 ? null : x));
});

test('find stops at the first match', async () => {
    const out = await run(`var el = els.find(e => web.getText(e) == 'a');`);
    assert.deepStrictEqual(out, ['got a']);
});

test('a class method that finds an element by its text, as in a page object', async () => {
    const out = await run(`
        class Page {
            tabs() { return els; }
            selectTab(name) { return this.tabs().find(tab => web.getText(tab) == name); }
        }
        var tab = new Page().selectTab('c');
        log.info('selected ' + tab.name);
    `);
    assert.strictEqual(out[out.length - 1], 'selected c');
});

test('callbacks without commands, sort and reduce are left alone', () => {
    const code = transform('var r = els.map(e => e.n * 2).filter(n => n > 1).sort((a, b) => a - b).reduce((s, n) => s + n, 0);', 'test.js', true);
    assert.ok(!code.includes('__oxygenArray'));
});

test('a getter that calls commands is awaited where it is read, in this file and in imported ones', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { installRequireHook, uninstallRequireHook } = require('../build/core/scriptTransformer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-transformer-'));
    global.__fake = { items: async () => ['a', 'b', 'c'], title: async () => ' T ' };
    try {
        fs.writeFileSync(path.join(dir, 'base-page.js'), [
            'export class BasePage {',
            "    get plain() { return 'p'; }",
            '    get items() { return __fake.items(); }',
            '    get title() { const t = __fake.title(); return t.trim(); }',
            '}'
        ].join('\n'));
        fs.writeFileSync(path.join(dir, 'child-page.js'), [
            "import { BasePage } from './base-page';",
            'export class ChildPage extends BasePage {',
            '    async count() { return this.items.length; }',
            '}'
        ].join('\n'));
        fs.writeFileSync(path.join(dir, 'main.js'), [
            "const { ChildPage } = require('./child-page');",
            'const page = new ChildPage();',
            'global.__got = [page.items.length, page.title, page.plain, await page.count()];'
        ].join('\n').replace('await page.count()', 'page.count()'));
        installRequireHook(dir);
        try {
            await require(path.join(dir, 'main.js'));
            assert.deepStrictEqual(global.__got, [3, 'T', 'p', 3]);
        } finally {
            uninstallRequireHook();
        }
    } finally {
        delete global.__got;
        delete global.__fake;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a function with nothing to wait for stays synchronous, for the callers that need a value', async () => {
    const out = await run(`
        class Page {
            toString() { return String(this.name).trim(); }
        }
        const page = new Page();
        page.name = ' home ';
        function byName(a, b) { return a.localeCompare(b); }
        function* numbers() { yield 1; yield Math.max(1, 2); }
        const iterable = { *[Symbol.iterator]() { yield 3; } };
        log.info([
            '' + page,
            ['b', 'a'].sort(byName).join(),
            'abc'.replace(/a/, m => m.toUpperCase()),
            JSON.stringify({ n: 1 }, (k, v) => typeof v === 'number' ? v + 1 : v),
            Array.from({ length: 2 }, (_, i) => i).join(),
            [...numbers(), ...iterable].join()
        ].join('|'));
    `);
    assert.deepStrictEqual(out, ['home|a,b|Abc|{"n":2}|0,1|1,2,3']);
});

test('reduce, findLast, flatMap, Array.from and functions passed by name wait for commands', async () => {
    const out = await run(`
        log.info(els.reduce((text, el) => text + web.getText(el), ''));
        log.info(els.reduceRight((text, el) => text + web.getText(el), ''));
        log.info(els.findLast(el => web.getText(el) < 'c').name);
        log.info(els.flatMap(el => [web.getText(el)]).join());
        log.info(Array.from(els, el => web.getText(el)).join());
        log.info(els.map(web.getText).join());
    `);
    assert.deepStrictEqual(out.filter(line => !line.startsWith('got ')), ['abc', 'cba', 'b', 'a,b,c', 'a,b,c', 'a,b,c']);
});

test('optional calls, constructor arguments, tagged templates and then/catch', async () => {
    const out = await run(`
        const nothing = null;
        function tag(strings, el) { return strings[0] + web.getText(el); }
        log.info(web?.getText(els[1]).toUpperCase());
        log.info(String(nothing?.get().length) + String(nothing?.list.find(x => web.getText(x))));
        log.info(new Error(web.getText(els[1])).message);
        log.info(tag\`is \${els[1]}\`);
        log.info(web.getText(els[1]).then(name => name + '!'));
        log.info(web.getText(els[1]).catch(() => 'failed'));
    `);
    assert.deepStrictEqual(out.filter(line => !line.startsWith('got ')),
        ['B', 'undefinedundefined', 'b', 'is b', 'b!', 'b']);
});

test('private getters, and getters which only read other getters', async () => {
    const out = await run(`
        class Page {
            get #first() { return web.getText(els[0]); }
            get name() { return web.getText(els[1]); }
            get title() { return this.name; }
            get upper() { return this.title.toUpperCase(); }
            first() { return this.#first; }
        }
        const page = new Page();
        log.info(page.first() + page.upper + page?.title);
    `);
    assert.deepStrictEqual(out.filter(line => !line.startsWith('got ')), ['aBb']);
});

test('commands in an iterator are reported', () => {
    assert.throws(() => transform('const x = { *[Symbol.iterator]() { yield web.getTitle(); } };', 'test.js', true),
        /Symbol\.iterator/);
});

test('a function taken from a required file and passed by name is awaited', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { installRequireHook, uninstallRequireHook } = require('../build/core/scriptTransformer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-by-name-'));
    try {
        fs.writeFileSync(path.join(dir, 'helpers.js'), 'module.exports.double = (x) => x * 2;');
        fs.writeFileSync(path.join(dir, 'reexport.js'), "export * from './helpers-esm';");
        fs.writeFileSync(path.join(dir, 'helpers-esm.js'), 'export const one = 1;');
        fs.writeFileSync(path.join(dir, 'main.js'), [
            "const { double } = require('./helpers');",
            "const { one } = require('./reexport');",
            'global.__got = [[one, 2].map(double), [1, 2].reduce((s, x) => s + double(x), 0)];'
        ].join('\n'));
        installRequireHook(dir);
        try {
            await require(path.join(dir, 'main.js'));
            assert.deepStrictEqual(global.__got, [[2, 4], 6]);
        } finally {
            uninstallRequireHook();
        }
    } finally {
        delete global.__got;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// writes `files` into a temp folder, runs `fn(dir)` with the require hook installed, then cleans up
async function withSupportFiles(files, fn) {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { installRequireHook, uninstallRequireHook } = require('../build/core/scriptTransformer');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-transformer-'));
    try {
        for (const [name, code] of Object.entries(files)) {
            fs.writeFileSync(path.join(dir, name), code);
        }
        installRequireHook(dir);
        try {
            // the real path: require.cache keys use it (os.tmpdir() is a symlink on macOS)
            await fn(fs.realpathSync(dir));
        } finally {
            uninstallRequireHook();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('a support file whose top level calls only synchronous helpers loads synchronously', async () => {
    const path = require('node:path');
    await withSupportFiles({
        'utils.js': 'class Utils { static stamp() { return "1700"; } }\nfunction pad(x) { return "#" + x; }\n' +
            'module.exports = { Utils, pad };\n',
        // module.exports is replaced after the helper calls
        'settings.js': "const { Utils, pad } = require('./utils');\n" +
            'module.exports = { order: { id: `order_${Utils.stamp()}`, ref: pad(7) } };\n',
        // a plain top-level require from another support file
        'service.js': "const settings = require('./settings');\nmodule.exports = { orderId: () => settings.order.id + settings.order.ref };\n"
    }, async (dir) => {
        const settings = require(path.join(dir, 'settings.js'));
        assert.deepStrictEqual(settings, { order: { id: 'order_1700', ref: '#7' } }, 'no __ready, nothing delayed');
        const service = require(path.join(dir, 'service.js'));
        assert.strictEqual(await service.orderId(), 'order_1700#7');
    });
});

test('an error in a synchronous top-level call fails the require', async () => {
    const path = require('node:path');
    await withSupportFiles({
        'utils.js': 'module.exports = { boom() { throw new Error("bad data"); } };\n',
        'settings.js': "const { boom } = require('./utils');\nmodule.exports = { x: boom() };\n"
    }, async (dir) => {
        assert.throws(() => require(path.join(dir, 'settings.js')), /bad data/);
    });
});

test('a support file whose top level runs a command still waits for it', async () => {
    const path = require('node:path');
    global.web = { getText: async () => { await new Promise(resolve => setTimeout(resolve, 20)); return 'T'; } };
    try {
        await withSupportFiles({
            'slow.js': "const before = 'b';\nconst text = web.getText('x');\nmodule.exports = { text, before };\n",
            // plain top-level require, used later inside a function
            'late.js': "const slow = require('./slow');\nmodule.exports = { text: () => slow.text };\n",
            // plain top-level require, used right away
            'early.js': "const { text } = require('./slow');\nmodule.exports = { text };\n",
            // the same from a constructor, which can't wait
            'sync.js': "class Reader { constructor() { const { text } = require('./slow'); this.text = text; } }\nmodule.exports = { Reader };\n",
            'main.js': "const slow = require('./slow');\nglobal.__got = slow.text;\n"
        }, async (dir) => {
            // a test script waits for it
            await require(path.join(dir, 'main.js'));
            assert.strictEqual(global.__got, 'T');
            for (const f of ['slow.js', 'late.js', 'early.js', 'sync.js', 'main.js']) {
                delete require.cache[path.join(dir, f)];
            }
            // a support file requiring it waits for it too
            const late = require(path.join(dir, 'late.js'));
            await late.__ready;
            assert.strictEqual(await require(path.join(dir, 'late.js')).text(), 'T');
            assert.ok(!('__ready' in require(path.join(dir, 'slow.js'))), 'nothing to wait for once loaded');
            delete require.cache[path.join(dir, 'slow.js')];
            const early = require(path.join(dir, 'early.js'));
            await early.__ready;
            assert.strictEqual(require(path.join(dir, 'early.js')).text, 'T');
            delete require.cache[path.join(dir, 'slow.js')];
            // reading it while the command still runs, where there is no way to wait, is a clear error
            const sync = require(path.join(dir, 'sync.js'));
            assert.throws(() => new sync.Reader(), /slow\.js has not finished loading, so text is not there yet/);
            await require(path.join(dir, 'slow.js')).__ready;
        });
    } finally {
        delete global.web;
        delete global.__got;
    }
});

test('a chain of support files waits for the command at its end', async () => {
    const path = require('node:path');
    global.log = { info: async () => { await new Promise(resolve => setTimeout(resolve, 20)); } };
    try {
        await withSupportFiles({
            'file-services.js': "function browseFile(name) { log.info(name); return 'files/' + name; }\nmodule.exports = { browseFile };\n",
            'options.js': "const { browseFile } = require('./file-services');\nconst pfx = browseFile('a.pfx');\nmodule.exports = { opts: { pfx } };\n",
            'proxy.js': "import { opts } from './options';\nexport const pfx = opts.pfx;\n",
            'index.js': "module.exports = require('./proxy');\n",
            'main.js': "const { pfx } = require('./index');\nglobal.__got = pfx;\n"
        }, async (dir) => {
            await require(path.join(dir, 'main.js'));
            assert.strictEqual(global.__got, 'files/a.pfx');
        });
    } finally {
        delete global.log;
        delete global.__got;
    }
});

test('files requiring each other after a command do not wait for each other forever', async () => {
    const path = require('node:path');
    global.log = { info: async () => { await new Promise(resolve => setTimeout(resolve, 20)); } };
    try {
        await withSupportFiles({
            'a.js': "exports.name = 'a';\nlog.info('a');\nconst b = require('./b');\nexports.other = () => b.name;\n",
            'b.js': "const a = require('./a');\nexports.name = 'b';\nexports.other = () => a.name;\n",
            'main.js': "const a = require('./a');\nconst b = require('./b');\nglobal.__got = [a.other(), b.other()];\n"
        }, async (dir) => {
            let timer;
            const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('hangs')), 2000); });
            await Promise.race([require(path.join(dir, 'main.js')), timeout]);
            clearTimeout(timer);
            assert.deepStrictEqual(global.__got, ['b', 'a']);
        });
    } finally {
        delete global.log;
        delete global.__got;
    }
});
