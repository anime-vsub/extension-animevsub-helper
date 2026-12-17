/* eslint-disable no-undef */
/* eslint-disable functional/no-let, functional/no-loop-statements */

import browser from "webextension-polyfill"

// The capture flow only needs player scripts plus the playlist and
// seg-key endpoints. Block artwork, ad/analytics requests and media
// segments so the shared browser HTTP cache does not grow on every
// capture and the embedded JWPlayer cannot download video chunks.
// Mirrors the shouldInterceptRequest filters in the Android app's
// CloudflareManager.captureSegKeysOnRenderedPage.
const CAPTURE_RULE_IDS = [991_101, 991_102, 991_103, 991_104, 991_105]

const AD_DOMAINS = [
  "googlesyndication.com",
  "googleadservices.com",
  "doubleclick.net",
  "google-analytics.com",
  "googletagmanager.com",
  "cloudflareinsights.com"
]

const MEDIA_SEGMENT_PATTERNS = [/\/hls\//, /\.ts(?:\?|#|$)/i]

function isAdHost(host: string): boolean {
  const lower = host.toLowerCase()
  return AD_DOMAINS.some(
    (domain) => lower === domain || lower.endsWith(`.${domain}`)
  )
}

function isBlockedAssetHost(host: string): boolean {
  return host.endsWith("googleusercontent.com")
}

function isMediaSegmentUrl(url: string): boolean {
  return MEDIA_SEGMENT_PATTERNS.some((pattern) => pattern.test(url))
}

function parseHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ""
  }
}

function shouldBlockWebRequest(url: string, type: string): boolean {
  const host = parseHost(url)
  if (isAdHost(host)) return true
  if (isBlockedAssetHost(host)) return true
  if (type === "image") return true
  if (type === "media" || type === "ping" || type === "websocket") return true
  if ((type === "xmlhttprequest" || type === "other") && isMediaSegmentUrl(url))
    return true
  return false
}

const activeTabs = new Set<number>()
const webRequestListeners = new Map<number, (details: any) => any>()
let syncQueue: Promise<unknown> = Promise.resolve()

function resourceTypes(): chrome.declarativeNetRequest.ResourceType[] {
  const types = chrome.declarativeNetRequest?.ResourceType
  if (!types) return []
  return [
    types.IMAGE,
    types.MEDIA,
    types.XMLHTTPREQUEST,
    types.SCRIPT,
    types.OTHER,
    types.PING,
    types.WEBSOCKET
  ]
}

function buildRules(tabIds: number[]): chrome.declarativeNetRequest.Rule[] {
  const types = resourceTypes()
  if (!types.length) return []
  const block = { type: chrome.declarativeNetRequest.RuleActionType.BLOCK }
  const [IMAGE, MEDIA, XHR, SCRIPT, OTHER, PING, WEBSOCKET] = types
  return [
    {
      id: CAPTURE_RULE_IDS[0],
      priority: 3,
      action: block,
      condition: {
        regexFilter: "/hls/",
        resourceTypes: [MEDIA, XHR, OTHER],
        tabIds
      }
    },
    {
      id: CAPTURE_RULE_IDS[1],
      priority: 3,
      action: block,
      condition: {
        regexFilter: "\\.ts(\\?|#|$)",
        resourceTypes: [MEDIA, XHR, OTHER],
        tabIds
      }
    },
    {
      id: CAPTURE_RULE_IDS[2],
      priority: 3,
      action: block,
      condition: {
        resourceTypes: [IMAGE, MEDIA, PING, WEBSOCKET],
        tabIds
      }
    },
    {
      id: CAPTURE_RULE_IDS[3],
      priority: 3,
      action: block,
      condition: {
        requestDomains: ["googleusercontent.com"],
        resourceTypes: [IMAGE, MEDIA, XHR, SCRIPT, OTHER],
        tabIds
      }
    },
    {
      id: CAPTURE_RULE_IDS[4],
      priority: 3,
      action: block,
      condition: {
        requestDomains: AD_DOMAINS,
        resourceTypes: types,
        tabIds
      }
    }
  ]
}

function syncSessionRules(): Promise<unknown> {
  const run = async () => {
    const dnr = chrome.declarativeNetRequest
    if (typeof dnr?.updateSessionRules !== "function") return
    const tabIds = [...activeTabs]
    await dnr.updateSessionRules({
      removeRuleIds: CAPTURE_RULE_IDS,
      addRules: tabIds.length ? buildRules(tabIds) : []
    })
  }
  const next = syncQueue.then(run, run)
  syncQueue = next.catch(() => undefined)
  return next
}

function installWebRequestBlocker(tabId: number): boolean {
  if (webRequestListeners.has(tabId)) return true
  const webRequest = (
    browser as unknown as {
      webRequest?: {
        onBeforeRequest?: {
          addListener: (
            callback: (details: any) => any,
            filter: any,
            extraInfoSpec: string[]
          ) => void
          removeListener: (callback: (details: any) => any) => void
        }
      }
    }
  ).webRequest
  if (!webRequest?.onBeforeRequest) return false
  const listener = (details: any) => {
    if (details.tabId !== tabId) return undefined
    if (shouldBlockWebRequest(details.url, details.type))
      return { cancel: true }
    return undefined
  }
  try {
    webRequest.onBeforeRequest.addListener(
      listener,
      {
        urls: ["<all_urls>"],
        tabId,
        types: [
          "image",
          "media",
          "xmlhttprequest",
          "script",
          "other",
          "ping",
          "websocket"
        ]
      },
      ["blocking"]
    )
    webRequestListeners.set(tabId, listener)
    return true
  } catch {
    return false
  }
}

function removeWebRequestBlocker(tabId: number): void {
  const listener = webRequestListeners.get(tabId)
  if (!listener) return
  webRequestListeners.delete(tabId)
  try {
    ;(
      browser as unknown as {
        webRequest?: {
          onBeforeRequest?: { removeListener: (callback: any) => void }
        }
      }
    ).webRequest?.onBeforeRequest?.removeListener(listener)
  } catch {
    // Listener already removed or API unavailable.
  }
}

export async function installCaptureBlockRules(tabId: number): Promise<void> {
  activeTabs.add(tabId)
  installWebRequestBlocker(tabId)
  try {
    await syncSessionRules()
  } catch {
    // Session rules unavailable: the MV2 webRequest blocker and the
    // in-page pause/hooks remain as defense in depth.
  }
}

export async function removeCaptureBlockRules(tabId: number): Promise<void> {
  activeTabs.delete(tabId)
  removeWebRequestBlocker(tabId)
  try {
    await syncSessionRules()
  } catch {
    // Ignore rule cleanup failures.
  }
}
