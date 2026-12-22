import type { ActionLogEvent, InvocationState, ToolWorkerContext } from "../../actionlog/actionLogTypes";
import type { ScanCacheOpened } from "../../scanning-syncing/scanresult/scanCacheOpened";
import { getDomainWithTLD } from "../monero-tools";
import {
  getExtensionRuntime, postPageJson, requestOnPort, TOOL_MAGIC_STRING,
  type ExtensionPort, type PortMessageByKind, type ToolArm, type ToolInvocationForValidate,
} from "../globals";

type Payload = { challenge: string };

export function isChallenge(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9][0-9]{0,38})$/.test(value);
}

function make({ challenge }: Payload) {
  if (!isChallenge(challenge)) throw new Error("invalid authorize challenge");
  return `${TOOL_MAGIC_STRING}003_authorize_${challenge}`;
}

/** the signed text. only https, or http on a loopback host, can sign in. */
export function authorizeMessage({ origin, challenge, primary_address }: Payload & { origin: string; primary_address: string }) {
  const site = new URL(origin);
  const secure = site.protocol === "https:" || site.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(site.hostname);
  if (!secure || site.origin !== origin || !isChallenge(challenge)) throw new Error("invalid authorize challenge");
  return `monerochan003\n${origin}\n${primary_address}\n${challenge}`;
}

export function authorizeWallets<T extends { wallet_route?: string }>(wallets: readonly T[], domain: string): T[] {
  if (!domain || domain === "no_domain") return [];
  return wallets.filter(wallet => {
    const parts = wallet.wallet_route?.split("/");
    return parts?.length === 4 && parts[1] === domain && parts[2] === "single" && /^\d+$/.test(parts[3]!);
  });
}

/** a challenge must point to the page origin, and that origin must be able to sign in. */
export function validChallenge(invo: ToolInvocationForValidate, challenge: string): boolean {
  try {
    const origin = new URL(invo.context_href).origin;
    authorizeMessage({ origin, challenge, primary_address: "" });
    return new URL(invo[invo.found_in]).origin === origin;
  } catch { return false; }
}

/** chrome keeps the sender url of the page load, so compare the domain, not the url. */
export function isSourcePage(
  sender: ExtensionPort["sender"],
  contextDomain?: string,
  source?: ActionLogEvent,
): boolean {
  if (sender?.frameId !== 0 || sender.tab?.id == null || !sender.documentId || !sender.url) return false;
  try {
    if (getDomainWithTLD(new URL(sender.url).hostname) !== contextDomain) return false;
  } catch { return false; }
  return !source || (sender.tab.id === source.sourceTabId && sender.documentId === source.sourceDocumentId);
}

export function requireSourcePage(ctx: ToolWorkerContext, invo: ToolInvocationForValidate, current: InvocationState | null) {
  if (!isSourcePage(ctx.sender, invo.context_domain, current?.events[0]))
    throw new Error("tool call requires the page that made the request");
}

function deliver(invo: ToolInvocationForValidate) {
  if (invo.valid !== "valid") return;
  const port = getExtensionRuntime()?.connect({ name: invo.invocation_id });
  port?.onMessage.addListener(async (message) => {
    const { kind, payload } = message as { kind?: string; payload?: PortMessageByKind["authorize"] };
    if (kind !== "authorize" || !payload) return;
    try {
      const response = await postPageJson(new URL("/monerochan003/", location.origin), payload);
      const body = await response.json();
      if (!response.ok || body?.ok !== true) throw new Error("sign-in rejected");
      const target = body.successUrl == null ? null : new URL(body.successUrl, location.href);
      if (target && target.origin !== location.origin) throw new Error("invalid sign-in redirect");
      port.postMessage({ ok: true });
      if (target) location.assign(target.href);
    } catch (error) {
      port.postMessage({ ok: false, error: error instanceof Error ? error.message : "sign-in failed" });
    }
  });
}

