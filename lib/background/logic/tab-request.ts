/* eslint-disable no-undef */
/* eslint-disable functional/no-let, functional/no-loop-statements */

import {
  adblockBlockedError,
  classifyResponse,
  cloudflareChallengeError
} from "../../logic/detect-challenge"
import type {
  PlayerCapturePlaylist,
  PlayerCaptureRequest,
  PlayerCaptureResult,
  PlayerCaptureSegKeyResult,
  RequestOption,
  RequestResponse
} from "../index"
import {
  installCaptureBlockRules,
  removeCaptureBlockRules
} from "./capture-rules"

// Mirrors the headless-WebView polling in ~/app CloudflareManager:
// wait for the page to load, then poll until the challenge markers are
// gone (managed challenges usually clear themselves within seconds).
const LOAD_TIMEOUT_MS = 30_000
const CHALLENGE_POLL_TIMEOUT_MS = 45_000
const CHALLENGE_POLL_INTERVAL_MS = 1_000
// Hard ceiling for the whole tab transport: without it, a request
// whose challenge never clears (or whose origin tab lands on an
// error page) leaves the page's bridge call pending forever and
// playback appears frozen with no error and no retry.
const TAB_REQUEST_TIMEOUT_MS = 20_000
// Live player-session capture: wait for the rendered player to expose
// `_avsKw` and its playlist URL, fetch that playlist in-frame, then
// keep the same iframe alive briefly so the caller's seg-key requests
// reuse the exact rendered session (same rotated kw / cookies).
const CAPTURE_PLAYLIST_TIMEOUT_MS = 30_000
const CAPTURE_SESSION_GRACE_MS = 30_000
const CAPTURE_POLL_INTERVAL_MS = 250
const CAPTURE_ACCESS_TIMEOUT_MS = 15_000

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
  // The seg-key wrap key bound to this page load: the HTML fetched
  // via fetch() carries a freshly rotated _avsKw, so only the page
  // global matches the session the playlist was issued to.
  if (typeof pageGlobals._avsKw === "string")
    headers["x-avs-kw"] = pageGlobals._avsKw
  // The player's fingerprint probe: segment (chunks) requests must
  // carry it as X-Client-Env or the origin answers 403
  // "Missing segment token".
  const probe = pageGlobals._avsProbe as { envHash?: unknown } | undefined
  if (typeof probe?.envHash === "string")
    headers["x-client-env"] = probe.envHash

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

interface PlaylistPageResult {
  pending?: boolean
  inFlight?: boolean
  error?: string
  status?: number
  body?: string
  diag?: unknown
  playlist?: PlayerCapturePlaylist
}

