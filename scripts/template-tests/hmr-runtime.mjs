#!/usr/bin/env node

import { spawn, spawnSync as spawnSyncRaw } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { createFixtureController, getFixtureState, targetVueFile } from './hmr-fixture.mjs'
import { ExternalBlockError, runRuntimeLane, runtimeStatus, statusExitCode } from '../runtime-contract.mjs'
import { closeWechatRuntime, connectWechatRuntime } from '../runtime-wechat.mjs'
import { runCommand, signalCommand } from '../runtime-process.mjs'
import {
  checkAndroidDevice,
  checkChrome,
  checkHBuilderX,
  checkIosSimulator,
  checkWechat,
  createDefaultExecutor,
} from '../preflight-core.mjs'

const cwd = process.cwd()
const repoRequire = createRequire(import.meta.url)
const templateRequire = createRequire(path.join(cwd, 'package.json'))
const { chromium } = repoRequire('playwright')
const { PNG } = repoRequire('pngjs')
const args = parseArgs(process.argv.slice(2))
const timeoutMs = Number(args.timeout ?? 240_000)
const hmrRoundCount = parseRoundCount(args)
const reportRoot = path.resolve(args['report-dir'] ?? '.hmr-artifacts')
const bridgeFile = path.resolve('.hmr-artifacts/.file-event-bridge')
const supportedPlatforms = ['h5', 'mp-weixin', 'app-android', 'app-ios']
const platforms = args.all ? supportedPlatforms : [args.platform]
const results = []

let fixture
let fatalError
let environment = collectBaseEnvironment()
let activeChild
let activeChildStopSignal = 'SIGTERM'
let activeAppProject
let activeAppProjectOpened = false
let activeProgram
let activeWechatApi
let activeWechatJournal
let activeBrowser
let activePage
let selectedChrome
let selectedHBuilderX
let selectedDevice
let activeLogs
let activeReportDir
let activeDeviceId
let interrupted = false

installSignalHandler('SIGINT')
installSignalHandler('SIGTERM')
process.once('exit', () => fixture?.restoreSync())

main().catch((error) => {
  fatalError = error instanceof Error ? error.message : String(error)
  const blocked = error instanceof ExternalBlockError
  console.error(`\n[hmr-runtime] ${blocked ? 'BLOCKED' : 'FAILED'}: ${error instanceof Error ? error.stack : String(error)}`)
  process.exitCode = blocked ? 2 : 1
}).finally(async () => {
  try { await cleanup() }
  catch (error) { fatalError = `Cleanup failed: ${error.message}`; process.exitCode = 1 }
  if (results.length > 0 || fatalError) {
    await writeSummary()
  }
})

async function main() {
  if (platforms.some(platform => !supportedPlatforms.includes(platform))) {
    throw new Error(`Use --platform ${supportedPlatforms.join('|')} or --all`)
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('--timeout must be a positive number of milliseconds')
  }
  if (args.all && args['device-id']) {
    throw new Error('--device-id cannot be shared by Android and iOS when using --all')
  }

  await fs.mkdir(reportRoot, { recursive: true })
  for (const platform of platforms) {
    if (interrupted) break
    const result = await runRuntimeLane(platform, async () => {
      await preflight([platform])
      Object.assign(environment, collectEnvironment([platform]))
      fixture = await createFixtureController()
      return runPlatform(platform)
    }, async () => {
      try { await cleanupPlatform() }
      finally { await fixture?.restore(); fixture = undefined }
    })
    results.push(result)
    console.log(`[hmr-runtime] ${platform}: ${result.status}${result.error ? `: ${result.error}` : ''}`)
  }
  if (!interrupted) process.exitCode = statusExitCode(runtimeStatus(results, platforms.length))

}

