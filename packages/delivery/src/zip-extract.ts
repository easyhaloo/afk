import { basename } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

export function extractFileFromZip(buf: Buffer, targetFile: string): string {
  const normalizedTarget = targetFile.replace(/^\.?\//, '');
  const targetBase = basename(normalizedTarget);

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP artifact archive: missing end-of-central-directory record');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cursor = buf.readUInt32LE(eocdOffset + 16);

  interface ZipEntryMeta {
    name: string;
    method: number;
    compressedSize: number;
    localHeaderOffset: number;
  }

  const entries: ZipEntryMeta[] = [];
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP artifact archive: corrupted central directory');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8').replace(/^\.?\//, '');
    if (!name.endsWith('/')) {
      entries.push({ name, method, compressedSize, localHeaderOffset });
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  const jsonEntries = entries.filter(entry => entry.name.toLowerCase().endsWith('.json'));
  const selected =
    entries.find(entry => entry.name === normalizedTarget) ??
    entries.find(entry => entry.name.endsWith(`/${normalizedTarget}`)) ??
    entries.find(entry => basename(entry.name) === targetBase) ??
    (jsonEntries.length === 1 ? jsonEntries[0] : undefined);

  if (!selected) {
    throw new Error(`Artifact archive does not contain '${targetFile}'`);
  }

  const lh = selected.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Invalid ZIP local file header for '${selected.name}'`);
  }
  const lhNameLen = buf.readUInt16LE(lh + 26);
  const lhExtraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const payload = buf.subarray(dataStart, dataStart + selected.compressedSize);

  if (selected.method === 0) {
    return payload.toString('utf8');
  }
  if (selected.method === 8) {
    return inflateRawSync(payload).toString('utf8');
  }
  throw new Error(`Unsupported ZIP compression method ${selected.method} for '${selected.name}'`);
}

export async function readArtifactResponseContent(response: Response, artifactFile: string): Promise<string> {
  if (typeof response.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (isZipBuffer(buffer)) {
      return extractFileFromZip(buffer, artifactFile);
    }
    return buffer.toString('utf8');
  }
  return await response.text();
}
