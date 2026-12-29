import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs'
import { extname, join, sep } from 'node:path'
import type { ModelAssetChunkResult, PetSettings } from './types'
import { assertSafeRelativePath } from './zip-safe'

export const MAX_ASSET_CHUNK_BYTES = 640 * 1024 // 640 KiB raw -> ~853 KiB base64 (safely < 1 MiB RPC limit)

const ALLOWED_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  '.json',
  '.moc3',
  '.moc',
  '.mtn',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.wav',
  '.mp3',
  '.ogg'
])

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.json': 'application/json',
  '.moc3': 'application/octet-stream',
  '.moc': 'application/octet-stream',
  '.mtn': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg'
}

export interface SlotLookupTarget {
  resolveSlotDirectory(slot: string, settings: Pick<PetSettings, 'modelPreset' | 'customModelPath'>): string | null
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function decodePathSegments(rawRelativePath: string): string[] {
  if (typeof rawRelativePath !== 'string' || !rawRelativePath || rawRelativePath.length > 512) {
    throw createCodedError('invalid_params', 'Invalid model asset path')
  }
  if (
    rawRelativePath.includes('\0') ||
    rawRelativePath.includes('?') ||
    rawRelativePath.includes('#') ||
    rawRelativePath.includes(':') ||
    rawRelativePath.startsWith('/') ||
    rawRelativePath.startsWith('\\')
  ) {
    throw createCodedError('invalid_params', `Rejected unsafe model asset path: "${rawRelativePath}"`)
  }

  let decoded: string
  try {
    decoded = rawRelativePath
      .split(/[\\/]+/)
      .map((seg) => decodeURIComponent(seg))
      .join('/')
  } catch {
    throw createCodedError('invalid_params', `Malformed percent-encoding in asset path: "${rawRelativePath}"`)
  }

  try {
    return assertSafeRelativePath(decoded)
  } catch (err) {
    throw createCodedError('invalid_params', err instanceof Error ? err.message : String(err))
  }
}

/**
 * Resolves a requested relative asset path strictly inside `rootDir`.
 * Rejects path traversal (raw or percent-encoded), absolute paths, drive letters,
 * non-allowlisted file extensions, and any symbolic link along the path.
 */
export function resolveSafeAssetPath(rootDir: string, rawRelativePath: string): {
  fullPath: string
  mimeType: string
} {
  const segments = decodePathSegments(rawRelativePath)
  const ext = extname(segments[segments.length - 1]).toLowerCase()
  if (!ALLOWED_ASSET_EXTENSIONS.has(ext)) {
    throw createCodedError('invalid_params', `File extension not allowed for model asset: "${ext || '(none)'}"`)
  }

  if (!existsSync(rootDir)) {
    throw createCodedError('not_permitted', 'Model directory does not exist')
  }

  const realRoot = realpathSync(rootDir)
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`

  let cursor = realRoot
  for (const seg of segments) {
    cursor = join(cursor, seg)
    let st
    try {
      st = lstatSync(cursor)
    } catch {
      throw createCodedError('invalid_params', `Model asset not found: "${rawRelativePath}"`)
    }
    if (st.isSymbolicLink()) {
      throw createCodedError('invalid_params', `Refusing symbolic link in model asset path: "${rawRelativePath}"`)
    }
  }

  const realFile = realpathSync(cursor)
  if (!realFile.startsWith(rootPrefix)) {
    throw createCodedError('invalid_params', `Asset path escapes model root: "${rawRelativePath}"`)
  }
  const finalStat = statSync(realFile)
  if (!finalStat.isFile()) {
    throw createCodedError('invalid_params', `Model asset is not a regular file: "${rawRelativePath}"`)
  }

  return {
    fullPath: realFile,
    mimeType: MIME_BY_EXTENSION[ext] ?? 'application/octet-stream'
  }
}

/**
 * Reads a bounded base64 chunk of an authorized Live2D model asset for zero-network sidebar panels.
 */
export function readModelAssetChunk(
  input: { slot: string; path: string; offset?: number; length?: number },
  lookup: SlotLookupTarget,
  settings: Pick<PetSettings, 'modelPreset' | 'customModelPath'>
): ModelAssetChunkResult {
  const slot = typeof input?.slot === 'string' ? input.slot.trim() : ''
  if (!slot || slot.includes('/') || slot.includes('\\') || slot.includes('..')) {
    throw createCodedError('invalid_params', `Invalid model slot: "${slot}"`)
  }

  const rootDir = lookup.resolveSlotDirectory(slot, settings)
  if (!rootDir) {
    throw createCodedError('invalid_params', `Model slot is unavailable or unauthorized: "${slot}"`)
  }

  const { fullPath, mimeType } = resolveSafeAssetPath(rootDir, input.path)
  const fileStat = statSync(fullPath)
  const totalSize = fileStat.size

  const rawOffset = input.offset ?? 0
  if (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > totalSize) {
    throw createCodedError('invalid_params', `Invalid asset read offset: ${String(rawOffset)}`)
  }

  const rawLength = input.length ?? MAX_ASSET_CHUNK_BYTES
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    throw createCodedError('invalid_params', `Invalid asset read length: ${String(rawLength)}`)
  }
  const length = Math.min(rawLength, MAX_ASSET_CHUNK_BYTES)
  const toRead = Math.min(length, totalSize - rawOffset)

  if (toRead === 0) {
    return {
      mimeType,
      totalSize,
      offset: rawOffset,
      bytesRead: 0,
      nextOffset: rawOffset,
      done: true,
      dataBase64: ''
    }
  }

  const buffer = Buffer.allocUnsafe(toRead)
  const fd = openSync(fullPath, 'r')
  let bytesRead = 0
  try {
    while (bytesRead < toRead) {
      const n = readSync(fd, buffer, bytesRead, toRead - bytesRead, rawOffset + bytesRead)
      if (n <= 0) break
      bytesRead += n
    }
  } finally {
    closeSync(fd)
  }

  const slice = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead)
  const nextOffset = rawOffset + bytesRead
  return {
    mimeType,
    totalSize,
    offset: rawOffset,
    bytesRead,
    nextOffset,
    done: nextOffset >= totalSize,
    dataBase64: slice.toString('base64')
  }
}
