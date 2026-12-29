import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { assert, describe, test } from 'orca/testing'
import {
  extractReferencedFilesFromModelJson,
  RuntimeBootstrapManager
} from './bootstrap-manager'
import { crc32, extractZipBufferSafe, extractZipFileSafe, parseAndValidateZipEntries } from './zip-safe'

interface SyntheticZipEntry {
  name: string
  data?: Buffer
  method?: 0 | 8
  unixMode?: number
  badCrc?: boolean
  flags?: number
}

function buildSyntheticZip(entries: SyntheticZipEntry[]): Buffer {
  const localChunks: Buffer[] = []
  const cdChunks: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = entry.data ?? Buffer.alloc(0)
    const method = entry.method ?? 0
    const compressed = method === 8 ? deflateRawSync(raw) : raw
    const checksum = entry.badCrc ? ((crc32(raw) ^ 0xffffffff) >>> 0) : crc32(raw)
    const flags = entry.flags ?? 0
    const unixMode = entry.unixMode ?? (entry.name.endsWith('/') ? 0o040755 : 0o100644)
    const extAttr = (unixMode << 16) >>> 0

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(flags, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt32LE(checksum, 14)
    lfh.writeUInt32LE(compressed.length, 18)
    lfh.writeUInt32LE(raw.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)

    localChunks.push(lfh, nameBuf, compressed)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(0x0314, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(flags, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt32LE(checksum, 16)
    cdh.writeUInt32LE(compressed.length, 20)
    cdh.writeUInt32LE(raw.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt16LE(0, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt32LE(extAttr, 38)
    cdh.writeUInt32LE(offset, 42)

    cdChunks.push(cdh, nameBuf)
    offset += lfh.length + nameBuf.length + compressed.length
  }

  const cdBuf = Buffer.concat(cdChunks)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localChunks, cdBuf, eocd])
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'orca-l2d-boot-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('cross-platform data directory resolution', () => {
  test('resolves macOS Application Support path', () => {
    const resolved = RuntimeBootstrapManager.resolveOrcaAppDataDir('darwin', {}, '/Users/tester')
    assert.equal(resolved, join('/Users/tester', 'Library', 'Application Support', 'orca'))
  })

  test('resolves Linux default ~/.config and XDG_CONFIG_HOME', () => {
    const def = RuntimeBootstrapManager.resolveOrcaAppDataDir('linux', {}, '/home/dev')
    assert.equal(def, join('/home/dev', '.config', 'orca'))

    const xdg = RuntimeBootstrapManager.resolveOrcaAppDataDir(
      'linux',
      { XDG_CONFIG_HOME: '/custom/xdg' },
      '/home/dev'
    )
    assert.equal(xdg, join('/custom/xdg', 'orca'))
  })

  test('resolves Windows APPDATA and USERPROFILE fallback', () => {
    const viaAppData = RuntimeBootstrapManager.resolveOrcaAppDataDir(
      'win32',
      { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      'C:\\Users\\alice'
    )
    assert.equal(viaAppData, join('C:\\Users\\alice\\AppData\\Roaming', 'orca'))

    const viaProfile = RuntimeBootstrapManager.resolveOrcaAppDataDir(
      'win32',
      { USERPROFILE: 'C:\\Users\\bob' },
      'C:\\Users\\fallback'
    )
    assert.equal(viaProfile, join('C:\\Users\\bob', 'AppData', 'Roaming', 'orca'))
  })
})

describe('pure-Node safe ZIP validation and extraction', () => {
  test('extracts STORE and DEFLATE nested entries cleanly', () => {
    withTempDir((tmp) => {
      const modelJson = Buffer.from(JSON.stringify({ Version: 3, FileReferences: { Moc: 'a.moc3' } }))
      const mocData = Buffer.from('MOC3-BINARY-PAYLOAD-'.repeat(120))
      const zipBuf = buildSyntheticZip([
        { name: 'pet/', unixMode: 0o040755 },
        { name: 'pet/test.model3.json', data: modelJson, method: 0 },
        { name: 'pet/sub/a.moc3', data: mocData, method: 8 }
      ])
      const zipFile = join(tmp, 'good.zip')
      const outDir = join(tmp, 'out')
      writeFileSync(zipFile, zipBuf)

      extractZipFileSafe(zipFile, outDir)
      assert.deepEqual(readFileSync(join(outDir, 'pet', 'test.model3.json')), modelJson)
      assert.deepEqual(readFileSync(join(outDir, 'pet', 'sub', 'a.moc3')), mocData)
    })
  })

  test('rejects parent directory traversal', () => {
    withTempDir((tmp) => {
      const zipBuf = buildSyntheticZip([{ name: '../evil.txt', data: Buffer.from('pwned') }])
      assert.throws(() => parseAndValidateZipEntries(zipBuf, join(tmp, 'out')), /traversal|unsafe/i)
    })
  })

  test('rejects absolute paths and drive letters', () => {
    withTempDir((tmp) => {
      const absZip = buildSyntheticZip([{ name: '/etc/passwd', data: Buffer.from('x') }])
      assert.throws(() => parseAndValidateZipEntries(absZip, join(tmp, 'out')), /unsafe/i)

      const driveZip = buildSyntheticZip([{ name: 'C:\\Windows\\evil.dll', data: Buffer.from('x') }])
      assert.throws(() => parseAndValidateZipEntries(driveZip, join(tmp, 'out')), /unsafe/i)
    })
  })

  test('rejects Unix symbolic link entries', () => {
    withTempDir((tmp) => {
      const symZip = buildSyntheticZip([
        { name: 'link', data: Buffer.from('/etc/passwd'), unixMode: 0o120777 }
      ])
      assert.throws(() => parseAndValidateZipEntries(symZip, join(tmp, 'out')), /symbolic link/i)
    })
  })

  test('rejects bad CRC-32 checksum and encrypted entries', () => {
    withTempDir((tmp) => {
      const badCrcZip = buildSyntheticZip([
        { name: 'file.json', data: Buffer.from('{}'), method: 0, badCrc: true }
      ])
      assert.throws(() => extractZipBufferSafe(badCrcZip, join(tmp, 'out1')), /CRC-32/i)

      const encZip = buildSyntheticZip([
        { name: 'secret.json', data: Buffer.from('{}'), method: 0, flags: 0x01 }
      ])
      assert.throws(() => parseAndValidateZipEntries(encZip, join(tmp, 'out2')), /encrypted/i)
    })
  })
})

describe('HTTPS, mirror, SHA-256, and model3.json safety', () => {
  test('enforces HTTPS-only and validates optional mirror prefix', () => {
    assert.throws(() => RuntimeBootstrapManager.assertHttpsUrl('http://example.com/a.zip', 'test'), /https/i)
    assert.throws(
      () => RuntimeBootstrapManager.applyMirror('https://github.com/a/b.zip', 'http://mirror.local/'),
      /https/i
    )
    const mirrored = RuntimeBootstrapManager.applyMirror(
      'https://github.com/a/b.zip',
      'https://ghfast.top'
    )
    assert.equal(mirrored, 'https://ghfast.top/https://github.com/a/b.zip')
  })

  test('verifies pinned SHA-256 fail-closed', () => {
    withTempDir((tmp) => {
      const file = join(tmp, 'pack.zip')
      const content = Buffer.from('live2d-verified-content')
      writeFileSync(file, content)
      const digest = createHash('sha256').update(content).digest('hex')

      RuntimeBootstrapManager.assertPinnedSha256(file, digest, 'test-pack')
      assert.throws(
        () => RuntimeBootstrapManager.assertPinnedSha256(file, '0'.repeat(64), 'test-pack'),
        /SHA-256 mismatch/i
      )
      assert.throws(
        () => RuntimeBootstrapManager.assertPinnedSha256(file, 'not-a-hash', 'test-pack'),
        /Invalid pinned SHA-256/i
      )
    })
  })

  test('extracts referenced files from official model3.json and blocks traversal', () => {
    const files = extractReferencedFilesFromModelJson({
      Version: 3,
      FileReferences: {
        Moc: 'Hiyori.moc3',
        Textures: ['Hiyori.2048/texture_00.png', 'Hiyori.2048/texture_00.png'],
        Physics: 'Hiyori.physics3.json',
        Expressions: [{ Name: 'Smile', File: 'exp/smile.exp3.json' }],
        Motions: {
          Idle: [{ File: 'motions/idle.motion3.json', Sound: 'sounds/hello.wav' }]
        }
      }
    })
    assert.deepEqual(files, [
      'Hiyori.moc3',
      'Hiyori.physics3.json',
      'Hiyori.2048/texture_00.png',
      'exp/smile.exp3.json',
      'motions/idle.motion3.json',
      'sounds/hello.wav'
    ])

    assert.throws(
      () =>
        extractReferencedFilesFromModelJson({
          FileReferences: { Moc: '../../etc/passwd' }
        }),
      /traversal|unsafe/i
    )
  })
})
