/* eslint-disable no-undef */
/* eslint-disable functional/no-let, functional/no-loop-statements */

import {
  classifyResponse,
  cloudflareChallengeError
} from "../../logic/detect-challenge"
import type { RequestOption, RequestResponse } from "../index"

// Mirrors the headless-WebView polling in ~/app CloudflareManager:
// wait for the page to load, then poll until the challenge markers are
// gone (managed challenges usually clear themselves within seconds).
const LOAD_TIMEOUT_MS = 30_000
const CHALLENGE_POLL_TIMEOUT_MS = 15_000
const CHALLENGE_POLL_INTERVAL_MS = 1_000

type TabBodySpec =
  | { kind: "none" }
  | { kind: "text"; text: string }
  | { kind: "form"; entries: [string, string][] }

interface TabFetchSpec {
  url: string
  method: string
  headers: Record<string, string>
  body: TabBodySpec
  responseType: "arraybuffer" | "json" | "text"
}

// Runs in the target page's MAIN world via chrome.scripting.executeScript.
// It must stay self-contained: no imports or outer-scope references are
// available when the function source is serialized into the page.
async function fetchInPage(spec: TabFetchSpec): Promise<RequestResponse> {
  let body: FormData | string | undefined
  if (spec.body.kind === "form") {
    body = new FormData()
    for (const [key, value] of spec.body.entries) body.append(key, value)
  } else if (spec.body.kind === "text") {
    body = spec.body.text
  }

  const res = await fetch(spec.url, {
    method: spec.method,
    headers: spec.headers,
    body,
    credentials: "include"
  })

  const headers: Record<string, string> = {}
  res.headers.forEach((value, key) => {
    headers[key] = value
  })

  // The tab is a real rendered page, so its own scripts have already
  // run: harvest their proof-of-view proof and transformed token
  // (pv depends on real layout offsets and cannot be recomputed
  // faithfully from the raw HTML).
  const pageGlobals = window as unknown as Record<string, unknown>
  if (typeof pageGlobals._avsPv === "string")
    headers["x-avs-pv"] = pageGlobals._avsPv
  if (typeof pageGlobals._avsSk === "string")
    headers["x-avs-sk"] = pageGlobals._avsSk

  let data: string
  if (spec.responseType === "arraybuffer") {
    const bytes = new Uint8Array(await res.arrayBuffer())
    let binary = ""
    const chunkSize = 0x8000
    for (let i = 0; i < bytes.length; i += chunkSize)
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
    data = btoa(binary)
  } else {
    data = await res.text()
  }

  return { status: res.status, url: res.url, headers, data }
}

// Same challenge check as the WebView polling in ~/app. Self-contained
// for the same executeScript reason as fetchInPage above.
function readChallengeInPage(): boolean {
  const text = document.body?.innerText ?? ""
  return (
    document.title.includes("Just a moment") ||
    text.includes("cf-challenge") ||
    text.includes("ray-id") ||
    document.querySelector(".captcha-placeholder") !== null
  )
}

const READ_CHALLENGE_CODE = `(${readChallengeInPage.toString()})()`

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function execInMainWorld<T>(
  tabId: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  func: (...args: any[]) => unknown,
  args: unknown[] = []
): Promise<T | undefined> {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.scripting?.executeScript !== "function"
  )
    return undefined
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func,
    args
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any)
  return results?.[0]?.result as T | undefined
}

async function isStillChallenging(tabId: number): Promise<boolean> {
  const main = await execInMainWorld<boolean>(tabId, readChallengeInPage)
  if (main !== undefined) return main

  // MV2 fallback: tabs.executeScript has no MAIN world, but reading the
  // DOM from an isolated world is enough for the challenge check.
  try {
    const [value] = await chrome.tabs.executeScript(tabId, {
      code: READ_CHALLENGE_CODE
    })
    return value ?? false
  } catch {
    return false
  }
}

async function waitForChallengeCleared(
  tabId: number,
  timeoutMs = CHALLENGE_POLL_TIMEOUT_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  const poll = async (): Promise<boolean> => {
    if (!(await isStillChallenging(tabId))) return true
    if (Date.now() >= deadline) return false
    await delay(CHALLENGE_POLL_INTERVAL_MS)
    return poll()
  }
  return poll()
}

