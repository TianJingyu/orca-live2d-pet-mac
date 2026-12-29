import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { inflateRawSync } from 'node:zlib'

export interface ZipEntryMeta {
  entryName: string
  segments: string[]
  isDirectory: boolean
  compressionMethod: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

const MAX_ZIP_ENTRIES = 4096
const MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
const MAX_SINGLE_UNCOMPRESSED_BYTES = 256 * 1024 * 1024

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

/**
 * Computes the standard IEEE 802.3 CRC-32 checksum used by ZIP archives.
 */
export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Validates that a relative archive/model path contains no null bytes, absolute prefixes,
 * drive letters/ADS colons, query/hash delimiters, or parent (`..`) traversal segments.
 */
export function assertSafeRelativePath(entryPath: string): string[] {
  if (
    typeof entryPath !== 'string' ||
    !entryPath ||
    entryPath.includes('\0') ||
    entryPath.startsWith('/') ||
    entryPath.startsWith('\\') ||
    entryPath.includes(':') ||
    entryPath.includes('?') ||
    entryPath.includes('#')
  ) {
    throw new Error(`Refusing unsafe relative path: "${String(entryPath)}"`)
  }

  const rawSegments = entryPath.split(/[\\/]+/)
  const segments: string[] = []
  for (const seg of rawSegments) {
    if (!seg) continue
    if (seg === '.' || seg === '..') {
      if (seg === '..') {
        throw new Error(`Refusing path with parent traversal: "${entryPath}"`)
      }
      continue
    }
    segments.push(seg)
  }

  if (segments.length === 0) {
    throw new Error(`Refusing empty relative path: "${entryPath}"`)
  }
  return segments
}

/**
 * Parses and strictly validates a ZIP archive's Central Directory prior to extraction.
 * Fails closed on ZIP64, encryption, unsupported compression methods, Unix symlinks,
 * special file modes, path traversal, absolute paths, drive letters, and decompression bombs.
 */
export function parseAndValidateZipEntries(buf: Buffer, extractDir: string): ZipEntryMeta[] {
  if (buf.length < 22) {
    throw new Error('Archive is truncated or not a valid ZIP file')
  }

  const minEocdOffset = Math.max(0, buf.length - 65557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minEocdOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found')
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4)
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6)
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8)
  const entryCount = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new Error('Multi-disk ZIP archives are not supported')
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported')
  }
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${MAX_ZIP_ENTRIES})`)
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: Central Directory bounds exceed file size')
  }

  const baseRoot = resolve(extractDir)
  const basePrefix = baseRoot.endsWith(sep) ? baseRoot : `${baseRoot}${sep}`
  const entries: ZipEntryMeta[] = []
  let totalUncompressed = 0
  let pos = cdOffset

  for (let idx = 0; idx < entryCount; idx++) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: malformed Central Directory header')
    }
    const flags = buf.readUInt16LE(pos + 8)
    const compressionMethod = buf.readUInt16LE(pos + 10)
    const entryCrc = buf.readUInt32LE(pos + 16)
    const compressedSize = buf.readUInt32LE(pos + 20)
    const uncompressedSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const extAttr = buf.readUInt32LE(pos + 38)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)

    if ((flags & 0x01) !== 0) {
      throw new Error('Refusing encrypted ZIP archive entry')
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`)
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('ZIP64 entry descriptors are not supported')
    }
    if (uncompressedSize > MAX_SINGLE_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP entry exceeds single-file uncompressed size limit')
    }
    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP archive exceeds total uncompressed size limit')
    }

    const unixMode = (extAttr >>> 16) & 0o170000
    if (unixMode === 0o120000) {
      throw new Error('Refusing ZIP archive containing a symbolic link entry')
    }
    if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new Error(`Refusing ZIP archive containing unsupported special file mode: 0o${unixMode.toString(8)}`)
    }

    const nameStart = pos + 46
    const nameEnd = nameStart + nameLen
    if (nameEnd > cdOffset + cdSize) {
      throw new Error('Invalid ZIP archive: entry filename exceeds Central Directory')
    }

    const entryName = buf.subarray(nameStart, nameEnd).toString('utf8')
    const segments = assertSafeRelativePath(entryName)
    const resolvedTarget = resolve(baseRoot, ...segments)
    if (resolvedTarget !== baseRoot && !resolvedTarget.startsWith(basePrefix)) {
      throw new Error(`Refusing ZIP entry escaping extraction root: "${entryName}"`)
    }

    const isDirectory = entryName.endsWith('/') || entryName.endsWith('\\') || unixMode === 0o040000
    entries.push({
      entryName,
      segments,
      isDirectory,
      compressionMethod,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    })

    pos = nameEnd + extraLen + commentLen
  }

  return entries
}

/**
 * Recursively asserts that an extracted directory contains no symbolic links.
 */
export function assertNoSymlinksRecursive(dir: string): void {
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name)
    const st = lstatSync(fullPath)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing extracted symbolic link: ${fullPath}`)
    }
    if (st.isDirectory()) {
      assertNoSymlinksRecursive(fullPath)
    }
  }
}

/**
 * Pure-Node cross-platform ZIP extractor (macOS / Linux / Windows) requiring no external
 * PowerShell, `tar.exe`, or `unzip` binaries. Validates every entry prior to touching disk,
 * verifies CRC-32 and uncompressed sizes on extraction, and checks symlink-free post-condition.
 */
export function extractZipBufferSafe(buf: Buffer, extractDir: string): void {
  const entries = parseAndValidateZipEntries(buf, extractDir)
  const baseRoot = resolve(extractDir)
  const basePrefix = baseRoot.endsWith(sep) ? baseRoot : `${baseRoot}${sep}`
  mkdirSync(baseRoot, { recursive: true })

  for (const entry of entries) {
    const targetPath = resolve(baseRoot, ...entry.segments)
    if (targetPath !== baseRoot && !targetPath.startsWith(basePrefix)) {
      throw new Error(`Refusing ZIP entry escaping extraction root: "${entry.entryName}"`)
    }

    if (entry.isDirectory) {
      mkdirSync(targetPath, { recursive: true })
      continue
    }

    const lfh = entry.localHeaderOffset
    if (lfh + 30 > buf.length || buf.readUInt32LE(lfh) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for "${entry.entryName}"`)
    }

    const localNameLen = buf.readUInt16LE(lfh + 26)
    const localExtraLen = buf.readUInt16LE(lfh + 28)
    const dataStart = lfh + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + entry.compressedSize
    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry payload for "${entry.entryName}"`)
    }

    const compressed = buf.subarray(dataStart, dataEnd)
    let output: Buffer
    if (entry.compressionMethod === 0) {
      output = compressed
    } else {
      output = inflateRawSync(compressed, { maxOutputLength: entry.uncompressedSize + 1 })
    }

    if (output.length !== entry.uncompressedSize) {
      throw new Error(
        `ZIP size mismatch for "${entry.entryName}": expected ${entry.uncompressedSize}, got ${output.length}`
      )
    }

    const actualCrc = crc32(output)
    if (actualCrc !== entry.crc32) {
      throw new Error(
        `ZIP CRC-32 mismatch for "${entry.entryName}": expected ${entry.crc32.toString(16)}, got ${actualCrc.toString(16)}`
      )
    }

    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, output)
  }

  assertNoSymlinksRecursive(baseRoot)
}

/**
 * Convenience wrapper reading a ZIP file from disk and extracting it safely with pure Node.
 */
export function extractZipFileSafe(zipPath: string, extractDir: string): void {
  const buf = readFileSync(zipPath)
  extractZipBufferSafe(buf, extractDir)
}
