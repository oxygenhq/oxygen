// Runs against the compiled build (npm run compile), with Node's built-in test runner:
//   node --test test/outputFile.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { outputBytes, writeOutputFile } = require('../build/cli/outputFile');

// the smallest valid PNG: 1x1 transparent pixel
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

test('a .png name decodes a base64 screenshot into the image bytes', () => {
    const bytes = outputBytes('step-01.png', PNG_BASE64);
    assert.deepStrictEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.strictEqual(bytes.length, Buffer.from(PNG_BASE64, 'base64').length);
});

test('a data URL prefix is accepted', () => {
    assert.strictEqual(outputBytes('a.PNG', `data:image/png;base64,${PNG_BASE64}`).length, Buffer.from(PNG_BASE64, 'base64').length);
});

test('an image name with a value that is not that image is refused', () => {
    assert.throws(() => outputBytes('step.png', 'just some text'), /did not return a base64 PNG image/);
    assert.throws(() => outputBytes('step.jpg', PNG_BASE64), /did not return a base64 JPG image/);
    assert.throws(() => outputBytes('step.png', { a: 1 }), /did not return a base64 PNG image/);
});

test('other names save text, and objects as JSON', () => {
    assert.strictEqual(outputBytes('title.txt', 'Brewline').toString(), 'Brewline');
    assert.deepStrictEqual(JSON.parse(outputBytes('snap.json', { url: 'https://x', elements: [] }).toString()), { url: 'https://x', elements: [] });
    assert.strictEqual(outputBytes('n.txt', 0).toString(), '0');
});

test('no return value writes nothing', () => {
    assert.throws(() => outputBytes('x.txt', undefined), /returned no value/);
    assert.throws(() => outputBytes('x.png', null), /returned no value/);
});

test('writeOutputFile creates the folder and reports where and how much', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ox-out-'));
    const file = path.join(dir, 'screens', 'step-01.png');
    const saved = writeOutputFile(file, PNG_BASE64);
    assert.strictEqual(saved.file, file);
    assert.strictEqual(saved.bytes, fs.statSync(file).size);
    fs.rmSync(dir, { recursive: true, force: true });
});
