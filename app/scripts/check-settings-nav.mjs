// Dev check: boot the app on throwaway folders, open Settings the way a user does, and read
// the navigation rail. Used to prove a settings page is absent when its host feature is off
// (the cloud account page must not appear while the relay entry stays closed).
// Usage: node scripts/check-settings-nav.mjs [page]
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { mockKeychainArgs } from '../src/legacy.mjs'

const want = process.argv[2] ?? null
if (!process.env.DS_BOT_HOME || !process.env.DS_BOT_SHELL_DATA) {
  console.error('check: set DS_BOT_HOME and DS_BOT_SHELL_DATA to throwaway folders')
  process.exit(2)
}
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const electron = createRequire(import.meta.url)('electron')
const port = 9300 + Math.floor(Math.random() * 600)
const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env
if (env.DS_BOT_TELEMETRY_DISABLED === undefined && env.DS_BOT_TELEMETRY_URL === undefined) {
  env.DS_BOT_TELEMETRY_DISABLED = '1'
}
const child = spawn(electron, [root, ...mockKeychainArgs(), `--remote-debugging-port=${String(port)}`], { stdio: 'inherit', env })
const exited = new Promise((done) => { child.once('exit', (code, signal) => { done({ code, signal }) }) })

async function appPage(deadline) {
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${String(port)}/json/list`)).json()
      const page = targets.find((target) => target.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\//u.test(target.url))
      if (page) return page
    } catch {
      // The debugging port is not listening yet.
    }
    await sleep(500)
  }
  throw new Error('check: the app window did not appear')
}

function devtools(url) {
  const socket = new WebSocket(url)
  const pending = new Map()
  let next = 1
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  const opened = new Promise((done, reject) => {
    socket.addEventListener('open', done, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  const call = (method, params = {}) => new Promise((done, reject) => {
    const id = next++
    pending.set(id, { resolve: done, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
  return { opened, call, close: () => { socket.close() } }
}

const evaluate = async (cdp, expression) => {
  const { result, exceptionDetails } = await cdp.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (exceptionDetails) throw new Error(exceptionDetails.text ?? 'evaluate failed')
  return result.value
}

try {
  const page = await appPage(Date.now() + 60_000)
  const cdp = devtools(page.webSocketDebuggerUrl)
  await cdp.opened
  await sleep(8000)
  const targets = await (await fetch(`http://127.0.0.1:${String(port)}/json/list`)).json()
  console.log('check: targets ' + JSON.stringify(targets.filter((t) => t.type === 'page').map((t) => t.url)))
  const clicked = await evaluate(cdp, `(() => {
    const trigger = document.querySelector('.bt-settings-trigger')
    if (trigger !== null) { trigger.click(); return 'trigger' }
    const hint = [...document.querySelectorAll('button, a, [role="button"], li, div')]
      .filter((node) => node.children.length === 0 && /设置|Settings/u.test(node.textContent ?? ''))
      .pop()
    if (hint !== undefined) { hint.click(); return 'text:' + (hint.textContent ?? '').trim() }
    return 'no-trigger'
  })()`)
  console.log(`check: settings trigger ${String(clicked)}`)
  await sleep(1500)
  if (want !== null) {
    await evaluate(cdp, `(() => {
      const hit = [...document.querySelectorAll('.bt-settings-nav [data-page], .bt-settings-nav button')]
        .find((node) => (node.textContent ?? '').trim() === ${JSON.stringify(want)})
      hit?.click()
      return hit !== null
    })()`)
    await sleep(1200)
  }
  const nav = await evaluate(cdp, `(() => {
    const rail = document.querySelector('.bt-settings-nav')
    if (rail === null) return null
    return {
      sections: [...rail.querySelectorAll('section, .bt-settings-group')].map((node) => (node.textContent ?? '').trim()).filter(Boolean),
      pages: [...rail.querySelectorAll('button, a, [role="button"]')].map((node) => (node.textContent ?? '').trim()).filter(Boolean),
    }
  })()`)
  const cloud = await evaluate(cdp, `(() => {
    const nodes = [...document.querySelectorAll('.bt-cloud-account')]
    return { count: nodes.length, text: nodes.map((node) => (node.textContent ?? '').trim().slice(0, 200)) }
  })()`)
  console.log(`check: cloud account blocks ${JSON.stringify(cloud)}`)
  const text = await evaluate(cdp, 'document.body.innerText.slice(0, 400)')
  const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' })
  writeFileSync(resolve('/tmp/settings-nav.png'), Buffer.from(data, 'base64'))
  console.log(`check: nav ${JSON.stringify(nav)}`)
  console.log(`check: page text ${JSON.stringify(text)}`)
  console.log(`check: screenshot /tmp/settings-nav.png`)
  const labels = nav?.pages ?? []
  console.log(`check: pages ${labels.length}: ${labels.join(' | ')}`)
  console.log(`check: has Account page => ${labels.includes('Account') || labels.some((label) => label.includes('Account'))}`)
  void cdp.call('Runtime.evaluate', { expression: 'window.close()' }).catch(() => undefined)
  await sleep(2000)
  const version = await (await fetch(`http://127.0.0.1:${String(port)}/json/version`)).json()
  const browser = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((done, reject) => {
    browser.addEventListener('open', done, { once: true })
    browser.addEventListener('error', reject, { once: true })
  })
  browser.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
  browser.close()
} catch (error) {
  console.error(error)
  child.kill()
  process.exitCode = 1
}
const outcome = await Promise.race([exited, sleep(40_000).then(() => undefined)])
if (outcome === undefined) {
  console.error('check: the app did not exit after the quit')
  child.kill()
  process.exitCode = 1
} else {
  console.log(`check: app exited (code ${String(outcome.code)}, signal ${String(outcome.signal)})`)
}
process.exit()
