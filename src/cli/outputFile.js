/*
 * Copyright (C) 2015-present CloudBeat Limited
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

/*
 * `--out=FILE` on a session command: write the command's return value to a file instead of
 * printing it. Made for `oxygen web takeScreenshot --out=step-01.png` - a screenshot is a
 * base64 string several hundred kilobytes long, useless in a terminal and expensive for an
 * agent to read - but it works for any command that returns a value.
 */

import fs from 'fs';
import path from 'path';

const IMAGE_SIGNATURES = {
    '.png': [0x89, 0x50, 0x4e, 0x47],
    '.jpg': [0xff, 0xd8, 0xff],
    '.jpeg': [0xff, 0xd8, 0xff],
};

/**
 * The bytes to write for a return value. An image file name (.png, .jpg, .jpeg) decodes a
 * base64 string and checks the result is that kind of image; anything else is written as
 * text, objects as JSON.
 * @throws {Error} when there is nothing to write, or the value is not the image the name says
 */
export function outputBytes(file, value) {
    if (value === undefined || value === null) {
        throw new Error('The command returned no value, so nothing was written.');
    }
    const ext = path.extname(file).toLowerCase();
    const signature = IMAGE_SIGNATURES[ext];
    if (signature) {
        const bytes = typeof value === 'string' ? Buffer.from(value.replace(/^data:image\/\w+;base64,/, ''), 'base64') : null;
        if (!bytes || !signature.every((b, i) => bytes[i] === b)) {
            throw new Error(`The command did not return a base64 ${ext.slice(1).toUpperCase()} image, so ${file} was not written. Use another file extension to save the value as text.`);
        }
        return bytes;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    return Buffer.from(text, 'utf8');
}

/** Writes the value, creating the folder if needed. Returns the absolute path and the size. */
export function writeOutputFile(file, value) {
    const bytes = outputBytes(file, value);
    const target = path.resolve(file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    return { file: target, bytes: bytes.length };
}
