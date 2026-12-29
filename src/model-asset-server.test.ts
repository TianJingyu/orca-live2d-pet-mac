import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  MAX_ASSET_CHUNK_BYTES,
  readModelAssetChunk,
  type SlotLookupTarget
} from './model-asset-server'

function withFixture(fn: (ctx: { modelDir: string; outsideFile: string; lookup: SlotLookupTarget }) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'orca-l2d-rpc-'))
  try {
    const modelDir = join(root, 'model')
    const outsideDir = join(root, 'outside')
    mkdirSync(join(modelDir, 'textures'), { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const outsideFile = join(outsideDir, 'secret.json')
    writeFileSync(outsideFile, JSON.stringify({ secret: 'nope' }), 'utf8')
    writeFileSync(join(modelDir, 'pet.model3.json'), JSON.stringify({ Version: 3 }), 'utf8')
    writeFileSync(join(modelDir, '.env'), 'API_KEY=secret', 'utf8')
    writeFileSync(join(modelDir, 'key.pem'), 'PRIVATE', 'utf8')
    symlinkSync(outsideFile, join(modelDir, 'evil-link.json'))

    const lookup: SlotLookupTarget = {
      resolveSlotDirectory(slot, settings) {
        if (slot === 'hiyori') return modelDir
        if (slot === 'custom' && settings.modelPreset === 'custom') return modelDir
        return null
      }
    }

    fn({ modelDir, outsideFile, lookup })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('model.readAsset RPC security and chunking', () => {
  test('reads small JSON asset in one chunk with correct mime type', () => {
    withFixture(({ lookup }) => {
      const res = readModelAssetChunk(
        { slot: 'hiyori', path: 'pet.model3.json' },
        lookup,
        { modelPreset: 'hiyori', customModelPath: '' }
      )
      assert.equal(res.mimeType, 'application/json')
      assert.equal(res.done, true)
      assert.equal(res.offset, 0)
      assert.deepEqual(JSON.parse(Buffer.from(res.dataBase64, 'base64').toString('utf8')), {
        Version: 3
      })
    })
  })

  test('chunks files larger than 512 KiB cleanly and caps oversized length requests', () => {
    withFixture(({ modelDir, lookup }) => {
      const size = MAX_ASSET_CHUNK_BYTES * 2 + 12345
      const expected = Buffer.alloc(size)
      for (let i = 0; i < size; i++) expected[i] = (i * 31 + 7) & 0xff
      writeFileSync(join(modelDir, 'textures', 'big.png'), expected)

      const parts: Buffer[] = []
      let offset = 0
      let iterations = 0
      while (true) {
        const res = readModelAssetChunk(
          { slot: 'hiyori', path: 'textures/big.png', offset, length: 999_999_999 },
          lookup,
          { modelPreset: 'hiyori', customModelPath: '' }
        )
        assert.ok(res.bytesRead <= MAX_ASSET_CHUNK_BYTES)
        assert.equal(res.mimeType, 'image/png')
        parts.push(Buffer.from(res.dataBase64, 'base64'))
        offset = res.nextOffset
        iterations++
        if (res.done) break
      }

      assert.equal(iterations, 3)
      assert.deepEqual(Buffer.concat(parts), expected)
    })
  })

  test('blocks traversal, encoded traversal, absolute paths, drive letters, and null bytes', () => {
    withFixture(({ lookup }) => {
      const badPaths = [
        '../outside/secret.json',
        'textures/../../outside/secret.json',
        '%2e%2e/outside/secret.json',
        '/etc/passwd.json',
        'C:\\Windows\\win.json',
        'pet.model3.json\0.png',
        'pet.model3.json?foo=bar'
      ]
      for (const p of badPaths) {
        assert.throws(
          () =>
            readModelAssetChunk(
              { slot: 'hiyori', path: p },
              lookup,
              { modelPreset: 'hiyori', customModelPath: '' }
            ),
          /unsafe|traversal|Invalid|Rejected|Model asset/i
        )
      }
    })
  })

  test('blocks symlink escape, disallowed extensions, unknown slots, and unauthorized custom slot', () => {
    withFixture(({ lookup }) => {
      assert.throws(
        () =>
          readModelAssetChunk(
            { slot: 'hiyori', path: 'evil-link.json' },
            lookup,
            { modelPreset: 'hiyori', customModelPath: '' }
          ),
        /symbolic link/i
      )
      assert.throws(
        () =>
          readModelAssetChunk(
            { slot: 'hiyori', path: '.env' },
            lookup,
            { modelPreset: 'hiyori', customModelPath: '' }
          ),
        /extension not allowed/i
      )
      assert.throws(
        () =>
          readModelAssetChunk(
            { slot: 'hiyori', path: 'key.pem' },
            lookup,
            { modelPreset: 'hiyori', customModelPath: '' }
          ),
        /extension not allowed/i
      )
      assert.throws(
        () =>
          readModelAssetChunk(
            { slot: 'unknown-slot', path: 'pet.model3.json' },
            lookup,
            { modelPreset: 'hiyori', customModelPath: '' }
          ),
        /unauthorized|unavailable/i
      )
      assert.throws(
        () =>
          readModelAssetChunk(
            { slot: 'custom', path: 'pet.model3.json' },
            lookup,
            { modelPreset: 'hiyori', customModelPath: '' }
          ),
        /unauthorized|unavailable/i
      )
      const okCustom = readModelAssetChunk(
        { slot: 'custom', path: 'pet.model3.json' },
        lookup,
        { modelPreset: 'custom', customModelPath: '/any/local/path' }
      )
      assert.equal(okCustom.done, true)
    })
  })
})