// Runs in the live player iframe's MAIN world. Installs network hooks
// (to learn the playlist URL/player env without touching playback) and
// pauses media elements, then fetches the rendered session's own raw
// playlist with credentials included. Does not click play/seek or let
// JWPlayer fetch media segments (capture block rules stop those at the
// network layer). Self-contained for executeScript serialization.
async function capturePlaylistInPage(
  sessionTimeoutMs: number
): Promise<PlaylistPageResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as unknown as Record<string, any>
  const abs = (value: string): string => {
    try {
      return new URL(value, w.location.href).href
    } catch {
      return value
    }
  }
  const recordUrl = (value: unknown): void => {
    try {
      if (typeof value !== "string" || !value) return
      if (value.indexOf("/playlist/") >= 0 || /\.m3u8(\?|#|$)/i.test(value)) {
        if (!w.__playlistUrl) w.__playlistUrl = abs(value)
      }
    } catch {
      // Ignore hook failures; the playlist URL is also discoverable
      // from JWPlayer/perf entries.
    }
  }

  if (!w.__avsCaptureHooks) {
    w.__avsCaptureHooks = true
    try {
      const originalFetch = w.fetch
      if (typeof originalFetch === "function") {
        w.fetch = function (
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          input: any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          init?: any
        ) {
          try {
            recordUrl(typeof input === "string" ? input : input?.url)
            const headers = init?.headers || input?.headers
            let env = ""
            if (headers?.get) {
              env =
                headers.get("X-Client-Env") || headers.get("x-client-env") || ""
            } else if (headers && typeof headers === "object") {
              for (const key of Object.keys(headers))
                if (String(key).toLowerCase() === "x-client-env")
                  env = String(headers[key])
            }
            if (env) w.__segEnv = env
          } catch {
            // ignore
          }
          return originalFetch.apply(this, arguments as never)
        }
      }
    } catch {
      // ignore
    }
    try {
      const XHR = w.XMLHttpRequest
      if (XHR?.prototype?.open) {
        const open = XHR.prototype.open
        const setRequestHeader = XHR.prototype.setRequestHeader
        if (typeof setRequestHeader === "function") {
          XHR.prototype.setRequestHeader = function (
            name: string,
            value: string
          ) {
            try {
              if (String(name).toLowerCase() === "x-client-env" && value)
                w.__segEnv = String(value)
            } catch {
              // ignore
            }
            return setRequestHeader.apply(this, arguments as never)
          }
        }
        XHR.prototype.open = function (_method: string, url: unknown) {
          try {
            recordUrl(String(url))
          } catch {
            // ignore
          }
          return open.apply(this, arguments as never)
        }
      }
    } catch {
      // ignore
    }
  }

  const pauseMedia = (): void => {
    try {
      const media = w.document?.querySelectorAll?.("video, audio")
      if (media) {
        for (let index = 0; index < media.length; index++) {
          try {
            if (!media[index].paused) media[index].pause()
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
    try {
      if (typeof w.jwplayer === "function") {
        const player = w.jwplayer()
        if (player && typeof player.pause === "function") player.pause()
      }
    } catch {
      // ignore
    }
  }
  const startPausingMedia = (): void => {
    pauseMedia()
    if (!w.__avsPauseTimer) {
      w.__avsPauseTimer = setInterval(pauseMedia, 500)
    }
  }

  if (w.__avsCaptureResult) {
    startPausingMedia()
    return w.__avsCaptureResult
  }

  const kw = typeof w._avsKw === "string" ? w._avsKw : ""
  let candidate = ""
  const consider = (value: unknown): void => {
    if (candidate || typeof value !== "string" || !value) return
    if (value.indexOf("/playlist/") >= 0 || /\.m3u8(\?|#|$)/i.test(value))
      candidate = abs(value)
  }
  try {
    if (typeof w.jwplayer === "function") {
      const player = w.jwplayer()
      if (player) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const inspectItem = (item: any): void => {
          if (!item) return
          consider(item.file)
          if (Array.isArray(item.sources))
            for (const source of item.sources)
              consider(source?.file || source?.src)
        }
        if (typeof player.getPlaylist === "function") {
          const list = player.getPlaylist()
          if (Array.isArray(list)) for (const item of list) inspectItem(item)
        }
        if (typeof player.getPlaylistItem === "function")
          inspectItem(player.getPlaylistItem())
        if (typeof player.getConfig === "function") {
          const config = player.getConfig()
          const list = config?.playlist
          if (Array.isArray(list)) for (const item of list) inspectItem(item)
        }
      }
    }
  } catch {
    // ignore
  }
  if (!candidate) consider(w.__playlistUrl)
  if (!candidate) {
    try {
      const entries = w.performance?.getEntriesByType?.("resource") || []
      for (let index = entries.length - 1; index >= 0; index--) {
        consider(entries[index]?.name)
        if (candidate) break
      }
    } catch {
      // ignore
    }
  }

  if (!kw || !candidate) {
    // Mirror the Android capture nudge: the player may only request
    // its playlist source after playback starts. Media segment
    // requests are blocked at the network layer while this runs, and
    // media is paused as soon as the playlist URL is available.
    const readyState = w.document?.readyState || ""
    if (readyState === "complete" && !w.__avsReadyAt)
      w.__avsReadyAt = Date.now()
    const idleWait = Date.now() - Number(w.__avsReadyAt || Date.now())
    const playAt = Number(w.__avsPlayAt || 0)
    if (
      Number(w.__avsPlayTries || 0) < 60 &&
      (idleWait > 2500 || w.__avsCaptureFailed) &&
      Date.now() - playAt > 500
    ) {
      w.__avsPlayAt = Date.now()
      w.__avsPlayTries = Number(w.__avsPlayTries || 0) + 1
      try {
        const button = w.document?.querySelector?.(".jw-icon-display")
        if (button && typeof button.click === "function") button.click()
      } catch {
        // ignore
      }
      try {
        if (typeof w.jwplayer === "function") {
          const player = w.jwplayer()
          if (player && typeof player.play === "function") player.play()
        }
      } catch {
        // ignore
      }
    }
    return {
      pending: true,
      diag: {
        pending: true,
        hasKw: Boolean(kw),
        hasPlaylist: Boolean(candidate),
        hasProbe: Boolean(w._avsProbe?.envHash),
        hasJw: typeof w.jwplayer === "function",
        readyState,
        title: w.document?.title || "",
        href: w.location?.href || ""
      }
    }
  }

  if (w.__avsCaptureStarted) {
    startPausingMedia()
    const startedAt = Number(w.__avsCaptureStartedAt || 0)
    if (Date.now() - startedAt > sessionTimeoutMs) {
      return { error: "playlist-fetch-timeout" }
    }
    return { pending: true, inFlight: true }
  }
  w.__avsCaptureStarted = true
  w.__avsCaptureStartedAt = Date.now()
  startPausingMedia()

  // Start the fetch without blocking this executeScript call so the
  // background poller can observe completion via __avsCaptureResult.
  void (async () => {
    try {
      const res = await w.fetch(candidate, {
        credentials: "include",
        cache: "no-store"
      })
      const headers: Record<string, string> = {}
      const headerNames = [
        "x-envelope",
        "x-edge-tag",
        "x-cache-node",
        "x-request-trace",
        "x-proxy-digest",
        "x-client-env"
      ]
      for (const name of headerNames)
        headers[name] = res.headers?.get?.(name) || ""
      const body = await res.text()
      if (!res.ok) {
        w.__avsCaptureResult = {
          error: `playlist HTTP ${res.status}`,
          status: res.status,
          body: body.slice(0, 200),
          diag: {
            href: w.location?.href || "",
            title: w.document?.title || ""
          }
        }
        return
      }
      const envHash = String(
        w.__segEnv || w._avsProbe?.envHash || headers["x-client-env"] || ""
      )
      if (envHash) w.__segEnv = envHash
      w.__playlistUrl = res.url || candidate
      w.__avsCaptureResult = {
        playlist: {
          body,
          headers,
          kw,
          envHash,
          origin: w.location?.origin || "",
          playlistUrl: res.url || candidate,
          harden: Boolean(w._avsCryptoHarden),
          hardenShadow: Boolean(w._avsCryptoHardenShadow)
        }
      }
    } catch (error) {
      w.__avsCaptureResult = {
        error: `playlist fetch failed: ${String(error)}`
      }
    }
  })()

  return { pending: true, inFlight: true }
}

// Fetch every seg-key directly inside the same rendered player frame
// with the proofs/env computed from its live `_avsKw`, matching the
// Android capture direct flow. Self-contained for executeScript.
async function fetchSegKeysInPage(spec: {
  expectedKw?: string
  segKeys: { url: string; proof?: string; env?: string }[]
}): Promise<PlayerCaptureResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = window as unknown as Record<string, any>
  if (spec.expectedKw && w._avsKw !== spec.expectedKw)
    return { ok: false, error: "session-changed" }
  try {
    const media = w.document?.querySelectorAll?.("video, audio")
    if (media) {
      for (let index = 0; index < media.length; index++) {
        try {
          if (!media[index].paused) media[index].pause()
        } catch {
          // ignore
        }
      }
    }
    if (typeof w.jwplayer === "function") {
      const player = w.jwplayer()
      if (player && typeof player.pause === "function") player.pause()
    }
  } catch {
    // ignore
  }

  const results: PlayerCaptureSegKeyResult[] = []
  for (const item of spec.segKeys) {
    try {
      const headers: Record<string, string> = { "X-Avs-Direct": "1" }
      if (item.proof) headers["X-Seg-Proof"] = item.proof
      if (item.env) headers["X-Client-Env"] = item.env
      let target = item.url
      try {
        target = new URL(item.url, w.location?.href || undefined).href
      } catch {
        // Keep the raw URL when it cannot be resolved.
      }
      const res = await w.fetch(target, {
        headers,
        credentials: "include",
        cache: "no-store"
      })
      if (!res.ok) {
        results.push({ url: item.url, ok: false, status: res.status })
        continue
      }
      const bytes = new Uint8Array(await res.arrayBuffer())
      let binary = ""
      const chunkSize = 0x8000
      for (let index = 0; index < bytes.length; index += chunkSize)
        binary += String.fromCharCode(
          ...bytes.subarray(index, index + chunkSize)
        )
      results.push({
        url: item.url,
        ok: true,
        status: res.status,
        data: btoa(binary)
      })
    } catch (error) {
      results.push({ url: item.url, ok: false, error: String(error) })
    }
  }
  return { ok: true, segKeys: results }
}

// Same challenge check as the WebView polling in ~/app. Self-contained
// for the same executeScript reason as fetchInPage above.
function readChallengeInPage(): boolean {
  const text = document.body?.innerText ?? ""
  return (
    document.title.includes("Just a moment") ||
    text.includes("cf-challenge") ||
    text.includes("ray-id") ||
    document.querySelector(".captcha-placeholder") !== null ||
    // JS-gate shell: empty title + empty body while the challenge
    // script is still running (a served playlist/text page has
    // body text, so this does not false-positive on real content).
    (document.title === "" && text.trim() === "")
  )
}

const READ_CHALLENGE_CODE = `(${readChallengeInPage.toString()})()`

// Mirrors ADBLOCK_WARNING_MARKERS in ../../logic/detect-challenge.
// Self-contained for the same executeScript reason as above.
function readAdblockWarningInPage(): boolean {
  const text = (document.body?.innerText ?? "").toLowerCase()
  return (
    text.includes("adblock") ||
    text.includes("ad-block") ||
    text.includes("ad blocker") ||
    text.includes("chặn quảng cáo") ||
    text.includes("trình chặn quảng cáo") ||
    text.includes("please whitelist") ||
    text.includes("disable your blocker")
  )
}

const READ_ADBLOCK_CODE = `(${readAdblockWarningInPage.toString()})()`

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function execInMainWorld<T>(
  tabId: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  func: (...args: any[]) => unknown,
  args: unknown[] = [],
  frameId?: number,
  timeoutMs = 10_000
): Promise<T | undefined> {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.scripting?.executeScript !== "function"
  )
    return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const execTimeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs)
    })
    const results = await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId ?? 0] },
        world: "MAIN",
        func,
        args
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any),
      execTimeout
    ])
    return results?.[0]?.result as T | undefined
  } catch {
    // Frame is showing a browser error page (transient origin 5xx
    // during navigation) or has no usable frame: report "no result"
    // instead of leaking Chrome's "Frame with ID 0 is showing error
    // page" to callers.
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function isStillChallenging(
  tabId: number,
  frameId?: number
): Promise<boolean> {
  const main = await execInMainWorld<boolean>(
    tabId,
    readChallengeInPage,
    [],
    frameId
  )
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

async function hasAdblockWarning(
  tabId: number,
  frameId?: number
): Promise<boolean> {
  const main = await execInMainWorld<boolean>(
    tabId,
    readAdblockWarningInPage,
    [],
    frameId
  )
  if (main !== undefined) return main

  try {
    const [value] = await chrome.tabs.executeScript(tabId, {
      code: READ_ADBLOCK_CODE
    })
    return value ?? false
  } catch {
    return false
  }
}

async function waitForChallengeCleared(
  tabId: number,
  frameId: number | undefined,
  timeoutMs = CHALLENGE_POLL_TIMEOUT_MS
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  let activated = false
  const poll = async (): Promise<boolean> => {
    if (!(await isStillChallenging(tabId, frameId))) return true
    // Background tabs throttle the challenge script's timers and
    // network proof; activating the tab lets it pass on its own.
    if (!activated) {
      activated = true
      await chrome.tabs.update(tabId, { active: true }).catch(() => undefined)
    }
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
    const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo) => {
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
  idleTimer?: ReturnType<typeof setTimeout>
  /** URL the tab is currently anchored at (usually the player page). */
  url: string
  /**
   * Frame id of the embedded player iframe, once it has loaded.
   * The provider serves the player only inside a frame, so the
   * anchor tab itself stays on a host page the extension can
   * inject into and the player is embedded in a child frame;
   * fetch/harvest run in that frame.
   */
  frameId?: number
  /**
   * Resolve with the embedded frame id once the frame has loaded
   * (or a short timeout elapses). Callers must await this instead
   * of reading a frameId captured when the session was acquired:
   * embedding finishes asynchronously after acquisition returns.
   */
  frameReady?: Promise<number | undefined>
}

// Keep the origin tab (anchored at the first URL requested for the
// origin, usually the player page) alive briefly after release so
// follow-up requests (playlist, segments) run in the same page
// context. Closing it immediately forced later requests onto fresh
// tabs navigated straight to the target URL, whose missing player
// context makes the server answer with a different payload variant.
// After a successful tab harvest the anchor tab has done its job:
// close it promptly instead of letting it linger. Note Chrome
// clamps alarm delays to a ~30s minimum, so this is effectively
// ~30s (the setTimeout fallback only applies while the worker
// happens to stay alive). Tabs kept open for manual challenge /
// adblock handling are excluded.
const SESSION_CLOSE_AFTER_USE_MS = 3_000

const originTabs = new Map<string, OriginTabSession>()

// The service worker can be terminated while anchor tabs are open,
// losing the in-memory session map (and its idle-close timers) and
// orphaning those tabs forever — every later play after a worker
// restart would leave another tab behind. Track anchor tab ids in
// session storage and close leftovers from a previous instance on
// startup.
const ANCHOR_IDS_KEY = "avsAnchorTabIds"

function anchorStorageArea(): typeof chrome.storage.session | undefined {
  return chrome.storage?.session ?? chrome.storage.local
}

async function loadAnchorIds(): Promise<number[]> {
  try {
    const area = anchorStorageArea()
    if (!area) return []
    const result = await area.get(ANCHOR_IDS_KEY)
    const value = result[ANCHOR_IDS_KEY]
    return Array.isArray(value)
      ? value.filter((id) => typeof id === "number")
      : []
  } catch {
    return []
  }
}

async function saveAnchorIds(ids: number[]): Promise<void> {
  try {
    await anchorStorageArea()?.set({ [ANCHOR_IDS_KEY]: ids })
  } catch {
    // Storage unavailable; cleanup is best-effort.
  }
}

async function trackAnchorTab(tabId: number): Promise<void> {
  const ids = await loadAnchorIds()
  if (!ids.includes(tabId)) {
    ids.push(tabId)
    await saveAnchorIds(ids)
  }
}

async function untrackAnchorTab(tabId: number): Promise<void> {
  const ids = await loadAnchorIds()
  await saveAnchorIds(ids.filter((id) => id !== tabId))
}

// eslint-disable-next-line no-void
void (async () => {
  const orphanIds = await loadAnchorIds()
  if (!orphanIds.length) return
  await saveAnchorIds([])
  for (const tabId of orphanIds) {
    await removeCaptureBlockRules(tabId).catch(() => undefined)
    try {
      await chrome.tabs.remove(tabId)
    } catch {
      // Already closed.
    }
  }
})()

// Durable close timer: setTimeout dies with the service worker,
// so successful harvests scheduled their close via alarms instead.
// The alarm is (re)created on release and cleared when the tab is
// re-acquired; firing removes the anchor tab even if the worker
// was terminated in between.
const CLOSE_ANCHOR_ALARM = "avsCloseAnchorTab"

function scheduleAnchorClose(
  tabId: number,
  delayMs = SESSION_CLOSE_AFTER_USE_MS
): void {
  try {
    // AlarmCreateInfo has no tabId field; carry it in the name
    // suffix so the handler can recover it after a worker restart.
    chrome.alarms?.create(`${CLOSE_ANCHOR_ALARM}:${tabId}`, {
      delayInMinutes: Math.max(0.05, delayMs / 60000)
    })
  } catch {
    // alarms unavailable (older MV2 builds): setTimeout path covers it
  }
}

function cancelAnchorClose(tabId?: number): void {
  try {
    // eslint-disable-next-line no-void
    void chrome.alarms?.clear(CLOSE_ANCHOR_ALARM)
    if (tabId !== undefined) {
      // eslint-disable-next-line no-void
      void chrome.alarms?.clear(`${CLOSE_ANCHOR_ALARM}:${tabId}`)
    }
  } catch {
    // ignore
  }
}

try {
  chrome.alarms?.onAlarm.addListener(async (alarm) => {
    if (!alarm.name.startsWith(`${CLOSE_ANCHOR_ALARM}:`)) return
    const tabId = Number(alarm.name.slice(CLOSE_ANCHOR_ALARM.length + 1))
    if (!Number.isFinite(tabId)) return
    const ids = await loadAnchorIds()
    if (ids.includes(tabId))
      await saveAnchorIds(ids.filter((id) => id !== tabId))
    for (const [originKey, active] of originTabs) {
      if (active.tabId === tabId) originTabs.delete(originKey)
    }
    await removeCaptureBlockRules(tabId).catch(() => undefined)
    try {
      await chrome.tabs.remove(tabId)
    } catch {
      // Already closed.
    }
  })
} catch {
  // alarms unavailable: orphan cleanup on startup still applies
}

try {
  chrome.tabs.onRemoved?.addListener((tabId) => {
    for (const [originKey, active] of originTabs) {
      if (active.tabId === tabId) originTabs.delete(originKey)
    }
    // eslint-disable-next-line no-void
    void untrackAnchorTab(tabId)
    // eslint-disable-next-line no-void
    void removeCaptureBlockRules(tabId)
  })
} catch {
  // tabs API unavailable
}

// Embed the provider player in an iframe hosted on a page the
// extension can inject into. A top-level navigation to /player/*
// is rejected by the origin ("Video chỉ phát trong iframe" /
// frame-only player), and a cross-origin fetch from the app page
// has no player globals to harvest. This runs in the MAIN world of
// the anchor tab and polls until the frame reports loaded (or a
// short timeout).
interface EmbedResult {
  frameId?: number
  loaded: boolean
}

// Resolve the numeric frameId of the embedded player frame by
// asking every frame in the tab for its URL. webNavigation is not
// available to this worker build, so probe via scripting instead.
// The main frame of the anchor tab is example.com; the player
// subframe's URL may gain a trailing slash or query during load,
// so matching is by origin + pathname rather than exact href.
// Retries briefly because the subframe entry appears once the
// iframe starts loading its document.
async function resolvePlayerFrameId(
  tabId: number,
  frameUrl: string,
  timeoutMs = 10_000
): Promise<number | undefined> {
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  const wanted = new URL(frameUrl)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "MAIN",
        func: () => location.href
      })
      const match = results?.find((r) => {
        if (r.frameId === 0 || typeof r.result !== "string") return false
        try {
          // eslint-disable-next-line n/no-unsupported-features/node-builtins
          const u = new URL(r.result)
          return u.origin === wanted.origin && u.pathname === wanted.pathname
        } catch {
          return false
        }
      })
      if (match) return match.frameId
    } catch {
      // fall through to retry until the deadline
    }
    if (Date.now() >= deadline) return undefined
    await delay(250)
  }
}

