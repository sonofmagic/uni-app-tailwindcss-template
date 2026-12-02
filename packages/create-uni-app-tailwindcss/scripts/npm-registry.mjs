import { createHash } from 'node:crypto'

const defaultRegistry = 'https://registry.npmjs.org'
const defaultTimeoutMs = 15 * 60 * 1000
const defaultInitialDelayMs = 15 * 1000
const defaultMaxDelayMs = 2 * 60 * 1000

export async function resolvePublishedPackage({
  packageName,
  expectedVersion,
  fetchImpl = fetch,
  registry = defaultRegistry,
  timeoutMs = defaultTimeoutMs,
  initialDelayMs = defaultInitialDelayMs,
  maxDelayMs = defaultMaxDelayMs,
  now = () => Date.now(),
  sleep = delay,
  onAttempt,
}) {
  if (!packageName) throw new Error('packageName is required')
  if (!expectedVersion) throw new Error('expectedVersion is required')

  const startedAt = now()
  const deadline = startedAt + timeoutMs
  let attempt = 0
  let delayMs = initialDelayMs
  let lastError

  while (true) {
    attempt += 1
    try {
      const requestTimeoutMs = Math.max(1, deadline - now())
      const metadata = await fetchLatestMetadata({
        packageName,
        registry,
        fetchImpl,
        cacheBust: `${startedAt}-${attempt}`,
        timeoutMs: requestTimeoutMs,
      })
      if (metadata.version !== expectedVersion) {
        throw new Error(`npm latest is ${metadata.version ?? 'unknown'}, waiting for ${expectedVersion}`)
      }

      const tarball = await downloadVerifiedTarball({
        metadata,
        fetchImpl,
        cacheBust: `${startedAt}-${attempt}`,
        timeoutMs: Math.max(1, deadline - now()),
      })
      const result = {
        attempt,
        integrity: metadata.dist.integrity,
        packageName,
        tarball: tarball.bytes,
        tarballUrl: metadata.dist.tarball,
        version: metadata.version,
        waitedMs: Math.max(0, now() - startedAt),
      }
      await onAttempt?.({ attempt, status: 'ready', version: metadata.version })
      return result
    }
    catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      const elapsedMs = Math.max(0, now() - startedAt)
      await onAttempt?.({ attempt, status: 'retry', error: lastError.message, elapsedMs })
      if (elapsedMs >= timeoutMs) break
      const remainingMs = Math.max(0, deadline - now())
      const waitMs = Math.min(delayMs, remainingMs)
      if (waitMs <= 0) break
      await sleep(waitMs)
      delayMs = Math.min(maxDelayMs, delayMs * 2)
    }
  }

  throw new Error(`Timed out waiting for ${packageName}@${expectedVersion} on npm after ${attempt} attempt(s): ${lastError?.message ?? 'unknown registry error'}`)
}

async function fetchLatestMetadata({ packageName, registry, fetchImpl, cacheBust, timeoutMs }) {
  const packagePath = packageName.startsWith('@') ? packageName.replace('/', '%2F') : packageName
  const url = withCacheBust(`${registry.replace(/\/$/, '')}/${packagePath}/latest`, cacheBust)
  const response = await fetchImpl(url, { headers: noCacheHeaders, signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`npm metadata request failed with HTTP ${response.status}`)
  const metadata = await response.json()
  if (!metadata?.version || !metadata?.dist?.tarball || !metadata?.dist?.integrity) {
    throw new Error('npm metadata is missing version, tarball, or integrity')
  }
  return metadata
}

async function downloadVerifiedTarball({ metadata, fetchImpl, cacheBust, timeoutMs }) {
  const response = await fetchImpl(withCacheBust(metadata.dist.tarball, cacheBust), {
    headers: noCacheHeaders,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`npm tarball request failed with HTTP ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actualIntegrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (actualIntegrity !== metadata.dist.integrity) {
    throw new Error(`npm tarball integrity mismatch (${actualIntegrity} != ${metadata.dist.integrity})`)
  }
  return { bytes, integrity: actualIntegrity }
}

function withCacheBust(rawUrl, cacheBust) {
  const url = new URL(rawUrl)
  url.searchParams.set('daily', cacheBust)
  return url.href
}

function delay(timeoutMs) {
  return new Promise(resolve => setTimeout(resolve, timeoutMs))
}

const noCacheHeaders = {
  'cache-control': 'no-cache',
  pragma: 'no-cache',
}
