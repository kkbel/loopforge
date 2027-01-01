const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const {canonicalPng} = require('../dist/png');

const crc32 = bytes => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length, 0);
  body.copy(output, 4);
  output.writeUInt32BE(crc32(body), body.length + 4);
  return output;
};
const png = (scanlines, level) => Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  chunk('IDAT', zlib.deflateSync(scanlines, {level})),
  chunk('IEND', Buffer.alloc(0)),
]);

test('canonicalPng normalizes equivalent PNG encodings', () => {
  const first = png(Buffer.from([0, 10, 20, 30, 40, 50, 60]), 1);
  const second = png(Buffer.from([1, 10, 20, 30, 30, 30, 30]), 9);
  assert.notEqual(first.toString('hex'), second.toString('hex'));
  assert.deepEqual(canonicalPng(first), canonicalPng(second));
});