/** signs for the page that made the call. only a wallet route of that page's domain can sign. */
export async function authorizeSignature(ctx: ToolWorkerContext, href: string, challenge: string, primary_address: string) {
  const page = new URL(href);
  const wallets = (ctx.getWallets?.() as { wallets: ScanCacheOpened[] } | undefined)?.wallets ?? [];
  const wallet = authorizeWallets(wallets, getDomainWithTLD(page.hostname)).find(row => row.primary_address === primary_address);
  if (!wallet) throw new Error("choose a wallet for this domain");
  return wallet.signMessage(authorizeMessage({ origin: page.origin, challenge, primary_address }));
}

const executing = new Set<string>();
async function execute(ctx: ToolWorkerContext, invocationId: string, args: Record<string, unknown>) {
  if (executing.has(invocationId)) return;
  executing.add(invocationId);
  const event = { toolId: "003" as const, invocationId };
  try {
    const call = await ctx.log.invocation(invocationId);
    if (call?.toolId !== "003" || call.valid !== "valid" || !call.challenge || !call.context_href ||
      !["validate_result", "execute_error"].includes(call.lastType)) return;
    const port = ctx.getPort(invocationId);
    if (!port || !isSourcePage(port.sender, call.context_domain, call.events[0]))
      throw new Error("sign-in page disconnected");
    const primary_address = String(args.primary_address);
    const signature = await authorizeSignature(ctx, call.context_href, call.challenge, primary_address);
    await ctx.log.append({ ...event, type: "accept", stage: "accepted", address: primary_address });
    await ctx.log.append({ ...event, type: "execute_start", stage: "executed" });
    const result = await requestOnPort(port, "authorize", { challenge: call.challenge, primary_address, signature });
    if (!result?.ok) throw new Error(result?.error || "sign-in page disconnected");
    await ctx.log.append({ ...event, type: "execute_result", stage: "executed", ok: true });
  } catch (error) {
    await ctx.log.append({ ...event, type: "execute_error", stage: "executed", ok: false, error: error instanceof Error ? error.message : "sign-in failed" });
  } finally { executing.delete(invocationId); }
}

async function close(ctx: ToolWorkerContext, invocationId: string, type: "dismiss" | "aborted") {
  if (executing.has(invocationId)) return;
  executing.add(invocationId);
  try {
    await ctx.log.append({ type, stage: type === "dismiss" ? "accepted" : "invoked", toolId: "003", invocationId });
  } finally { executing.delete(invocationId); }
}

const tool003: ToolArm<Payload> = {
  permissions: ["authorize"],
  ui: { openTitle: "authorize wallet", acceptLabel: "AUTHORIZE", dismissLabel: "DISMISS" },
  counterparty: { make },
  content: {
    recognize_parse: ([verb, challenge, ...rest]) => verb === "authorize" && isChallenge(challenge) && !rest.length
      ? { tool_id: "003", payload: { challenge } } : null,
    validate_check: (invo) => validChallenge(invo, (invo.tool.payload as Payload).challenge) ? "valid" : "invalid",
    execute_deliver: deliver,
  },
  worker: {
    invoke_check: requireSourcePage,
    should_apply_event: (current, event) =>
      (event.type !== "validate_result" || current.lastType === "session_start") &&
      (event.type !== "dismiss" && event.type !== "aborted" || ["session_start", "validate_result", "execute_error"].includes(current.lastType)),
    invoke_write: async (ctx, invo) => {
      await ctx.log.append({
        type: "session_start", stage: "invoked", toolId: "003", invocationId: invo.invocation_id, challenge: (invo.tool.payload as Payload).challenge,
        context_domain: invo.context_domain, context_href: invo.context_href, destination_domain: invo.destination_domain,
        link: invo.link, linkText: invo.linkText, found_in: invo.found_in, sourceTabId: ctx.sender?.tab?.id, sourceDocumentId: ctx.sender?.documentId,
      });
    },
    validate_write: async (ctx, invo) => {
      await ctx.log.append({ type: "validate_result", stage: "validated", toolId: "003", invocationId: invo.invocation_id, valid: invo.valid });
    },
    accept_no: (ctx, id) => close(ctx, id, "dismiss"),
    execute_abort: (ctx, id) => close(ctx, id, "aborted"),
    execute_run: execute,
  },
};
export default tool003;
