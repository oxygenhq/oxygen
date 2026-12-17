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
