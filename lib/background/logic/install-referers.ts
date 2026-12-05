/* eslint-disable no-undef */
import { createRule } from "./create-rule"
import { installRules } from "./install-rules"

const referrersInstalled = new Set<string>()
// eslint-disable-next-line @typescript-eslint/no-empty-function
const NOOP = () => {}

export function installReferrer(name: string, value: string) {
  if (referrersInstalled.has(name)) return NOOP
  referrersInstalled.add(name)

  return installRules(createRule(name, value))
}
// The player/playlist routes on googleapiscdn sit behind a Cloudflare
// gate that only lets iframe-style navigations through (the same
// Sec-Fetch-* set the Android app sends). A background fetch cannot
// set those forbidden headers itself, so rewrite them at the network
// layer for exactly those routes.
const PLAYER_FETCH_RULE: chrome.declarativeNetRequest.Rule = {
  id: 990_001,
  priority: 1,
  action: {
    type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
    requestHeaders: [
      {
        header: "Sec-Fetch-Dest",
        operation: chrome.declarativeNetRequest.HeaderOperation.SET,
        value: "iframe"
      },
      {
        header: "Sec-Fetch-Mode",
        operation: chrome.declarativeNetRequest.HeaderOperation.SET,
        value: "navigate"
      },
      {
        header: "Sec-Fetch-Site",
        operation: chrome.declarativeNetRequest.HeaderOperation.SET,
        value: "cross-site"
      }
    ]
  },
  condition: {
    regexFilter:
      "^https://storage\\.googleapiscdn\\.com/(player|playlist)/",
    resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST]
  }
}

export function installReferrers(referers: Record<string, string>) {
  const rules = Object.entries(referers).reduce((rules, [name, value]) => {
    rules.push(...createRule(name, value))
    return rules
  }, [] as chrome.declarativeNetRequest.Rule[])
  rules.push(PLAYER_FETCH_RULE)
  if (__DEV__) console.log(rules)
  return installRules(rules)
}