async function runPlatform(platform) {
  const reportDir = path.join(reportRoot, platform)
  await fs.rm(reportDir, { recursive: true, force: true })
  await fs.mkdir(reportDir, { recursive: true })
  activeReportDir = reportDir

  await fixture.apply('initial')
  if (platform.startsWith('app-')) {
    return runAppPlatform(platform, reportDir)
  }
  const port = await getFreePort()
  const env = {
    ...process.env,
    FORCE_COLOR: '0',
    CHOKIDAR_INTERVAL: '200',
    CHOKIDAR_USEPOLLING: 'true',
    HMR_SMOKE_USE_POLLING: 'true',
  }

  const launch = await startPlatform(platform, env, port)
  const logs = activeLogs = []
  activeChild = launch.child
  collectLogs(activeChild, logs, platform)

  await launch.ready
  const runtimeErrors = []
  if (platform === 'h5') {
    activeBrowser = await chromium.launch({ executablePath: chromePath(), headless: true })
    activePage = await activeBrowser.newPage({ viewport: { width: 375, height: 667 } })
    activePage.on('websocket', (socket) => {
      socket.on('framereceived', (event) => {
        const text = String(event.payload)
        const label = text.includes('"type":"update"')
          ? 'hmr update'
          : text.includes('"type":"full-reload"') ? 'page reload' : 'received'
        logs.push({ time: Date.now(), stream: 'websocket', text: `${label}:${text}\n` })
      })
      socket.on('framesent', event => logs.push({ time: Date.now(), stream: 'websocket', text: `sent:${event.payload}\n` }))
    })
    activePage.on('pageerror', error => runtimeErrors.push(error.message))
    activePage.on('console', (entry) => {
      if (entry.type() === 'error' && !entry.text().startsWith('Failed to load resource:')) {
        runtimeErrors.push(entry.text())
      }
    })
    await activePage.goto(launch.url)
  }
  else {
    // weapp-ide-cli exposes an ESM-only export map, so createRequire.resolve()
    // cannot resolve it even though the package is installed in the template.
    const weappIdeCli = await import(pathToFileURL(
      path.join(cwd, 'node_modules', 'weapp-ide-cli', 'dist', 'index.js'),
    ).href)
    activeWechatApi = weappIdeCli
    activeWechatJournal = path.join(reportDir, 'wechat-projects')
    await fs.mkdir(activeWechatJournal, { recursive: true })
    const journalEnv = weappIdeCli.MANAGED_PROJECT_JOURNAL_ENV
    const previousJournal = process.env[journalEnv]
    process.env[journalEnv] = activeWechatJournal
    try {
      activeProgram = await connectWechatRuntime(weappIdeCli, {
        projectPath: path.join(cwd, 'dist/dev/mp-weixin'), timeout: timeoutMs,
        cliPath: process.env.WECHAT_DEVTOOLS_CLI,
        preserveProjectRoot: true,
      })
    }
    finally {
      if (previousJournal === undefined) delete process.env[journalEnv]
      else process.env[journalEnv] = previousJournal
    }
    const currentWechatPage = await activeProgram.currentPage()
    if (currentWechatPage?.path !== 'pages/__daily_hmr__/index') {
      await activeProgram.reLaunch('/pages/__daily_hmr__/index')
    }
    activeProgram.on('exception', error => runtimeErrors.push(String(error?.message ?? error)))
    activeProgram.on('console', (entry) => {
      if (entry?.type === 'error') {
        runtimeErrors.push(entry.args?.join(' ') ?? String(entry))
      }
    })
  }

  const initial = await waitForRuntimeState(activeProgram, platform, 'initial')
  await takeScreenshot(platform, path.join(reportDir, 'initial.png'))

  await sleep(1_500)
  const roundSnapshots = []
  const roundTimings = []
  let transformedSource
  for (let roundIndex = 0; roundIndex < hmrRoundCount; roundIndex += 1) {
    // Alternate fixture states so every round changes both the source and the
    // generated Tailwind output. The first round remains the historical
    // initial -> updated assertion used by the default one-round command.
    const stateName = roundIndex % 2 === 0 ? 'updated' : 'initial'
    const sourceWriteAt = Date.now()
    await fixture.apply(stateName)
    const hmrEvent = await waitForHmrEvent(logs, platform, sourceWriteAt)
    if (platform === 'h5' && roundIndex === 0) {
      transformedSource = await waitForTransformedFixture(launch.url, getFixtureState(stateName).text)
    }
    const runtime = await waitForRuntimeState(activeProgram, platform, stateName)
    const runtimeAppliedAt = Date.now()
    const hmrEventAt = hmrEvent.time
    roundTimings.push({
      round: roundIndex + 1,
      state: stateName,
      sourceWriteAt,
      hmrEventAt,
      runtimeAppliedAt,
      sourceToHmrMs: hmrEventAt - sourceWriteAt,
      hmrToRuntimeMs: runtimeAppliedAt - hmrEventAt,
      sourceToRuntimeMs: runtimeAppliedAt - sourceWriteAt,
      hmrLog: hmrEvent.text.trim(),
    })
    roundSnapshots.push({ state: stateName, runtime, hmrLog: hmrEvent.text.trim() })
    if (roundIndex === 0) {
      await takeScreenshot(platform, path.join(reportDir, 'updated.png'))
    }
  }
  const firstRound = roundSnapshots[0]
  const updated = firstRound.runtime
  const hmrLog = firstRound.hmrLog
  const timings = summarizeTimings(roundTimings)

  if (runtimeErrors.length > 0) {
    throw new Error(`Runtime errors: ${runtimeErrors.join(' | ')}`)
  }

  const pixels = await compareScreenshots(
    path.join(reportDir, 'initial.png'),
    path.join(reportDir, 'updated.png'),
  )
  if (pixels.changedPixels === 0) {
    throw new Error('Runtime screenshot did not change after the HMR update')
  }

  await fs.writeFile(path.join(reportDir, 'dev.log'), logs.map(entry => entry.text).join(''), 'utf8')
  const evidence = {
    initial,
    updated,
    hmrLog,
    pixels,
    runtimeErrors,
    transformedSource,
    timings: { rounds: roundTimings, summary: timings },
  }
  await fs.writeFile(path.join(reportDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  return evidence
}

async function runAppPlatform(platform, reportDir) {
  await fs.mkdir(path.dirname(bridgeFile), { recursive: true })
  await fs.writeFile(bridgeFile, `${process.pid}\n`, 'utf8')
  const deviceId = resolveDeviceId(platform)
  activeDeviceId = deviceId
  const cli = hbuilderxPaths().cli
  const logs = activeLogs = []
  // Launch an isolated source project through the same uni-app lifecycle used
  // by uni-launch. Importing compiled output makes HBuilderX treat it as a 5+
  // app, whose WebView refresh does not reload the uni-app service on Android.
  // Canonical paths also keep macOS watcher events aligned with the IDE root.
  activeAppProject = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'uni-app-hmr-app-')))
  const excluded = new Set(['node_modules', 'dist', '.git', '.hmr-artifacts'])
  await fs.cp(cwd, activeAppProject, {
    recursive: true,
    filter: source => !path.relative(cwd, source).split(path.sep).some(part => excluded.has(part)),
  })
  await fs.symlink(await fs.realpath(path.join(cwd, 'node_modules')), path.join(activeAppProject, 'node_modules'), 'dir')
  const env = {
    ...process.env,
    CHOKIDAR_INTERVAL: '200',
    CHOKIDAR_USEPOLLING: 'true',
    HMR_SMOKE_USE_POLLING: 'true',
  }
  const appProject = activeAppProject
  const opened = await runCommand(cli, ['project', 'open', '--path', appProject], { cwd })
  if (opened.code !== 0) {
    throw new Error(`HBuilderX could not open the temporary App source project: ${(opened.stderr || opened.stdout).trim()}`)
  }
  activeAppProjectOpened = true
  const launchArgs = [
    'launch',
    platform,
    '--project',
    appProject,
    '--deviceId',
    deviceId,
    '--playground',
    'standard',
    '--continue-on-error',
    'true',
  ]
  if (platform === 'app-ios') {
    launchArgs.push('--iosTarget', 'simulator')
  }
  activeChild = spawn(cli, launchArgs, {
    cwd,
    detached: true,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  activeChildStopSignal = 'SIGINT'
  collectLogs(activeChild, logs, platform)
  await waitForOutput(activeChild, /应用【.*】已启动|项目 \[.*\] 已启动|App Launch/i, timeoutMs)
  if (platform === 'app-ios') {
    await sleep(1_000)
    if (await iosExternalPromptVisible()) {
      throw new ExternalBlockError('An iOS system or runtime prompt requires an unlocked interactive session')
    }
  }

  const initial = await waitForAppState(platform, 'initial')
  await captureAppScreenshot(platform, path.join(reportDir, 'initial.png'))
  const pidBefore = appProcessId(platform)

  const changedAt = Date.now()
  await fixture.apply('updated')
  const appProbe = path.join(appProject, path.relative(cwd, targetVueFile))
  await fs.copyFile(targetVueFile, `${appProbe}.tmp`)
  await fs.utimes(path.join(appProject, 'src/tailwind.css'), new Date(), new Date())
  await fs.rename(`${appProbe}.tmp`, appProbe)
  const hmrLog = await waitForHmrLog(logs, platform, changedAt)
  let updated
  let updateError
  try {
    updated = await waitForAppState(platform, 'updated')
  }
  catch (error) {
    updated = error.appState
    updateError = error
  }
  await captureAppScreenshot(platform, path.join(reportDir, 'updated.png'))
  const pidAfter = appProcessId(platform)
  if (!pidBefore || pidBefore !== pidAfter) {
    throw new Error(`${platform} process changed during HMR: ${pidBefore || 'none'} -> ${pidAfter || 'none'}`)
  }

  const pixels = await compareScreenshots(
    path.join(reportDir, 'initial.png'),
    path.join(reportDir, 'updated.png'),
  )
  if (updateError) {
    const logText = logs.map(entry => entry.text).join('')
    await fs.writeFile(path.join(reportDir, 'dev.log'), logText, 'utf8')
    const evidence = {
      initial,
      updated,
      hmrLog,
      pixels,
      runtimeErrors: parseHbuilderxRuntimeErrors(logText),
      appSync: { deviceId, pidBefore, pidAfter, changedAt },
      failure: 'Updated runtime state did not apply the script-side Tailwind class',
    }
    await fs.writeFile(path.join(reportDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    throw new Error(`${evidence.failure}; last=${JSON.stringify(updated)}`)
  }
  if (pixels.changedPixels === 0 || updated.colorBounds.height <= initial.colorBounds.height + 15) {
    throw new Error(`${platform} screenshot did not show the expected HMR geometry change`)
  }
  const logText = logs.map(entry => entry.text).join('')
  const runtimeErrors = parseHbuilderxRuntimeErrors(logText)
  if (runtimeErrors.length > 0) {
    throw new Error(`Runtime errors: ${runtimeErrors.join(' | ')}`)
  }

  await fs.writeFile(path.join(reportDir, 'dev.log'), logText, 'utf8')
  const evidence = {
    initial,
    updated,
    hmrLog,
    pixels,
    runtimeErrors,
    appSync: { deviceId, pidBefore, pidAfter, changedAt },
  }
  await fs.writeFile(path.join(reportDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  return evidence
}

async function waitForAppState(platform, stateName, waitMs = timeoutMs) {
  const expected = getFixtureState(stateName)
  const color = hexToRgb(expected.colorClass.match(/#[0-9a-f]+/i)[0])
  let last
  try {
    await waitUntil(async () => {
      await dismissRuntimeWarning(platform)
      const screenshot = await captureAppScreenshotBuffer(platform)
      const image = await parsePng(screenshot)
      const colorBounds = findColorBounds(image, color)
      const borderBounds = findColorBounds(image, [255, 35, 87], 12)
      const resources = await readDeviceAppResources(platform)
      last = {
        colorBounds,
        borderBounds,
        resources: {
          cssHasColor: resources.css.includes(expected.colorClass.slice(4, -1).toLowerCase()),
          cssHasRadius: resources.css.includes(stateName === 'initial' ? '18rpx' : '30rpx'),
          marker: resources.service.includes(expected.text),
          pseudoCss: resources.css.includes(expected.pseudo),
          pseudoTemplate: resources.service.includes(expected.pseudo),
        },
      }
      return colorBounds.pixels > 1_000
        && borderBounds.pixels > 200
        && Object.values(last.resources).every(Boolean)
    }, waitMs, 1_000)
  }
  catch (error) {
    error.appState = last
    throw error
  }
  return last
}

async function startPlatform(platform, env, port) {
  if (platform === 'h5') {
    const child = spawnUni(['--host', '--port', String(port)], env)
    return {
      child,
      ready: waitForOutput(child, /Local:\s+http:\/\/\S+/, timeoutMs),
      url: `http://127.0.0.1:${port}`,
    }
  }

  const child = spawnUni(['-p', platform], env)
  return {
    child,
    ready: waitForOutput(child, /Build complete\. Watching for changes/, timeoutMs),
  }
}

async function waitForRuntimeState(program, platform, stateName) {
  const expected = getFixtureState(stateName)
  const expectedColor = hexToRgb(expected.colorClass.match(/#[0-9a-f]+/i)[0])
  let last

  try {
    await waitUntil(async () => {
      if (platform === 'h5') {
        last = await readH5RuntimeState(program)
      }
      else {
        last = await readElementRuntimeState(program)
        last.generatedStyles = await readGeneratedStyleEvidence(platform, stateName)
      }
      if (last.element === 'not found') {
        return false
      }
      last.assertions = {
        marker: last.marker === expected.text,
        backgroundColor: includesRgb(last.backgroundColor, expectedColor),
        baseLayout: last.size.width > 100 && Number.parseInt(last.fontWeight, 10) >= 600,
        // WeChat DevTools' element.style() does not expose border and radius
        // values for WXSS selectors in every runtime version. The generated
        // WXSS evidence is the authoritative fallback for those properties.
        platformBorder: isPlatformBorder(last.borderColor, platform)
          || (platform === 'mp-weixin' && last.generatedStyles?.platformBorder),
        height: last.size.height > (stateName === 'initial' ? 40 : 55),
        radius: matchesRadius(last.borderRadius, stateName)
          || (platform === 'mp-weixin' && last.generatedStyles?.radius),
        pseudo: platform === 'h5'
          ? last.pseudoContent.includes(expected.pseudo.replaceAll('_', ' ')) || last.pseudoMarker === expected.pseudo
          : Object.values(last.generatedStyles).every(Boolean),
        text: last.text.includes(expected.text),
      }
      return Object.values(last.assertions).every(Boolean)
    }, timeoutMs, 600)
  }
  catch (error) {
    throw new Error(`${error.message}; expected=${JSON.stringify({ stateName, ...expected })}; last runtime state=${JSON.stringify(last)}`)
  }

  return last
}

async function readElementRuntimeState(program) {
  const page = await program.currentPage()
  const element = await page.$('.hmr-runtime-probe')
  if (!element) {
    return { element: 'not found' }
  }
  if (typeof activeWechatApi?.readElementSnapshot === 'function') {
    const snapshot = await activeWechatApi.readElementSnapshot(
      element,
      '.hmr-runtime-probe',
      ['data-hmr-probe'],
      ['background-color', 'border-color', 'border-radius', 'font-weight', 'height'],
    )
    return {
      text: snapshot.text ?? '',
      marker: snapshot.attributes?.['data-hmr-probe'],
      backgroundColor: snapshot.styles?.['background-color'],
      borderColor: snapshot.styles?.['border-color'],
      borderRadius: snapshot.styles?.['border-radius'],
      fontWeight: snapshot.styles?.['font-weight'],
      height: snapshot.styles?.height,
      size: snapshot.size ?? { width: 0, height: 0 },
    }
  }
  return {
    text: await element.text(),
    marker: await element.attribute('data-hmr-probe'),
    backgroundColor: await element.style('background-color'),
    borderColor: await element.style('border-color'),
    borderRadius: await element.style('border-radius'),
    fontWeight: await element.style('font-weight'),
    height: await element.style('height'),
    size: await element.size(),
  }
}

async function readH5RuntimeState(program) {
  return activePage.evaluate(() => {
    const element = document.querySelector('.hmr-runtime-probe')
    if (!element) {
      return { element: 'not found' }
    }
    const style = getComputedStyle(element)
    return {
      text: element.textContent,
      marker: element.getAttribute('data-hmr-probe'),
      backgroundColor: style.backgroundColor,
      borderColor: style.borderColor,
      borderRadius: style.borderRadius,
      fontWeight: style.fontWeight,
      height: style.height,
      pseudoMarker: element.getAttribute('data-hmr-pseudo'),
      pseudoContent: getComputedStyle(element, '::before').content,
      size: {
        width: element.getBoundingClientRect().width,
        height: element.getBoundingClientRect().height,
      },
    }
  })
}

async function takeScreenshot(platform, outputPath) {
  if (platform === 'h5') {
    await activePage.screenshot({ path: outputPath, fullPage: true })
    return
  }
  await activeProgram.screenshot({ path: outputPath })
}

async function readGeneratedStyleEvidence(platform, stateName) {
  const expected = getFixtureState(stateName)
  const outputDir = path.join(cwd, 'dist', 'dev', platform)
  const files = []
  const stack = [outputDir]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    }
    catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      }
      else if (path.extname(entry.name) === '.wxss') {
        files.push(fullPath)
      }
    }
  }
  const css = (await Promise.all(files.map(file => fs.readFile(file, 'utf8')))).join('\n').toLowerCase()
  const color = expected.colorClass.match(/#[0-9a-f]+/i)?.[0].toLowerCase()
  const radius = stateName === 'initial' ? '18rpx' : '30rpx'
  return {
    color: Boolean(color && css.includes(color)),
    pseudo: css.includes(expected.pseudo.toLowerCase()),
    radius: css.includes(radius),
    platformBorder: css.includes('wx_cborder-blue-500'),
  }
}

async function waitForHmrEvent(logs, platform, changedAt) {
  const matcher = platform === 'h5'
    ? /hmr update|page reload/i
    : /Incremental Compiling|开始差量编译|Build complete|compiled successfully/i
  let matched
  await waitUntil(() => {
    matched = logs.find(entry => entry.time >= changedAt && matcher.test(entry.text))
    return Boolean(matched)
  }, timeoutMs, 300)
  return matched
}

async function waitForHmrLog(logs, platform, changedAt) {
  const event = await waitForHmrEvent(logs, platform, changedAt)
  return event.text.trim()
}

async function waitForTransformedFixture(baseUrl, needle) {
  let source = ''
  await waitUntil(async () => {
    const url = new URL('/src/pages/__daily_hmr__/index.vue', baseUrl)
    source = await (await fetch(url)).text()
    return source.includes(needle)
  }, timeoutMs, 300)
  return { contains: needle, length: source.length }
}

function collectLogs(child, logs, platform) {
  const append = (stream, chunk) => {
    const text = chunk.toString()
    logs.push({ time: Date.now(), stream, text })
    process[stream].write(`[dev:${platform}] ${text}`)
  }
  child.stdout.on('data', chunk => append('stdout', chunk))
  child.stderr.on('data', chunk => append('stderr', chunk))
}

function spawnUni(childArgs, env) {
  const command = path.join(cwd, 'node_modules', '.bin', process.platform === 'win32' ? 'uni.cmd' : 'uni')
  return spawn(command, childArgs, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function preflight(selected) {
  repoRequire.resolve('playwright')
  repoRequire.resolve('pngjs')

  const sharedExecutor = createDefaultExecutor({ cwd })
  const sharedChecks = []
  if (selected.includes('h5')) {
    const check = await checkChrome({ executor: sharedExecutor, target: 'h5' })
    sharedChecks.push(check)
    selectedChrome = check.evidence.path
  }
  if (selected.includes('mp-weixin')) sharedChecks.push(...await checkWechat({ executor: sharedExecutor, source: cwd, target: 'mp-weixin' }))
  if (selected.some(platform => platform.startsWith('app-'))) {
    const check = await checkHBuilderX({
      executor: sharedExecutor,
      source: cwd,
      target: 'app',
      cliPath: args['hbuilderx-cli'],
      allowVersionMismatch: Boolean(args['allow-hbuilderx-version-mismatch']),
    })
    sharedChecks.push(check)
    selectedHBuilderX = check.evidence.selected?.cli
  }
  if (selected.includes('app-android')) {
    const check = await checkAndroidDevice({ executor: sharedExecutor, target: 'app-android', requestedId: args['device-id'] })
    sharedChecks.push(check)
    selectedDevice = { id: check.evidence.selected }
  }
  if (selected.includes('app-ios')) {
    const check = await checkIosSimulator({ executor: sharedExecutor, target: 'app-ios', configuredId: args['device-id'] || process.env.DAILY_IOS_DEVICE_ID })
    sharedChecks.push(check)
    selectedDevice = check.evidence.selected
  }
  environment.preflight ??= {}
  environment.preflight[selected[0]] = sharedChecks
  const sharedFailure = sharedChecks.find(check => check.status === 'FAIL') || sharedChecks.find(check => check.status === 'BLOCKED')
  if (sharedFailure) {
    if (sharedFailure.status === 'BLOCKED') throw new ExternalBlockError(sharedFailure.message)
    throw new Error(sharedFailure.message)
  }

  if (selected.some(platform => platform.startsWith('app-'))) {
    const paths = hbuilderxPaths()
    await fs.access(paths.cli)
  }

  if (selected.includes('app-android')) {
    resolveDeviceId('app-android')
  }
  if (selected.includes('app-ios')) {
    resolveDeviceId('app-ios')
  }
}

function collectBaseEnvironment() {
  return {
    arch: process.arch,
    node: process.version,
    platform: process.platform,
    dependencies: {
      playwright: packageVersion('playwright', repoRequire),
      pngjs: packageVersion('pngjs', repoRequire),
      tailwindcss: packageVersion('tailwindcss'),
      uniApp: packageVersion('@dcloudio/uni-app'),
      weappTailwindcss: packageVersion('weapp-tailwindcss'),
    },
    pnpm: commandText('pnpm', ['--version']),
  }
}

function collectEnvironment(selected) {
  const info = collectBaseEnvironment()
  if (selected.includes('h5')) info.chrome = commandText(chromePath(), ['--version'])
  if (selected.includes('mp-weixin')) {
    info.wechatDevtools = {
      cli: '/Applications/wechatwebdevtools.app/Contents/MacOS/cli',
    }
  }
  if (selected.some(platform => platform.startsWith('app-'))) {
    const cli = hbuilderxPaths().cli
    info.hbuilderx = { cli, version: commandText(cli, ['version']) }
  }
  if (selected.includes('app-android')) {
    const deviceId = resolveDeviceId('app-android')
    info.android = {
      adb: commandText('adb', ['version']),
      deviceId,
      model: commandText('adb', ['-s', deviceId, 'shell', 'getprop', 'ro.product.model']),
      version: commandText('adb', ['-s', deviceId, 'shell', 'getprop', 'ro.build.version.release']),
    }
  }
  if (selected.includes('app-ios')) {
    const deviceId = resolveDeviceId('app-ios')
    const simulator = selectedDevice
    info.ios = {
      deviceId,
      name: simulator.name,
      runtime: simulator.runtime,
    }
  }
  return info
}

function resolveDeviceId(platform) {
  const id = platform === 'app-android' ? selectedDevice?.id : selectedDevice?.udid
  if (!id) throw new ExternalBlockError(`No device selected by preflight for ${platform}`)
  return id
}

// Synchronous device probes must also be bounded; builds use their own deadline.
function spawnSync(command, commandArgs, options = {}) {
  return spawnSyncRaw(command, commandArgs, { timeout: 30_000, killSignal: 'SIGKILL', ...options })
}

function hbuilderxPaths() {
  const cli = path.resolve(selectedHBuilderX ?? args['hbuilderx-cli'] ?? process.env.HBUILDERX_CLI_PATH ?? '/Applications/HBuilderX.app/Contents/MacOS/cli')
  return { cli }
}

function chromePath() {
  if (selectedChrome) return selectedChrome
  if (process.env.HMR_CHROME_PATH) {
    return process.env.HMR_CHROME_PATH
  }
  if (process.platform === 'darwin') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  }
  return chromium.executablePath()
}

async function cleanupPlatform() {
  const errors = []
  const attempt = async (action) => {
    try { await action() }
    catch (error) { errors.push(error) }
  }
  if (activeBrowser) await attempt(() => activeBrowser.close())
  if (activeWechatApi) await attempt(() => closeWechatRuntime(activeWechatApi, activeProgram, activeWechatJournal))
  if (activeChild) await attempt(() => stopChild(activeChild, activeChildStopSignal))
  if (activeAppProjectOpened) {
    await attempt(async () => {
      const closed = await runCommand(hbuilderxPaths().cli, ['project', 'close', '--path', activeAppProject], { cwd })
      const output = `${closed.stdout}\n${closed.stderr}`.trim()
      if (closed.code !== 0 || /^-\d+:/m.test(output)) throw new Error(`HBuilderX could not close the temporary App project: ${output}`)
    })
  }
  if (activeReportDir && activeLogs) {
    await attempt(() => fs.writeFile(path.join(activeReportDir, 'dev.log'), activeLogs.map(entry => entry.text).join(''), 'utf8'))
  }
  await attempt(() => fs.rm(bridgeFile, { force: true }))
  if (activeAppProject) await attempt(() => fs.rm(activeAppProject, { recursive: true, force: true }))
  activeBrowser = activePage = activeProgram = activeWechatApi = activeWechatJournal = undefined
  activeLogs = activeReportDir = undefined
  selectedChrome = selectedHBuilderX = selectedDevice = undefined
  activeDeviceId = activeChild = activeAppProject = undefined
  activeAppProjectOpened = false
  activeChildStopSignal = 'SIGTERM'
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '))
}

async function stopChild(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 8_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    signalCommand(child, signal)
  })
  if (child.exitCode === null && child.signalCode === null) signalCommand(child, 'SIGKILL')
}

async function cleanup() {
  try { await cleanupPlatform() }
  finally { await fixture?.restore() }
}

async function writeSummary() {
  const status = fatalError ? 'FAIL' : runtimeStatus(results, platforms.length)
  const summary = {
    status,
    generatedAt: new Date().toISOString(),
    environment,
    error: fatalError,
    platforms: results,
  }
  await fs.mkdir(reportRoot, { recursive: true })
  await fs.writeFile(path.join(reportRoot, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  const lines = [
    '# Tailwind CSS HMR Report',
    '',
    `Overall: **${status}**`,
    '',
    `- Node: ${environment.node}`,
    `- pnpm: ${environment.pnpm}`,
    `- Tailwind CSS: ${environment.dependencies?.tailwindcss}`,
    `- weapp-tailwindcss: ${environment.dependencies?.weappTailwindcss}`,
  ]
  if (environment.hbuilderx) {
    lines.push(`- HBuilderX: ${environment.hbuilderx.version}`)
  }
  if (fatalError) {
    lines.push(`- Preflight/error: ${fatalError}`)
  }
  lines.push('')
  for (const result of results) {
    lines.push(`- ${result.platform}: ${result.status} (${result.durationMs} ms)${result.error ? ` - ${result.error}` : ''}`)
    appendTimingSummary(lines, result.timings?.summary)
  }
  await fs.writeFile(path.join(reportRoot, 'summary.md'), `${lines.join('\n')}\n`, 'utf8')
}

function appendTimingSummary(lines, summary) {
  if (!summary) return
  for (const [metric, values] of Object.entries(summary)) {
    lines.push(`  - ${metric}: p50=${values.p50} ms, p95=${values.p95} ms, mean=${values.mean} ms, min=${values.min} ms, max=${values.max} ms, stddev=${values.stddev} ms`)
  }
}

async function compareScreenshots(beforePath, afterPath) {
  const [before, after] = await Promise.all([readPng(beforePath), readPng(afterPath)])
  if (before.width !== after.width || before.height !== after.height) {
    return { changedPixels: before.width * before.height, dimensionsChanged: true }
  }
  let changedPixels = 0
  for (let index = 0; index < before.data.length; index += 4) {
    const delta = Math.abs(before.data[index] - after.data[index])
      + Math.abs(before.data[index + 1] - after.data[index + 1])
      + Math.abs(before.data[index + 2] - after.data[index + 2])
    if (delta > 30) {
      changedPixels += 1
    }
  }
  return { changedPixels, dimensionsChanged: false, width: before.width, height: before.height }
}

async function readPng(file) {
  const buffer = await fs.readFile(file)
  return parsePng(buffer)
}

async function parsePng(buffer) {
  return new Promise((resolve, reject) => new PNG().parse(buffer, (error, image) => error ? reject(error) : resolve(image)))
}

function findColorBounds(image, expected, tolerance = 14) {
  let pixels = 0
  let minX = image.width
  let minY = image.height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const index = (y * image.width + x) * 4
      if (expected.every((value, channel) => Math.abs(image.data[index + channel] - value) <= tolerance)) {
        pixels += 1
        minX = Math.min(minX, x)
        minY = Math.min(minY, y)
        maxX = Math.max(maxX, x)
        maxY = Math.max(maxY, y)
      }
    }
  }
  return {
    pixels,
    x: pixels ? minX : 0,
    y: pixels ? minY : 0,
    width: pixels ? maxX - minX + 1 : 0,
    height: pixels ? maxY - minY + 1 : 0,
  }
}

async function captureAppScreenshot(platform, outputPath) {
  await fs.writeFile(outputPath, await captureAppScreenshotBuffer(platform))
}

async function captureAppScreenshotBuffer(platform) {
  if (platform === 'app-android') {
    const screenshot = spawnSync('adb', ['-s', activeDeviceId, 'exec-out', 'screencap', '-p'], {
      encoding: null,
      maxBuffer: 20 * 1024 * 1024,
    })
    if (screenshot.status !== 0) {
      throw new Error(`Failed to capture Android screenshot: ${screenshot.stderr?.toString()}`)
    }
    return screenshot.stdout
  }
  const tempFile = path.join(reportRoot, '.ios-current.png')
  const screenshot = spawnSync('xcrun', ['simctl', 'io', activeDeviceId, 'screenshot', tempFile], { encoding: 'utf8' })
  if (screenshot.status !== 0) {
    throw new Error(`Failed to capture iOS screenshot: ${screenshot.stderr || screenshot.stdout}`)
  }
  const buffer = await fs.readFile(tempFile)
  await fs.rm(tempFile, { force: true })
  return buffer
}

async function dismissRuntimeWarning(platform) {
  if (platform !== 'app-android') {
    return
  }
  spawnSync('adb', ['-s', activeDeviceId, 'shell', 'uiautomator', 'dump', '/sdcard/hmr-window.xml'], { encoding: 'utf8' })
  const xml = spawnSync('adb', ['-s', activeDeviceId, 'exec-out', 'cat', '/sdcard/hmr-window.xml'], { encoding: 'utf8', timeout: 30_000 }).stdout
  const bounds = xml.match(/text="(?:ignore|忽略)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/i)
  if (bounds) {
    const x = Math.round((Number(bounds[1]) + Number(bounds[3])) / 2)
    const y = Math.round((Number(bounds[2]) + Number(bounds[4])) / 2)
    spawnSync('adb', ['-s', activeDeviceId, 'shell', 'input', 'tap', String(x), String(y)])
    await sleep(500)
  }
}

async function iosExternalPromptVisible() {
  const screenshotPath = path.join(reportRoot, '.ios-permission.png')
  const screenshot = spawnSync('xcrun', ['simctl', 'io', activeDeviceId, 'screenshot', screenshotPath], { encoding: 'utf8' })
  if (screenshot.status !== 0) return false
  const visionScript = `
import AppKit
import Vision
let image = NSImage(contentsOfFile: CommandLine.arguments[1])!
var rect = NSRect(origin: .zero, size: image.size)
let cgImage = image.cgImage(forProposedRect: &rect, context: nil, hints: nil)!
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
try VNImageRequestHandler(cgImage: cgImage).perform([request])
print(request.results?.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\\n") ?? "")
`
  const recognized = spawnSync('swift', ['-e', visionScript, screenshotPath], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  }).stdout
  await fs.rm(screenshotPath, { force: true })
  return /要求.*不跟踪|允许.*跟踪|Ask App Not to Track|Allow.*Track|不匹配的版本|version.*mismatch/i.test(recognized)
}

async function readDeviceAppResources(platform) {
  if (platform === 'app-android') {
    const base = '/storage/emulated/0/Android/data/io.dcloud.HBuilder/apps/HBuilder/www'
    const service = readAndroidDeviceFile(`${base}/app-service.js`, 'service')
    const css = readAndroidDeviceFile(`${base}/app.css`, 'css')
    return { css, service }
  }
  const container = spawnSync('xcrun', [
    'simctl',
    'get_app_container',
    activeDeviceId,
    'io.dcloud.HBuilder',
    'data',
  ], { encoding: 'utf8', timeout: 30_000 }).stdout.trim()
  const base = path.join(container, 'Documents', 'Pandora', 'apps', 'HBuilder', 'www')
  return {
    css: await fs.readFile(path.join(base, 'app.css'), 'utf8'),
    service: await fs.readFile(path.join(base, 'app-service.js'), 'utf8'),
  }
}

function readAndroidDeviceFile(remotePath, suffix) {
  const readablePath = `/sdcard/Download/hmr-${process.pid}-${suffix}`
  const copy = spawnSync('adb', ['-s', activeDeviceId, 'shell', 'cp', remotePath, readablePath], { encoding: 'utf8' })
  if (copy.status !== 0) {
    return ''
  }
  const content = spawnSync('adb', ['-s', activeDeviceId, 'exec-out', 'cat', readablePath], {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  }).stdout
  spawnSync('adb', ['-s', activeDeviceId, 'shell', 'rm', readablePath])
  return content
}

function parseHbuilderxRuntimeErrors(log) {
  return log.split('\n').filter(line => /---BEGIN:EXCEPTION---|\$RUNTIME_ERROR\$|TypeError|ReferenceError/i.test(line))
}

function appProcessId(platform) {
  if (platform === 'app-android') {
    return spawnSync('adb', ['-s', activeDeviceId, 'shell', 'pidof', 'io.dcloud.HBuilder'], { encoding: 'utf8', timeout: 30_000 }).stdout.trim()
  }
  const output = spawnSync('xcrun', ['simctl', 'spawn', activeDeviceId, 'launchctl', 'list'], { encoding: 'utf8', timeout: 30_000 }).stdout
  return output.split('\n').find(line => line.includes('io.dcloud.HBuilder'))?.trim().split(/\s+/)[0] ?? ''
}

async function waitForOutput(child, matcher, timeout) {
  let output = ''
  child.stdout.on('data', (chunk) => {
    output += chunk.toString()
  })
  child.stderr.on('data', (chunk) => {
    output += chunk.toString()
  })
  await waitUntil(() => matcher.test(stripAnsi(output)), timeout, 200)
}

function stripAnsi(value) {
  return value.replaceAll(/\u001B\][\d;]*[A-Za-z]|\u001B\[[0-?]*[ -/]*[@-~]/g, '')
}

async function waitUntil(predicate, timeout, interval) {
  const startedAt = Date.now()
  let lastError
  while (Date.now() - startedAt < timeout) {
    if (interrupted) {
      throw new Error('Interrupted while waiting for HMR evidence')
    }
    try {
      if (await predicate()) {
        return
      }
    }
    catch (error) {
      lastError = error
    }
    await sleep(interval)
  }
  throw new Error(`Timed out after ${timeout} ms${lastError ? `: ${lastError.message}` : ''}`)
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function includesRgb(value, expected) {
  const numbers = String(value).match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number) ?? []
  return expected.every((number, index) => Math.abs(number - numbers[index]) <= 2)
}

function matchesRadius(value, stateName) {
  const radius = Number.parseFloat(String(value))
  if (!Number.isFinite(radius)) {
    return false
  }
  const expectedRpx = stateName === 'initial' ? 18 : 30
  return String(value).includes('rpx')
    ? Math.abs(radius - expectedRpx) <= 1
    : Math.abs(radius - expectedRpx / 2) <= 2
}

function isPlatformBorder(value, platform) {
  const [red = 0, green = 0, blue = 0] = String(value).match(/\d+(?:\.\d+)?/g)?.slice(0, 3).map(Number) ?? []
  if (platform === 'mp-weixin') {
    return blue > 180 && blue > red * 1.5 && blue > green
  }
  return red > 180 && red > green * 2 && red > blue * 1.5
}

function hexToRgb(hex) {
  const value = Number.parseInt(hex.slice(1), 16)
  return [value >> 16, (value >> 8) & 255, value & 255]
}

function parseArgs(rawArgs) {
  const parsed = {}
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index]
    if (!arg.startsWith('--')) {
      continue
    }
    const key = arg.slice(2)
    const value = rawArgs[index + 1]
    if (!value || value.startsWith('--')) {
      parsed[key] = true
    }
    else {
      parsed[key] = value
      index += 1
    }
  }
  return parsed
}

function parseRoundCount(parsed) {
  const raw = parsed.rounds ?? (parsed.benchmark ? 10 : 1)
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`--rounds must be a positive integer, received ${raw}`)
  }
  return value
}

function summarizeTimings(rounds) {
  const metrics = ['sourceToHmrMs', 'hmrToRuntimeMs', 'sourceToRuntimeMs']
  return Object.fromEntries(metrics.map(metric => [metric, summarizeValues(rounds.map(round => round[metric]))]))
}

function summarizeValues(values) {
  const sorted = values.filter(value => Number.isFinite(value)).sort((left, right) => left - right)
  if (sorted.length === 0) {
    return { count: 0, p50: null, p95: null, mean: null, min: null, max: null, stddev: null }
  }
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length
  const variance = sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / sorted.length
  return {
    count: sorted.length,
    p50: roundMs(percentile(sorted, 0.5)),
    p95: roundMs(percentile(sorted, 0.95)),
    mean: roundMs(mean),
    min: roundMs(sorted[0]),
    max: roundMs(sorted.at(-1)),
    stddev: roundMs(Math.sqrt(variance)),
  }
}

function percentile(sorted, fraction) {
  if (sorted.length === 1) return sorted[0]
  const position = (sorted.length - 1) * fraction
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

function roundMs(value) {
  return Number(value.toFixed(2))
}

function packageVersion(name, resolver = templateRequire) {
  try {
    return resolver(`${name}/package.json`).version
  }
  catch {
    return 'unknown'
  }
}

function commandText(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { cwd, encoding: 'utf8', timeout: 10_000 })
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    .trim()
    .replaceAll(String.fromCharCode(27), '')
    .replace(/\[[0-9;]*m/g, '')
    .split('\n')[0] || 'unknown'
}

function installSignalHandler(signal) {
  process.once(signal, () => {
    interrupted = true
    process.exitCode = 1
    fixture?.restoreSync()
    signalCommand(activeChild, activeChildStopSignal)
    signalCommand(activeCompilerChild)
  })
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
