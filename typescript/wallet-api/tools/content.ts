// do not import xmr3.ts (indexedDB top-level await). tools/monero-tools.ts has only the tools.
import {
  TOOL_IDS_WITHOUT_DIRECT_OPEN,
  checkToolInvocationValidity,
  parseToolInvocation,
  tools,
  type ToolId,
} from "./monero-tools";
import { sendToBackground } from "./globals";
import type { ExtensionBrowser, ToolContentZone } from "./globals";

declare global {
  var browser: ExtensionBrowser;
  var chrome: ExtensionBrowser;
}
if (typeof chrome !== "undefined" && typeof browser === "undefined") {
  globalThis.browser = chrome;
}

function processTargetLink(element: HTMLAnchorElement | null) {
  if (!element || element.tagName !== "A") return false;
  const href = element.href || element.getAttribute("href") || "";
  const text = element.textContent || element.innerText || "";
  //invo id created here 
  return parseToolInvocation(href, text, location);
}

function anchorFromEvent(e: Event): HTMLAnchorElement | null {
  const host = e.target instanceof Element ? e.target : null;
  const light = host?.closest("a") ?? null;
  if (light) return light;
  // open shadow root hides the inner anchor. walk the path only then.
  if (!host?.shadowRoot) return null;
  for (const node of e.composedPath()) {
    if (node instanceof HTMLAnchorElement) return node;
  }
  return null;
}

/** send toolCall and openSidebar to worker. after the check, toolCall message to worker again to persist validity status, 
 * potential second round of communication with backend. */
function deliver(monerotoolLink: NonNullable<ReturnType<typeof parseToolInvocation>>) {
  void sendToBackground("toolCall", monerotoolLink).catch(() => {});
  void sendToBackground("openSidebar", null).catch(() => {});

  checkToolInvocationValidity(monerotoolLink).then((result) => {
    monerotoolLink.valid = result;
    // save validity status, invo id still the same so event added to this same invo id
    void sendToBackground("toolCall", monerotoolLink).catch(() => {});
    const id = monerotoolLink.tool.tool_id as ToolId;
    // if there is a second stage communication with the backend it happens here via the message port (same tab / circuit compartmentalization)
    tools[id]?.content.execute_deliver?.(monerotoolLink);
  });
}

export function interceptToolLinkCallback(e: Event) {
  // page script can call a.click(). the browser sets isTrusted false on such events.
  // only real user input passes here.
  if (!e.isTrusted) return;
  const link = anchorFromEvent(e);
  const monerotoolLink = processTargetLink(link);
  if (!link || !monerotoolLink) return;

  e.preventDefault();
  e.stopImmediatePropagation();
  deliver(monerotoolLink);
}

// the page url itself is the tool link. a click never happens.
export function deliverToolUrl(url: string): boolean {
  let href = url;
  let hostname = "";
  try {
    const parsed = new URL(url);
    href = parsed.href;
    hostname = parsed.hostname;
  } catch {
    return false;
  }
  const invo = parseToolInvocation(href, "", { href, hostname } as Location);
  if (!invo || TOOL_IDS_WITHOUT_DIRECT_OPEN.includes(invo.tool.tool_id)) return false;
  deliver(invo);
  return true;
}
export function installToolLinkEventInterception() {
  for (const id of Object.keys(tools) as ToolId[]) (tools[id].content as ToolContentZone).install?.();
  // click only. keyboard activation (enter) dispatches a click, a touch tap does too.
  // a keydown on a focused link is not an activation, so it must not deliver.
  document.addEventListener("click", interceptToolLinkCallback, true);
}