function waitForTabComplete(
  tabId: number,
  timeoutMs = LOAD_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      resolve(value)
    }
    const onUpdated = (
      id: number,
      info: chrome.tabs.TabChangeInfo
    ) => {
      if (id === tabId && info.status === "complete") finish(true)
    }
    const onRemoved = (id: number) => {
      if (id === tabId) finish(false)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    // The tab may already be complete before the listeners attach.
    // eslint-disable-next-line no-void
    void (async () => {
      try {
        const tab = await chrome.tabs.get(tabId)
        if (tab.status === "complete") finish(true)
      } catch {
        finish(false)
      }
    })()
  })
}

interface OriginTabSession {
  tabId: number
  refs: number
  ready: Promise<boolean>
}

const originTabs = new Map<string, OriginTabSession>()

async function acquireOriginTab(
  origin: string,
  tabUrl: string
): Promise<{
  tabId: number
  ready: Promise<boolean>
  release: (keepFocused: boolean) => Promise<void>
}> {
  let session = originTabs.get(origin)
  if (!session) {
    const tab = await chrome.tabs.create({ url: tabUrl, active: false })
    if (tab.id === undefined) throw new Error("Failed to create tab")
    session = {
      tabId: tab.id,
      refs: 0,
      ready: waitForTabComplete(tab.id)
    }
    originTabs.set(origin, session)
  }
  session.refs += 1
  const current = session
  return {
    tabId: current.tabId,
    ready: current.ready,
    release: async (keepFocused: boolean) => {
      current.refs -= 1
      if (current.refs > 0) return
      if (originTabs.get(origin) === current) originTabs.delete(origin)
      if (!keepFocused)
        await chrome.tabs.remove(current.tabId).catch(() => undefined)
    }
  }
}

export async function focusTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  await chrome.tabs.update(tabId, { active: true }).catch(() => undefined)
  if (tab?.windowId !== undefined) {
    await chrome.windows
      .update(tab.windowId, { focused: true })
      .catch(() => undefined)
  }
}

/** Open the target page in a new focused tab for manual challenge solving. */
export async function openFocusedTab(url: string): Promise<void> {
  const tab = await chrome.tabs.create({ url, active: true })
  if (tab.id !== undefined) await focusTab(tab.id)
}

async function executeRequestInTab(
  tabId: number,
  req: RequestOption
): Promise<RequestResponse | undefined> {
  const spec: TabFetchSpec = {
    url: req.url,
    method: req.method ?? "GET",
    headers: req.headers ?? {},
    responseType: req.responseType ?? "text",
    body:
      req.data === undefined
        ? { kind: "none" }
        : typeof req.data === "string"
          ? { kind: "text", text: req.data }
          : {
              kind: "form",
              entries: Object.entries(req.data).map(
                ([key, value]) => [key, String(value)] as [string, string]
              )
            }
  }
  return execInMainWorld<RequestResponse>(tabId, fetchInPage, [spec])
}

/**
 * Send the request from inside a background tab on the target origin:
 * open (or reuse) a background tab, wait for it to load and for any
 * interstitial challenge to clear, then fetch from the page's MAIN
 * world. Falls back to a plain background fetch after the tab has
 * loaded when MAIN-world execution is unavailable (MV2), so a freshly
 * cleared cookie still helps. If the result is still challenged, the
 * tab is focused for the user and the request is failed.
 */
export async function runRequestInTab(
  req: RequestOption,
  fallbackFetch: () => Promise<RequestResponse>
): Promise<RequestResponse> {
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  const origin = new URL(req.url).origin
  const method = (req.method ?? "GET").toUpperCase()
  // Navigating a non-GET endpoint directly can trigger downloads or
  // error pages; the origin root is enough to establish the context.
  const tabUrl = method === "GET" ? req.url : `${origin}/`

  const session = await acquireOriginTab(origin, tabUrl)
  let keepFocused = false
  try {
    await session.ready

    if (!(await waitForChallengeCleared(session.tabId))) {
      keepFocused = true
      await focusTab(session.tabId)
      throw cloudflareChallengeError(req.url)
    }

    const viaTab = await executeRequestInTab(session.tabId, req).catch(
      () => undefined
    )
    const res = viaTab ?? (await fallbackFetch())

    const classification = classifyResponse({
      status: res.status,
      headers: res.headers,
      bodyText: typeof res.data === "string" ? res.data : undefined
    })
    if (classification !== "ok") {
      keepFocused = true
      await focusTab(session.tabId)
      throw cloudflareChallengeError(
        req.url,
        classification === "cloudflare"
          ? `Cloudflare challenge requires manual verification: ${req.url}`
          : `Request still blocked after retrying in tab: ${req.url}`
      )
    }

    return res
  } finally {
    await session.release(keepFocused)
  }
}
