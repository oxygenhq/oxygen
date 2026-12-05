// Runs against the compiled build (npm run compile), with Node's built-in test runner:
//   node --test test/writeCsv.test.js
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const UtilsModule = require('../build/ox_modules/module-utils').default;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-writecsv-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const utils = new UtilsModule({}, {}, {}, {}, {}, {});
let counter = 0;
const newFile = () => path.join(dir, `f${counter++}.csv`);
const read = (file) => fs.readFileSync(file, 'utf8');

test('keeps the order of the columns as they appear in the data', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ name: 'a', note: 'b', n: 1 }, { name: 'c', extra: 'x' }]);
    assert.strictEqual(read(file), 'name,note,n,extra\na,b,1,\nc,,,x\n');
});

test('columns option selects and orders the columns', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1, b: 2, c: 3 }], { columns: ['c', 'a'] });
    assert.strictEqual(read(file), 'c,a\n3,1\n');
});

test('delimiter and header options', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1, b: 'x,y' }], { delimiter: ';', header: false });
    assert.strictEqual(read(file), '1;x,y\n');
});

test('values are written as text', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{
        t: true, f: false, nul: null, und: undefined, obj: { a: 1 }, arr: [1, 2],
        date: new Date('2026-01-02T03:04:05Z'), float: 0.1 + 0.2, big: 2 ** 64, s: '007', phone: '+972501234567'
    }]);
    assert.strictEqual(read(file),
        't,f,nul,und,obj,arr,date,float,big,s,phone\n' +
        'true,false,,,"{""a"":1}","[1,2]",2026-01-02T03:04:05.000Z,0.30000000000000004,18446744073709552000,007,+972501234567\n');
});

test('round trip with readCsv keeps quotes, new lines, commas and Unicode', async () => {
    const file = newFile();
    const rows = [{ name: 'שלום', note: 'a,b "q"\nline2', pad: '  x  ', empty: '' }];
    await utils.writeCsv(file, rows);
    assert.deepStrictEqual(utils.readCsv(file, { trim: false }), rows);
});

test('long text is not truncated', async () => {
    const file = newFile();
    const long = 'x'.repeat(100000);
    await utils.writeCsv(file, [{ a: long }]);
    assert.strictEqual(utils.readCsv(file)[0].a, long);
});

test('escapeFormulas is off by default and only touches text', async () => {
    const file1 = newFile();
    await utils.writeCsv(file1, [{ v: '=1+1', p: '+972', n: -5 }]);
    assert.strictEqual(read(file1), 'v,p,n\n=1+1,+972,-5\n');
    const file2 = newFile();
    await utils.writeCsv(file2, [{ v: '=1+1', p: '+972', n: -5 }], { escapeFormulas: true });
    assert.strictEqual(read(file2), "v,p,n\n'=1+1,'+972,-5\n");
});

test('bom option', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1 }], { bom: true });
    assert.strictEqual(read(file), '﻿a\n1\n');
    assert.deepStrictEqual(utils.readCsv(file), [{ a: '1' }]);
});

test('empty data creates an empty file (or just the header when columns are given)', async () => {
    const file1 = newFile();
    await utils.writeCsv(file1, []);
    assert.strictEqual(read(file1), '');
    const file2 = newFile();
    await utils.writeCsv(file2, [], { columns: ['a', 'b'] });
    assert.strictEqual(read(file2), 'a,b\n');
});

test('append adds rows below the existing ones, using the columns of the existing header', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1, b: 2 }]);
    await utils.writeCsv(file, [{ b: 4, a: 3 }, { a: 5 }], { append: true });
    assert.strictEqual(read(file), 'a,b\n1,2\n3,4\n5,\n');
});

test('append to a missing or empty file writes the header', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1 }], { append: true });
    assert.strictEqual(read(file), 'a\n1\n');
    const empty = newFile();
    fs.writeFileSync(empty, '');
    await utils.writeCsv(empty, [{ a: 1 }], { append: true });
    assert.strictEqual(read(empty), 'a\n1\n');
});

test('append with a delimiter and a BOM in the existing file', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1, b: 2 }], { delimiter: ';', bom: true });
    await utils.writeCsv(file, [{ b: 4, a: 3 }], { delimiter: ';', append: true, bom: true });
    assert.strictEqual(read(file), '﻿a;b\n1;2\n3;4\n');
});

test('append refuses rows with a column the file does not have', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1 }]);
    await assert.rejects(utils.writeCsv(file, [{ a: 2, z: 3 }], { append: true }), /no column named z/);
    assert.strictEqual(read(file), 'a\n1\n');
});

test('append without a header', async () => {
    const file = newFile();
    await utils.writeCsv(file, [{ a: 1, b: 2 }], { header: false });
    await utils.writeCsv(file, [{ a: 3, b: 4 }], { header: false, append: true });
    assert.strictEqual(read(file), '1,2\n3,4\n');
});

test('invalid arguments are reported as CSV errors', async () => {
    const file = newFile();
    await assert.rejects(utils.writeCsv(file, 'x'), (e) => e.type === 'CSV_ERROR' && /array of objects/.test(e.message));
    await assert.rejects(utils.writeCsv(file, [[1, 2]]), /only objects/);
    await assert.rejects(utils.writeCsv(file, [{ a: 1 }], { delimiter: '' }), /delimiter/);
    await assert.rejects(utils.writeCsv(file, [{ a: 1 }], { columns: [] }), /columns/);
    await assert.rejects(utils.writeCsv(path.join(dir, 'no', 'such', 'dir.csv'), [{ a: 1 }]), (e) => e.type === 'CSV_ERROR');
});
