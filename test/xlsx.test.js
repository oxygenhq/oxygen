// Runs against the compiled build (npm run compile), with Node's built-in test runner:
//   node --test test/xlsx.test.js
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const UtilsModule = require('../build/ox_modules/module-utils').default;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-xlsx-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const utils = new UtilsModule({}, {}, {}, {}, {}, {});
let counter = 0;
const newFile = (ext = 'xlsx') => path.join(dir, `f${counter++}.${ext}`);

test('write and read round trip keeps types', async () => {
    const file = newFile();
    const rows = [{ name: 'שלום', n: 1.5, ok: true, s: '007', empty: '' }, { name: 'b', n: 2, ok: false, s: 'x', empty: '' }];
    await utils.writeXlsx(file, rows);
    assert.deepStrictEqual(await utils.readXlsx(file), rows);
});

test('xls extension is supported', async () => {
    const file = newFile('xls');
    await utils.writeXlsx(file, [{ a: 1 }]);
    assert.deepStrictEqual(await utils.readXlsx(file), [{ a: 1 }]);
});

test('several sheets, sheet by name and by index, getXlsxSheets', async () => {
    const file = newFile();
    await utils.writeXlsx(file, { One: [{ a: 1 }], Two: [{ b: 2 }] });
    assert.deepStrictEqual(await utils.getXlsxSheets(file), ['One', 'Two']);
    assert.deepStrictEqual(await utils.readXlsx(file), [{ a: 1 }]);
    assert.deepStrictEqual(await utils.readXlsx(file, { sheet: 'Two' }), [{ b: 2 }]);
    assert.deepStrictEqual(await utils.readXlsx(file, { sheet: 1 }), [{ b: 2 }]);
    await assert.rejects(utils.readXlsx(file, { sheet: 'Nope' }), (e) => e.type === 'XLSX_ERROR' && /Nope/.test(e.message));
    await assert.rejects(utils.readXlsx(file, { sheet: 5 }), /index 5/);
});

test('header false returns arrays; range and defval', async () => {
    const file = newFile();
    await utils.writeXlsx(file, [{ a: 1, b: 2 }, { a: 3 }], { columns: ['a', 'b'] });
    assert.deepStrictEqual(await utils.readXlsx(file, { header: false }), [['a', 'b'], [1, 2], [3, '']]);
    // starting from the second row: its values become the column names
    assert.deepStrictEqual(await utils.readXlsx(file, { range: 1 }), [{ 1: 3, 2: '' }]);
    assert.deepStrictEqual(await utils.readXlsx(file, { defval: null }), [{ a: 1, b: 2 }, { a: 3, b: null }]);
});

test('dates are numbers by default and text with dates: true', async () => {
    const file = newFile();
    await utils.writeXlsx(file, [{ d: new Date(2026, 2, 4), dt: new Date(2026, 2, 4, 10, 30, 15) }]);
    const raw = await utils.readXlsx(file);
    assert.strictEqual(typeof raw[0].d, 'number');
    assert.deepStrictEqual(await utils.readXlsx(file, { dates: true }), [{ d: '2026-03-04', dt: '2026-03-04T10:30:15' }]);
});

test('append adds rows below existing ones and keeps other sheets', async () => {
    const file = newFile();
    await utils.writeXlsx(file, { A: [{ x: 1, y: 2 }], B: [{ z: 9 }] });
    await utils.writeXlsx(file, [{ y: 4, x: 3 }], { sheetName: 'A', append: true });
    assert.deepStrictEqual(await utils.readXlsx(file, { sheet: 'A' }), [{ x: 1, y: 2 }, { x: 3, y: 4 }]);
    assert.deepStrictEqual(await utils.readXlsx(file, { sheet: 'B' }), [{ z: 9 }]);
    await assert.rejects(utils.writeXlsx(file, [{ q: 1 }], { sheetName: 'A', append: true }), /no column named q/);
});

test('relative paths are resolved against the working folder', async () => {
    const mod = new UtilsModule({ cwd: dir }, {}, {}, {}, {}, {});
    await mod.writeXlsx('rel.xlsx', [{ a: 1 }]);
    assert.ok(fs.existsSync(path.join(dir, 'rel.xlsx')));
    assert.deepStrictEqual(await mod.readXlsx('rel.xlsx'), [{ a: 1 }]);
});

test('invalid input is reported as XLSX_ERROR', async () => {
    await assert.rejects(utils.readXlsx(newFile('txt')), (e) => e.type === 'XLSX_ERROR' && /extension/.test(e.message));
    await assert.rejects(utils.readXlsx(path.join(dir, 'missing.xlsx')), (e) => e.type === 'XLSX_ERROR');
    await assert.rejects(utils.writeXlsx(newFile(), 'x'), (e) => e.type === 'XLSX_ERROR');
    await assert.rejects(utils.writeXlsx(newFile(), [[1]]), /only objects/);
    await assert.rejects(utils.writeXlsx(newFile(), [{ a: 'x'.repeat(40000) }]), /longer than/);
    await assert.rejects(utils.writeXlsx(newFile(), [{ a: 1 }], { sheetName: 'a/b' }), /Invalid sheet name/);
});

test('readCsv: encoding option and relative path', async () => {
    const mod = new UtilsModule({ cwd: dir }, {}, {}, {}, {}, {});
    fs.writeFileSync(path.join(dir, 'h.csv'), Buffer.from([0x61, 0x0a, 0xf9, 0xec, 0xe5, 0xed]));
    assert.deepStrictEqual(mod.readCsv('h.csv', { encoding: 'windows-1255' }), [{ a: 'שלום' }]);
    assert.throws(() => mod.readCsv('h.csv', { encoding: 'bogus' }), /Unsupported encoding/);
});