async function embedPlayerFrame(
  tabId: number,
  frameUrl: string,
  force = false
): Promise<EmbedResult> {
  const embedFn = (url: string, forceReload: boolean): Promise<EmbedResult> => {
    const existing = document.getElementById(
      "avs-player-frame"
    ) as HTMLIFrameElement | null
    if (!forceReload && existing && existing.dataset.avsUrl === url) {
      return Promise.resolve({
        frameId: undefined,
        loaded: existing.dataset.avsLoaded === "1"
      })
    }
    existing?.remove()
    const frame = document.createElement("iframe")
    frame.id = "avs-player-frame"
    frame.dataset.avsUrl = url
    frame.src = url
    frame.style.cssText =
      "position:fixed;left:0;top:0;width:1280px;height:720px;border:0;visibility:visible"
    frame.setAttribute("allow", "autoplay; fullscreen")
    ;(document.body || document.documentElement).appendChild(frame)
    return new Promise<EmbedResult>((resolve) => {
      const deadline = Date.now() + 15_000
      const poll = (): void => {
        if (frame.dataset.avsLoaded === "1") {
          resolve({ loaded: true })
          return
        }
        if (Date.now() >= deadline) resolve({ loaded: false })
        setTimeout(poll, 250)
      }
      frame.addEventListener("load", () => {
        frame.dataset.avsLoaded = "1"
      })
      if (frame.contentWindow) {
        try {
          if ((frame.contentDocument?.readyState || "") === "complete")
            frame.dataset.avsLoaded = "1"
        } catch {
          // cross-origin access throws; the load event is authoritative
        }
      }
      poll()
    })
  }
  // The embed probe polls for up to 15s inside the page, so the
  // generic 10s executeScript ceiling would cut it off mid-load.
  const result = await execInMainWorld<EmbedResult>(
    tabId,
    embedFn,
    [frameUrl, force],
    0,
    20_000
  )
  const loaded = result?.loaded ?? false
  if (!loaded) return { loaded: false }
  const frameId = await resolvePlayerFrameId(tabId, frameUrl)
  return { loaded: true, frameId }
}

