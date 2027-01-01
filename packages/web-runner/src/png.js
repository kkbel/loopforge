const zlib = require('node:zlib');

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const body = Buffer.concat([name, data]);
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  body.copy(output, 4);
  output.writeUInt32BE(crc32(body), 8 + data.length);
  return output;
}

function unfilter(data, width, height, channels) {
  const rowBytes = width * channels;
  if (data.length !== height * (rowBytes + 1)) throw new Error('PNG_DATA_SIZE');
  const rows = [];
  let offset = 0;
  let previous = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = data[offset++];
    const row = Buffer.from(data.subarray(offset, offset + rowBytes));
    offset += rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = previous[x];
      const upperLeft = x >= channels ? previous[x - channels] : 0;
      if (filter === 1) row[x] = (row[x] + left) & 0xff;
      else if (filter === 2) row[x] = (row[x] + up) & 0xff;
      else if (filter === 3) row[x] = (row[x] + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upperLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upperLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upperLeft;
        row[x] = (row[x] + predictor) & 0xff;
      } else if (filter !== 0) throw new Error('PNG_FILTER');
    }
    rows.push(row);
    previous = row;
  }
  return rows;
}

function canonicalPng(input) {
  const bytes = Buffer.from(input);
  if (bytes.length < SIGNATURE.length || !bytes.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('PNG_SIGNATURE');
  }
  let offset = 8;
  let header;
  const compressed = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new Error('PNG_CHUNK');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') header = Buffer.from(data);
    else if (type === 'IDAT') compressed.push(data);
    else if (type === 'IEND') break;
    offset = end;
  }
  if (!header || header.length !== 13 || !compressed.length) throw new Error('PNG_HEADER');
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const depth = header[8];
  const colorType = header[9];
  const compression = header[10];
  const filterMethod = header[11];
  const interlace = header[12];
  if (!width || !height || depth !== 8 || ![2, 6].includes(colorType) ||
      compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    throw new Error('PNG_UNSUPPORTED');
  }
  const channels = colorType === 6 ? 4 : 3;
  const rows = unfilter(zlib.inflateSync(Buffer.concat(compressed)), width, height, channels);
  const scanlines = Buffer.concat(rows.map(row => Buffer.concat([Buffer.from([0]), row])));
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(scanlines, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { canonicalPng };
