import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { resolvePublishedPackage } from '../../packages/create-uni-app-tailwindcss/scripts/npm-registry.mjs'

describe('npm registry publication resolver', () => {
  it('waits for the expected latest version and verifies the tarball', async () => {
    const bytes = new TextEncoder().encode('verified package')
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    const versions = ['0.2.0', '0.3.0']
    const waits: number[] = []
    const metadataPaths: string[] = []
    let metadataCalls = 0
    const result = await resolvePublishedPackage({
      expectedVersion: '0.3.0',
      fetchImpl: async (url: string) => {
        if (!new URL(url).pathname.endsWith('/pkg.tgz')) {
          metadataPaths.push(new URL(url).pathname)
          metadataCalls += 1
          return response({ version: versions[Math.min(metadataCalls - 1, 1)], dist: { integrity, tarball: 'https://registry.npmjs.org/pkg.tgz' } })
        }
        return response(bytes, true)
      },
      initialDelayMs: 4,
      maxDelayMs: 4,
      packageName: 'create-uni-app-tailwindcss',
      sleep: async (timeoutMs: number) => { waits.push(timeoutMs) },
    })

    expect(result).toMatchObject({ attempt: 2, integrity, version: '0.3.0' })
    expect(result.tarball).toEqual(bytes)
    expect(waits).toEqual([4])
    expect(metadataPaths).toEqual(['/create-uni-app-tailwindcss/latest', '/create-uni-app-tailwindcss/latest'])
  })

  it('retries an integrity mismatch before accepting the package', async () => {
    const valid = new TextEncoder().encode('valid')
    const invalid = new TextEncoder().encode('invalid')
    const integrity = `sha512-${createHash('sha512').update(valid).digest('base64')}`
    let tarballCalls = 0
    const result = await resolvePublishedPackage({
      expectedVersion: '0.3.0',
      fetchImpl: async (url: string) => !new URL(url).pathname.endsWith('/pkg.tgz')
        ? response({ version: '0.3.0', dist: { integrity, tarball: 'https://registry.npmjs.org/pkg.tgz' } })
        : response(++tarballCalls === 1 ? invalid : valid, true),
      initialDelayMs: 1,
      maxDelayMs: 1,
      packageName: 'create-uni-app-tailwindcss',
      sleep: async () => {},
    })

    expect(result.attempt).toBe(2)
    expect(result.tarball).toEqual(valid)
  })

  it('fails with the last registry state after the timeout', async () => {
    let now = 0
    await expect(resolvePublishedPackage({
      expectedVersion: '0.3.0',
      fetchImpl: async () => response({ version: '0.2.0', dist: { integrity: 'unused', tarball: 'https://registry.npmjs.org/pkg.tgz' } }),
      initialDelayMs: 10,
      packageName: 'create-uni-app-tailwindcss',
      now: () => now,
      sleep: async () => { now += 10 },
      timeoutMs: 15,
    })).rejects.toThrow('waiting for 0.3.0')
  })
})

function response(body: unknown, binary = false) {
  return {
    ok: true,
    status: 200,
    async arrayBuffer() { return binary ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : new TextEncoder().encode(JSON.stringify(body)).buffer },
    async json() { return body },
  }
}