// Start embedding the player frame once the anchor tab itself has
// finished loading. Injecting before that races the initial
// about:blank/navigation document: the embed script lands in a
// document that is about to be replaced, so the iframe is lost and
// the harvest silently runs in the host page. The returned promise
// resolves with the frame id (or undefined when embedding failed)
// and is also stored on the session for later requests.
function startPlayerFrameEmbed(
  session: OriginTabSession,
  frameUrl: string,
  force = false
): Promise<number | undefined> {
  const promise = (async (): Promise<number | undefined> => {
    const ready = await session.ready.catch(() => false)
    if (!ready) return undefined
    const result = await embedPlayerFrame(session.tabId, frameUrl, force).catch(
      () => ({ loaded: false }) as EmbedResult
    )
    session.frameId = result.loaded ? result.frameId : undefined
    return session.frameId
  })()
  session.frameReady = promise
  return promise
}

interface ReleaseOptions {
  /** Delay before closing the anchor tab after release (default 3s). */
  keepOpenMs?: number
  /** Close the anchor tab immediately when the last ref releases. */
  closeNow?: boolean
}

interface OriginTabHandle {
  tabId: number
  ready: Promise<boolean>
  url: string
  frameId?: number
  frameReady?: Promise<number | undefined>
  release: (keepFocused: boolean, options?: ReleaseOptions) => Promise<void>
}

