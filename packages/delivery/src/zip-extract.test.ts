import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractFileFromZip, isZipBuffer, readArtifactResponseContent } from './zip-extract.js';

function createZip(entries: Array<{ name: string; content: string; method?: 0 | 8 }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 0;
    const raw = Buffer.from(entry.content, 'utf8');
    const payload = method === 8 ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(entry.name, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe('zip-extract', () => {
  it('detects ZIP magic header', () => {
    const zip = createZip([{ name: 'a.json', content: '{}' }]);
    expect(isZipBuffer(zip)).toBe(true);
    expect(isZipBuffer(Buffer.from('{"ok":true}'))).toBe(false);
    expect(isZipBuffer(Buffer.from([0x50, 0x4b]))).toBe(false);
  });

  it('extracts stored and deflated entries by exact path or basename', () => {
    const zip = createZip([
      { name: 'nested/build-artifacts.json', content: '{"image":"app:1"}', method: 8 },
      { name: 'README.txt', content: 'hello', method: 0 },
    ]);

    expect(extractFileFromZip(zip, 'nested/build-artifacts.json')).toBe('{"image":"app:1"}');
    expect(extractFileFromZip(zip, 'build-artifacts.json')).toBe('{"image":"app:1"}');
    expect(extractFileFromZip(zip, 'README.txt')).toBe('hello');
  });

  it('falls back to the sole JSON entry when target name differs', () => {
    const zip = createZip([
      { name: 'meta.txt', content: 'info', method: 0 },
      { name: 'output/result.json', content: '{"artifacts":[]}', method: 0 },
    ]);

    expect(extractFileFromZip(zip, 'build-artifacts.json')).toBe('{"artifacts":[]}');
  });

  it('throws on missing entry, missing EOCD, and unsupported method', () => {
    const zip = createZip([
      { name: 'a.json', content: '{}' },
      { name: 'b.json', content: '{}' },
    ]);
    expect(() => extractFileFromZip(zip, 'missing.json')).toThrow(/does not contain/);
    expect(() => extractFileFromZip(Buffer.from('not-a-zip'), 'a.json')).toThrow(/missing end-of-central-directory/);

    const badZip = createZip([{ name: 'a.json', content: '{}' }]);
    const cdOffset = badZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    badZip.writeUInt16LE(12, cdOffset + 10);
    expect(() => extractFileFromZip(badZip, 'a.json')).toThrow(/Unsupported ZIP compression method 12/);
  });

  it('reads plain or zipped Response bodies', async () => {
    const zip = createZip([{ name: 'build-artifacts.json', content: '{"ok":true}', method: 8 }]);
    const zippedResponse = new Response(new Uint8Array(zip));
    const plainResponse = new Response('{"plain":true}');

    expect(await readArtifactResponseContent(zippedResponse, 'build-artifacts.json')).toBe('{"ok":true}');
    expect(await readArtifactResponseContent(plainResponse, 'build-artifacts.json')).toBe('{"plain":true}');
  });
});
