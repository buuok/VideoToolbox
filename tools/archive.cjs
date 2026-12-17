'use strict';
// Reconstruct this application's ASAR without fetching newer dependencies.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
function inside(root, relative) {
  const result = path.resolve(root, relative);
  assert(result.startsWith(path.resolve(root) + path.sep), `Path escapes root: ${relative}`);
  return result;
}
function entries(header) {
  const result = [];
  function walk(node, prefix = '') {
    for (const [name, child] of Object.entries(node.files || {})) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (child.files) walk(child, relative);
      else result.push({ relative, node: child });
    }
  }
  walk(header);
  return result;
}
function readArchive(file) {
  const bytes = fs.readFileSync(file);
  assert(bytes.length >= 16, 'Archive header too small');
  assert.equal(bytes.readUInt32LE(0), 4);
  const base = 8 + bytes.readUInt32LE(4);
  const headerLen = bytes.readUInt32LE(12);
  assert(16 + headerLen <= bytes.length, 'Archive header length out of bounds');
  assert(base >= 16 + headerLen && base <= bytes.length, 'Archive payload offset out of bounds');
  const header = JSON.parse(bytes.subarray(16, 16 + headerLen).toString());
  return { bytes, base, header };
}
function dataFor(archive, relative, node, unpackedRoot) {
  assert(!node.link, `Unsupported archive link: ${relative}`);
  let data;
  if (node.unpacked) {
    data = fs.readFileSync(inside(unpackedRoot, relative));
  } else {
    const off = Number(node.offset);
    const size = Number(node.size);
    assert(Number.isSafeInteger(off) && off >= 0 && Number.isSafeInteger(size) && size >= 0, `Invalid entry offset/size: ${relative}`);
    assert(archive.base + off + size <= archive.bytes.length, `Entry out of bounds: ${relative}`);
    data = archive.bytes.subarray(archive.base + off, archive.base + off + size);
  }
  assert.equal(data.length, node.size, `Size mismatch: ${relative}`);
  if (node.integrity?.algorithm === 'SHA256') assert.equal(sha256(data), node.integrity.hash, `Hash mismatch: ${relative}`);
  return data;
}
function extract(file, destination) {
  const archive = readArchive(file);
  const manifest = [];
  for (const { relative, node } of entries(archive.header)) {
    const data = dataFor(archive, relative, node, `${file}.unpacked`);
    const target = inside(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { flag: 'wx' });
    manifest.push({ path: relative, size: data.length, sha256: sha256(data), unpacked: !!node.unpacked });
  }
  return { sha256: sha256(archive.bytes), files: manifest };
}
function integrity(data, blockSize = 4194304) {
  const blocks = [];
  for (let i = 0; i < data.length; i += blockSize) blocks.push(sha256(data.subarray(i, i + blockSize)));
  // Electron ASAR represents even an empty file with one empty block.
  if (!blocks.length) blocks.push(sha256(Buffer.alloc(0)));
  return { algorithm: 'SHA256', hash: sha256(data), blockSize, blocks };
}
function pack(source, baselineFile, output) {
  const baseline = readArchive(baselineFile);
  const old = new Map(entries(baseline.header).map(entry => [entry.relative, entry.node]));
  const header = { files: {} };
  const packed = [];
  let count = 0;
  function scan(directory, node, prefix = '') {
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
      assert(!item.isSymbolicLink(), `Source links are not supported: ${item.name}`);
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        node.files[item.name] = { files: {} };
        scan(path.join(directory, item.name), node.files[item.name], relative);
      } else {
        const data = fs.readFileSync(path.join(directory, item.name));
        const previous = old.get(relative);
        const record = { size: data.length };
        if (previous?.executable) record.executable = true;
        if (previous?.unpacked) {
          record.unpacked = true;
          const dest = inside(`${output}.unpacked`, relative);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, data, { flag: 'wx' });
        } else packed.push({ relative, data, record });
        record.integrity = integrity(data, previous?.integrity?.blockSize);
        node.files[item.name] = record;
        count++;
      }
    }
  }
  scan(source, header);
  let offset = 0;
  for (const item of packed) { item.record.offset = String(offset); offset += item.data.length; }
  const json = Buffer.from(JSON.stringify(header));
  const payloadLength = 4 + json.length + ((4 - json.length % 4) % 4);
  const prelude = Buffer.alloc(8 + 4 + payloadLength);
  prelude.writeUInt32LE(4, 0);
  prelude.writeUInt32LE(4 + payloadLength, 4);
  prelude.writeUInt32LE(payloadLength, 8);
  prelude.writeUInt32LE(json.length, 12);
  json.copy(prelude, 16);
  fs.writeFileSync(output, Buffer.concat([prelude, ...packed.map(item => item.data)]), { flag: 'wx' });
  return { files: count, packed: packed.length, sha256: sha256(fs.readFileSync(output)) };
}
function verify(file, source) {
  const archive = readArchive(file);
  let count = 0;
  for (const { relative, node } of entries(archive.header)) {
    const data = dataFor(archive, relative, node, `${file}.unpacked`);
    if (source) assert.equal(sha256(data), sha256(fs.readFileSync(inside(source, relative))), `Source differs: ${relative}`);
    count++;
  }
  return { files: count, sha256: sha256(archive.bytes) };
}
module.exports = { sha256, inside, entries, readArchive, extract, pack, verify };