interface AcquireOriginOptions {
  blockCaptureResources?: boolean
  /** Re-embed the player iframe even when the player URL is unchanged. */
  forceEmbedPlayer?: boolean
  /** Only reuse an already-live tab; fail if none is active for the origin. */
  reuseExisting?: boolean
}

async function acquireOriginTab(
  origin: string,
  tabUrl: string,
  options: AcquireOriginOptions = {}
): Promise<OriginTabHandle> {
  // Hard ceiling on tab creation/reload: chrome.tabs.create/update
  // have no timeout of their own and a wedged call would otherwise
  // leave session.ready (and every caller awaiting it) pending
  // forever.
  let acquireTimer: ReturnType<typeof setTimeout> | undefined
  const acquireTimeout = new Promise<never>((_resolve, reject) => {
    acquireTimer = setTimeout(() => {
      reject(
        new Error(
          `Acquiring origin tab timed out after ${LOAD_TIMEOUT_MS}ms: ${tabUrl}`
        )
      )
    }, LOAD_TIMEOUT_MS)
  })
  try {
    return await Promise.race([
      acquireOriginTabInner(origin, tabUrl, options),
      acquireTimeout
    ])
  } finally {
    if (acquireTimer) clearTimeout(acquireTimer)
  }
}

async function acquireOriginTabInner(
  origin: string,
  tabUrl: string,
  options: AcquireOriginOptions = {}
): Promise<OriginTabHandle> {
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  const isPlayer = new URL(tabUrl).pathname.startsWith("/player/")
  // The provider origin root is not a usable host page: it serves a
  // bare "Cannot GET /" error with no content script, so script
  // execution there can never embed the player. Anchor the tab on
  // example.com instead — a stable page the extension can inject
  // into — and embed the player in an iframe from there.
  const anchorUrl = isPlayer ? "https://example.com/" : tabUrl
  let session = originTabs.get(origin)
  if (session) {
    const alive = await chrome.tabs
      .get(session.tabId)
      .then(() => true)
      .catch(() => false)
    if (!alive) {
      originTabs.delete(origin)
      session = undefined
    }
  }
  if (options.reuseExisting && (!session || session.url !== tabUrl)) {
    throw new Error("No active capture session for this player")
  }
  let shouldEmbed = false
  if (!session) {
    const tab = await chrome.tabs.create({ url: anchorUrl, active: false })
    if (tab.id === undefined) throw new Error("Failed to create tab")
    session = {
      tabId: tab.id,
      refs: 0,
      ready: waitForTabComplete(tab.id),
      url: tabUrl
    }
    originTabs.set(origin, session)
    // eslint-disable-next-line no-void
    void trackAnchorTab(tab.id)
    shouldEmbed = isPlayer
  } else if (
    // A fresh player page must be re-embedded so the harvested
    // pv/token globals belong to this session; playlist and
    // segment requests instead reuse the existing frame context.
    session.url !== tabUrl &&
    isPlayer
  ) {
    if (session.url !== anchorUrl) {
      await chrome.tabs
        .update(session.tabId, { url: anchorUrl })
        .catch(() => undefined)
      session.ready = waitForTabComplete(session.tabId)
    }
    session.url = tabUrl
    shouldEmbed = true
  } else if (isPlayer && options.forceEmbedPlayer) {
    session.url = tabUrl
    shouldEmbed = true
  }
  if (session.idleTimer) {
    clearTimeout(session.idleTimer)
    session.idleTimer = undefined
  }
  cancelAnchorClose(session.tabId)
  if (options.blockCaptureResources) {
    await installCaptureBlockRules(session.tabId).catch(() => undefined)
  }
  if (shouldEmbed) {
    startPlayerFrameEmbed(session, tabUrl, options.forceEmbedPlayer)
  }
  session.refs += 1
  const current = session
  return {
    tabId: current.tabId,
    ready: current.ready,
    // Live accessors, not snapshots: embedding finishes after
    // acquisition returns, and a retry may replace the frame.
    get url() {
      return current.url
    },
    get frameId() {
      return current.frameId
    },
    set frameId(value: number | undefined) {
      current.frameId = value
    },
    get frameReady() {
      return current.frameReady
    },
    set frameReady(value: Promise<number | undefined> | undefined) {
      current.frameReady = value
    },
    release: async (
      keepFocused: boolean,
      releaseOptions: ReleaseOptions = {}
    ) => {
      current.refs -= 1
      if (keepFocused) return
      if (current.refs > 0) return
      // Successful harvest: close promptly (3s grace for
      // back-to-back requests on the same origin) instead of
      // keeping the anchor tab around for the full idle window.
      // keepFocused tabs stay open for manual challenge solving.
      const delayMs = releaseOptions.closeNow
        ? 0
        : (releaseOptions.keepOpenMs ?? SESSION_CLOSE_AFTER_USE_MS)
      const cleanup = async (): Promise<void> => {
        if (originTabs.get(origin) === current) originTabs.delete(origin)
        await untrackAnchorTab(current.tabId)
        await removeCaptureBlockRules(current.tabId).catch(() => undefined)
        try {
          await chrome.tabs.remove(current.tabId)
        } catch {
          // Already closed.
        }
      }
      if (delayMs <= 0) {
        await cleanup()
        return
      }
      scheduleAnchorClose(current.tabId, delayMs)
      current.idleTimer = setTimeout(() => {
        // eslint-disable-next-line no-void
        void cleanup()
      }, delayMs)
    }
  }
}

const captureQueues = new Map<string, Promise<unknown>>()

function enqueueCapture<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = captureQueues.get(key) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(task)
  const tail = run.catch(() => undefined)
  captureQueues.set(key, tail)
  return run.finally(() => {
    if (captureQueues.get(key) === tail) captureQueues.delete(key)
  })
}

async function resolveSessionFrame(
  session: OriginTabHandle,
  playerUrl: string,
  timeoutMs = 5_000
): Promise<number | undefined> {
  let frameId = session.frameId
  if (session.frameReady) {
    const readyFrame = await session.frameReady.catch(() => undefined)
    if (readyFrame !== undefined) frameId = readyFrame
  }
  if (frameId === undefined) {
    frameId = await resolvePlayerFrameId(session.tabId, playerUrl, timeoutMs)
  }
  return frameId
}

async function capturePlaylistInTab(
  playerUrl: string,
  origin: string,
  capture: PlayerCaptureRequest
): Promise<PlayerCaptureResult> {
  // Always re-embed the iframe for a fresh capture: a new document
  // gets a fresh per-page `_avsKw` and its own player session while
  // sharing the anchor tab's cookies/storage (same browser profile).
  const session = await acquireOriginTab(origin, playerUrl, {
    blockCaptureResources: true,
    forceEmbedPlayer: true
  })
  // eslint-disable-next-line functional/no-let
  let keepAlive = false
  try {
    const ready = await session.ready.catch(() => false)
    if (!ready) return { ok: false, error: "anchor-tab-load-failed" }
    const frameId = await resolveSessionFrame(session, playerUrl)
    if (frameId === undefined) {
      return { ok: false, error: "player-frame-unavailable" }
    }
    if (
      !(await waitForChallengeCleared(
        session.tabId,
        frameId,
        CAPTURE_ACCESS_TIMEOUT_MS
      ))
    ) {
      await focusTab(session.tabId)
      return { ok: false, error: "cloudflare-challenge" }
    }
    if (await hasAdblockWarning(session.tabId, frameId)) {
      await focusTab(session.tabId)
      return { ok: false, error: "adblock-blocked" }
    }

    const timeoutMs = Math.max(
      5_000,
      Math.min(capture.timeoutMs ?? CAPTURE_PLAYLIST_TIMEOUT_MS, 60_000)
    )
    const deadline = Date.now() + timeoutMs
    // eslint-disable-next-line functional/no-let
    let lastDiag: unknown
    while (Date.now() < deadline) {
      const remaining = Math.max(1_000, deadline - Date.now())
      const result = await execInMainWorld<PlaylistPageResult>(
        session.tabId,
        capturePlaylistInPage,
        [timeoutMs],
        frameId,
        Math.min(5_000, remaining)
      )
      if (result?.playlist) {
        keepAlive = true
        return { ok: true, playlist: result.playlist }
      }
      if (result?.error) {
        return {
          ok: false,
          error: result.error,
          diag: JSON.stringify(result.diag ?? { body: result.body ?? "" })
        }
      }
      if (result?.diag) lastDiag = result.diag
      await delay(CAPTURE_POLL_INTERVAL_MS)
    }
    return {
      ok: false,
      error: "playlist-capture-timeout",
      diag: JSON.stringify(lastDiag ?? {})
    }
  } catch (error) {
    return { ok: false, error: String(error) }
  } finally {
    await session.release(
      false,
      keepAlive ? { keepOpenMs: CAPTURE_SESSION_GRACE_MS } : undefined
    )
  }
}

async function closeCaptureSession(
  origin: string
): Promise<PlayerCaptureResult> {
  const session = originTabs.get(origin)
  if (!session) return { ok: true }
  originTabs.delete(origin)
  if (session.idleTimer) clearTimeout(session.idleTimer)
  cancelAnchorClose(session.tabId)
  await untrackAnchorTab(session.tabId)
  await removeCaptureBlockRules(session.tabId).catch(() => undefined)
  try {
    await chrome.tabs.remove(session.tabId)
  } catch {
    // Already closed.
  }
  return { ok: true }
}

async function captureSegKeysInTab(
  playerUrl: string,
  origin: string,
  capture: PlayerCaptureRequest
): Promise<PlayerCaptureResult> {
  let session: OriginTabHandle
  try {
    session = await acquireOriginTab(origin, playerUrl, {
      blockCaptureResources: true,
      reuseExisting: true
    })
  } catch (error) {
    return {
      ok: false,
      error: "capture-session-expired",
      diag: String(error)
    }
  }
  try {
    const ready = await session.ready.catch(() => false)
    if (!ready) return { ok: false, error: "anchor-tab-load-failed" }
    const frameId = await resolveSessionFrame(session, playerUrl, 2_000)
    if (frameId === undefined) {
      return { ok: false, error: "player-frame-unavailable" }
    }
    const segKeys = capture.segKeys ?? []
    if (!segKeys.length) return { ok: true, segKeys: [] }
    const timeoutMs = Math.max(
      5_000,
      Math.min(capture.timeoutMs ?? 20_000, 60_000)
    )
    const result = await execInMainWorld<PlayerCaptureResult>(
      session.tabId,
      fetchSegKeysInPage,
      [{ expectedKw: capture.expectedKw, segKeys }],
      frameId,
      timeoutMs
    )
    if (!result) return { ok: false, error: "seg-keys-exec-failed" }
    return result
  } catch (error) {
    return { ok: false, error: String(error) }
  } finally {
    await session.release(false)
  }
}

/**
 * Run a live player-session capture inside the embedded player
 * iframe: `playlist` waits for the rendered player's `_avsKw` and
 * playlist URL, fetches the raw playlist in-frame and keeps the
 * frame alive briefly; `segKeys` reuses that same frame to fetch
 * every seg-key with proofs computed from the live session.
 */
export async function capturePlayerInTab(
  req: RequestOption,
  capture: PlayerCaptureRequest
): Promise<PlayerCaptureResult> {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.scripting?.executeScript !== "function"
  ) {
    return { ok: false, error: "main-world-unavailable" }
  }
  // eslint-disable-next-line n/no-unsupported-features/node-builtins
  let origin: string
  try {
    origin = new URL(req.url).origin
  } catch {
    return { ok: false, error: "invalid-player-url" }
  }
  return enqueueCapture(origin, async (): Promise<PlayerCaptureResult> => {
    try {
      if (capture.action === "close") return await closeCaptureSession(origin)
      if (capture.action === "segKeys")
        return await captureSegKeysInTab(req.url, origin, capture)
      return await capturePlaylistInTab(req.url, origin, capture)
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })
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
  req: RequestOption,
  frameId?: number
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
  return execInMainWorld<RequestResponse>(tabId, fetchInPage, [spec], frameId)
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
  const work = runRequestInTabInner(req, fallbackFetch)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Tab request timed out after ${TAB_REQUEST_TIMEOUT_MS}ms: ${req.url}`
        )
      )
    }, TAB_REQUEST_TIMEOUT_MS)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function runRequestInTabInner(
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
    // Await the embed promise itself: a frameId read at acquire
    // time is taken before embedding finishes and would still be
    // undefined here, silently running the fetch in the host page
    // (which has no player globals to harvest).
    let frameId = session.frameId
    if (session.frameReady)
      frameId = await session.frameReady.catch(() => undefined)

    if (!(await waitForChallengeCleared(session.tabId, frameId))) {
      keepFocused = true
      await focusTab(session.tabId)
      throw cloudflareChallengeError(req.url)
    }

    // The provider player page overlays an anti-adblock warning and
    // never initializes its pv/token globals when an adblocker
    // blocks its ad script. Surface that directly instead of
    // letting the fetch fail downstream as a bare 403.
    if (await hasAdblockWarning(session.tabId, frameId)) {
      keepFocused = true
      await focusTab(session.tabId)
      throw adblockBlockedError(
        req.url,
        `ERR_ADBLOCK_BLOCKED: ${origin} shows an adblock warning in the player tab; whitelist ${origin} in the adblocker and retry: ${req.url}`
      )
    }

    let viaTab = await executeRequestInTab(session.tabId, req, frameId).catch(
      () => undefined
    )
    if (!viaTab) {
      // The tab may have landed on a browser error page (transient
      // origin 5xx): reload it once and retry before falling back
      // to the plain background fetch. For an iframe-embedded
      // player the reload must go back to the host anchor page and
      // re-embed the player; navigating the tab itself to a
      // /player/* URL is rejected by the provider (frame-only
      // playback) and would destroy the harvested context.
      // eslint-disable-next-line n/no-unsupported-features/node-builtins
      const isPlayerRequest = new URL(req.url).pathname.startsWith("/player/")
      const hasEmbeddedPlayer = Boolean(session.frameId ?? session.frameReady)
      const retryAsIframe = hasEmbeddedPlayer || isPlayerRequest
      const playerUrlToEmbed = isPlayerRequest ? req.url : session.url
      const retryUrl = retryAsIframe ? "https://example.com/" : tabUrl
      await chrome.tabs
        .update(session.tabId, { url: retryUrl })
        .catch(() => undefined)
      await waitForTabComplete(session.tabId).catch(() => false)
      if (retryAsIframe) {
        const embedded = await embedPlayerFrame(
          session.tabId,
          playerUrlToEmbed
        ).catch(() => ({ loaded: false }) as EmbedResult)
        frameId = embedded.loaded ? embedded.frameId : undefined
        session.frameId = frameId
        session.frameReady = Promise.resolve(frameId)
      }
      viaTab = await executeRequestInTab(session.tabId, req, frameId).catch(
        () => undefined
      )
    }
    const res = viaTab ?? (await fallbackFetch())

    const classification = classifyResponse({
      status: res.status,
      headers: res.headers,
      bodyText: typeof res.data === "string" ? res.data : undefined
    })
    if (classification !== "ok") {
      keepFocused = true
      await focusTab(session.tabId)
      if (await hasAdblockWarning(session.tabId, frameId)) {
        throw adblockBlockedError(
          req.url,
          `ERR_ADBLOCK_BLOCKED: ${origin} shows an adblock warning in the player tab; whitelist ${origin} in the adblocker and retry: ${req.url}`
        )
      }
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
