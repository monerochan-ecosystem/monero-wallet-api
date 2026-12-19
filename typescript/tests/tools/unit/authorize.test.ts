import { expect, test } from "bun:test";
import { ActionLogOpened } from "../../../wallet-api/actionlog/actionLogOpened";
import { deliverToolUrl } from "../../../dist/tools/content";
import { TOOL_IDS_WITHOUT_DIRECT_OPEN, authorizeWallets, checkToolInvocationValidity, parseToolInvocation, parseToolLink, tools } from "../../../dist/tools/monero-tools";

const page = new URL("https://shop.example.com/login");
const challenge = "340282366920938463463374607431768211455";
const href = page.origin + "/monerochan003_authorize_" + challenge;
const wallet = (domain: string, slot: number, name: string) => ({
  primary_address: name, wallet_route: `main/${domain}/single/${slot}`,
});
const ui = { url: "chrome-extension://wallet/sidebar.html" };
// a background action log on a fake chrome runtime. each wallet records what it signs.
async function background(wallets: ReturnType<typeof wallet>[]) {
  let message!: Function, connect!: Function;
  (globalThis as any).chrome = { runtime: {
    getURL: (p: string) => "chrome-extension://wallet/" + p, sendMessage: async () => { },
    onMessage: { addListener: (fn: Function) => { message = fn; } },
    onConnect: { addListener: (fn: Function) => { connect = fn; } },
  } };
  const signed: string[] = [];
  const log = await ActionLogOpened.create({ backend: "sqlite", path: ":memory:", extensionMessageBus: "background" });
  await log.bindMco({ wallets: wallets.map(w => ({ ...w, signMessage: async (m: string) => { signed.push(m); return "test-proof"; } })) } as any);
  const call = (kind: string, payload: unknown, sender: unknown) =>
    new Promise<any>(resolve => message({ kind, payload }, sender, resolve));
  return { log, signed, call, connect: (port: object) => connect(port) };
}

test("authorize parses only decimal challenge strings and requires the exact page origin", async () => {
  const link = tools["003"].counterparty.make({ challenge });
  expect(parseToolLink(link)).toEqual({ tool_id: "003", payload: { challenge } });
  for (const invalid of ["01", "-1", "1e8", "2.1", "3_bad", "4%0a", "12\n", "12\r", "9".repeat(40), ""]) {
    expect(parseToolLink("monerochan003_authorize_" + invalid)).toBeNull();
    expect(() => tools["003"].counterparty.make({ challenge: invalid })).toThrow();
  }
  for (const origin of [page.origin, "https://pay.example.com", page.origin + ":444", "http://shop.example.com"]) {
    const inv = parseToolInvocation(href.replace(page.origin, origin), "", page as unknown as Location)!;
    expect(await checkToolInvocationValidity(inv)).toBe(origin === page.origin ? "valid" : "invalid");
  }
});

test("authorize permits HTTPS and local HTTP in href and link text", async () => {
  for (const [origin, valid] of [["https://shop.example", true], ["http://shop.example", false],
  ["http://localhost:3000", true], ["http://127.0.0.1:3000", true], ["http://[::1]:3000", true]] as const) {
    const page = new URL(origin + "/login");
    const inv = parseToolInvocation(origin + "/monerochan003_authorize_1", "", page as unknown as Location)!;
    expect(await checkToolInvocationValidity(inv)).toBe(valid ? "valid" : "invalid");
  }
  const inText = parseToolInvocation("https://wrapper.example/go", href, page as unknown as Location)!;
  expect(inText.found_in).toBe("linkText");
  expect(await checkToolInvocationValidity(inText)).toBe("valid");
  expect(await checkToolInvocationValidity(
    parseToolInvocation("https://wrapper.example/go", "https://other.example.com/monerochan003_authorize_1", page as unknown as Location)!,
  )).toBe("invalid");
  const shareInText = parseToolInvocation(
    "https://wrapper.example/go",
    page.origin + "/signup#" + tools["002"].counterparty.make({ wallet_slot: 0, challenge: "1" }),
    page as unknown as Location,
  )!;
  expect(shareInText.found_in).toBe("linkText");
  expect(await checkToolInvocationValidity(shareInText)).toBe("valid");
  expect(await checkToolInvocationValidity(
    parseToolInvocation(page.href, "https://pay.example.com/signup#" + tools["002"].counterparty.make({ wallet_slot: 0, challenge: "1" }), page as unknown as Location)!,
  )).toBe("invalid");
  expect(TOOL_IDS_WITHOUT_DIRECT_OPEN).toEqual(["002", "003"]);
  expect(deliverToolUrl(href)).toBe(false);
  expect(deliverToolUrl(page.origin + "/#monerochan002_create_and_share_viewkey_slot_0")).toBe(false);
});

test("authorize proposes only this domain's single-wallet routes", () => {
  const second = wallet("example.com", 2, "two"), first = wallet("example.com", 0, "zero");
  expect(authorizeWallets([second, wallet("other.com", 0, "other"), first, wallet("no_domain", 0, "default"),
    { ...first, wallet_route: "main/example.com/pl_multi/1" }], "example.com")).toEqual([second, first]);
  expect(authorizeWallets([wallet("no_domain", 0, "default")], "no_domain")).toEqual([]);
});

test("only the wallet UI can accept and only the original document gets the chosen wallet's proof", async () => {
  const original = (globalThis as any).chrome;
  const source = { tab: { id: 3 }, frameId: 0, url: page.href, documentId: "original" };
  const deliveries: any[] = [];
  const other = wallet("other.com", 0, "other");
  const zero = wallet("example.com", 0, "zero"), two = wallet("example.com", 2, "two");
  try {
    const { log, signed, call, connect } = await background([other, zero, two]);
    const inv = parseToolInvocation(href, "Sign in", page as unknown as Location)!;
    inv.valid = await checkToolInvocationValidity(inv);
    const missingDocument = { ...inv, invocation_id: crypto.randomUUID() };
    expect(await call("toolCall", missingDocument, { ...source, documentId: undefined })).toHaveProperty("error");
    expect(await log.invocation(missingDocument.invocation_id)).toBeNull();
    expect(await call("toolCall", { ...inv, invocation_id: crypto.randomUUID() }, { ...source, url: "https://other.com/login" })).toHaveProperty("error");
    await call("toolCall", inv, source);
    const { invocation_id: invocationId } = inv;
    expect(log.getActiveByPermissions(["authorize"])[0]?.challenge).toBe(challenge);
    const subframe = { ...inv, invocation_id: crypto.randomUUID() };
    expect(await call("toolCall", subframe, { ...source, frameId: 1 })).toHaveProperty("error");
    expect(await log.invocation(subframe.invocation_id)).toBeNull();
    expect(log.getActiveByPermissions(["authorize"])[0]?.invocationId).toBe(invocationId);
    expect(await call("toolCall", { ...inv, valid: "invalid" }, { ...source, documentId: "other" })).toHaveProperty("error");
    expect((await log.invocation(invocationId))?.valid).toBe("valid");
    const port = (sender: typeof source) => {
      let reply: Function;
      connect({
        name: invocationId, sender, disconnect() { }, onDisconnect: { addListener() { } },
        onMessage: { addListener(fn: Function) { reply = fn; }, removeListener() { } },
        postMessage(payload: any) { deliveries.push(payload); reply({ ok: true }); },
      });
    };
    const accept = (address: string, sender: unknown = ui) => call("execute", { invocationId, args: { primary_address: address } }, sender);
    port(source);
    await accept(two.primary_address, source);
    await accept(other.primary_address);
    expect(signed).toEqual([]);
    for (const sender of [{ ...source, tab: { id: 4 } }, { ...source, url: "https://other.com/login" }, { ...source, documentId: "other" }]) {
      port(sender);
      await accept(two.primary_address);
      expect(deliveries).toEqual([]);
    }
    port(source);
    await Promise.all([accept(two.primary_address), accept(two.primary_address)]);
    expect(signed).toEqual([`monerochan003\n${page.origin}\ntwo\n${challenge}`]);
    expect(deliveries).toEqual([{ kind: "authorize", payload: { primary_address: "two", signature: "test-proof", challenge } }]);
    await call("dismiss", { invocationId }, ui);
    await call("toolCall", inv, source);
    const state = await log.invocation(invocationId);
    expect(state?.toolId).toBe("003");
    expect(state?.status).toBe("done");
    expect(state?.linkText).toBe("Sign in");
    expect(JSON.stringify(state)).not.toContain("test-proof");
  } finally { (globalThis as any).chrome = original; }
});

test("the original page posts the proof with its cookie and follows only a same-origin success URL", async () => {
  const globals = globalThis as any;
  const old = { chrome: globals.chrome, window: globals.window, location: globals.location, fetch: globals.fetch };
  const navigations: string[] = [], replies: any[] = [], requests: { url: string; options: RequestInit }[] = [];
  const payload = { challenge, primary_address: "chosen address", signature: "proof" };
  let receive: Function, successUrl = "/admin";
  globals.window = {}; globals.window.top = globals.window;
  globals.location = { href: page.href, origin: page.origin, assign: (url: string) => navigations.push(url) };
  globals.chrome = { runtime: { connect: () => ({ onMessage: { addListener(fn: Function) { receive = fn; } }, postMessage: (msg: unknown) => replies.push(msg) }) } };
  globals.fetch = (url: RequestInfo, options: RequestInit) => {
    requests.push({ url: String(url), options });
    return Response.json({ ok: true, successUrl });
  };
  try {
    const inv = parseToolInvocation(href, "", page as unknown as Location)!;
    inv.valid = await checkToolInvocationValidity(inv);
    tools["003"].content.execute_deliver!(inv);
    await receive!({ kind: "authorize", payload });
    expect(requests[0]?.url).toBe(page.origin + "/monerochan003/");
    expect(requests[0]?.options).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
    expect(JSON.parse(String(requests[0]?.options.body))).toEqual(payload);
    expect(replies).toEqual([{ ok: true }]);
    expect(navigations).toEqual([page.origin + "/admin"]);
    successUrl = "https://other.example.com/admin";
    await receive!({ kind: "authorize", payload });
    expect(replies.at(-1)?.ok).toBe(false);
    expect(navigations).toHaveLength(1);
  } finally { Object.assign(globals, old); }
});

test("Firefox MV2 posts signup and login with the page's fetch; signup refreshes only for a same-document return", async () => {
  const g = globalThis as any;
  const saved = { chrome: g.chrome, window: g.window, location: g.location, fetch: g.fetch, content: g.content };
  const pagePosts: string[] = [], backgroundPosts: string[] = [], navigation: string[] = [];
  let receive: Function;
  let completed = Promise.withResolvers<void>();
  let successUrl = "/dashboard";
  const result = () => Response.json({ ok: true, successUrl });
  const loc = { href: page.href, origin: page.origin, assign(url:string) {navigation.push(url);}, reload() {navigation.push("reload");} };
  g.location = loc;
  g.window = {location:loc, history: {replaceState(_state:unknown, _name:string, url:string) {navigation.push("replace " + url);}}};
  g.window.top = g.window;
  g.chrome = {runtime: {
    getURL: () => "moz-extension://wallet/",
    connect: () => ({ onMessage:{addListener(fn:Function){receive=fn;}},postMessage(){completed.resolve();} }),
    sendMessage: async () => {completed.resolve();},
  }};
  g.content = {fetch: (url: URL|string) => {pagePosts.push(String(url)); return result();}};
  g.fetch = (url: URL|string) => {backgroundPosts.push(String(url)); return result();};
  try {
    const inv = parseToolInvocation(page.origin + "/#monerochan002_create_and_share_viewkey_slot_0_challenge_123", "", page as unknown as Location)!;
    inv.valid = "valid";
    const share = async () => {
      completed = Promise.withResolvers<void>();
      tools["002"].content.execute_deliver!(inv);
      receive!({kind:"shareViewkey",payload:{tool_invo:inv,primary_address:"test",viewkey:"test view key",challenge:"123",signature:"proof"}});
      await completed.promise;
      await Bun.sleep(0);
    };
    await share();
    expect(navigation).toEqual([page.origin + "/dashboard"]);
    loc.href = page.origin + "/dashboard#/add";
    successUrl = "/dashboard#/wallets";
    await share();
    expect(navigation.slice(1)).toEqual(["replace " + page.origin + "/dashboard#/wallets", "reload"]);
    const login = parseToolInvocation(href,"",page as unknown as Location)!;
    login.valid = "valid";
    tools["003"].content.execute_deliver!(login);
    await receive!({kind:"authorize",payload:{challenge,primary_address:"test",signature:"proof"}});
    expect(pagePosts).toEqual(["/monerochan002/", "/monerochan002/", "/monerochan003/"].map(path => page.origin + path));
    expect(backgroundPosts).toEqual([]);
  } finally { Object.assign(g,saved); }
});

test("view-key share challenges are optional and decimal", () => {
  const link = tools["002"].counterparty.make({ wallet_slot: 2, challenge });
  expect(link).toBe(`monerochan002_create_and_share_viewkey_slot_2_challenge_${challenge}`);
  expect(parseToolLink(link)).toEqual({ tool_id: "002", payload: { wallet_slot: 2, challenge } });
  expect(tools["002"].counterparty.make({ wallet_slot: 2 })).toBe("monerochan002_create_and_share_viewkey_slot_2");
  expect(parseToolLink("monerochan002_create_and_share_viewkey_slot_0")).toEqual({ tool_id: "002", payload: { wallet_slot: 0 } });
  for (const bad of ["slot_-1", "slot_01", "slot_1abc", "slot_1_extra", "slot_1_challenge_1_extra"]) {
    expect(parseToolLink(`monerochan002_create_and_share_viewkey_${bad}`)).toBeNull();
  }
  for (const invalid of ["", "01", "-1", "2_bad"]) {
    expect(() => tools["002"].counterparty.make({ wallet_slot: 2, challenge: invalid })).toThrow();
    expect(parseToolLink(`monerochan002_create_and_share_viewkey_slot_2_challenge_${invalid}`)).toBeNull();
  }
});

test("a view-key share signs the tool 003 message only when the link has a challenge", async () => {
  const original = (globalThis as any).chrome;
  try {
    const { signed, call, connect } = await background([wallet("example.com", 2, "two")]);
    // chrome keeps the sender url of the page load, also after an in-page navigation.
    const share = async (href: string, link: string, loadedAt = href) => {
      const location = new URL(href);
      const source = { tab: { id: 3 }, frameId: 0, url: loadedAt, documentId: "original" };
      const inv = parseToolInvocation(link, "", location as unknown as Location)!;
      inv.valid = await checkToolInvocationValidity(inv);
      await call("toolCall", inv, source);
      const deliveries: any[] = [];
      connect({
        name: inv.invocation_id, sender: source, disconnect() { }, onDisconnect: { addListener() { } },
        onMessage: { addListener() { }, removeListener() { } }, postMessage(payload: any) { deliveries.push(payload); },
      });
      await call("execute", { invocationId: inv.invocation_id, args: { viewkey: "view", primary_address: "two" } }, ui);
      return deliveries.map(({ kind, payload: { tool_invo, ...share } }) => ({ kind, ...share }));
    };
    expect(await share(page.href, page.origin + "/signup#" + tools["002"].counterparty.make({ wallet_slot: 2, challenge })))
      .toEqual([{ kind: "shareViewkey", viewkey: "view", primary_address: "two", challenge, signature: "test-proof" }]);
    expect(signed).toEqual([`monerochan003\n${page.origin}\ntwo\n${challenge}`]);
    // a dashboard on a lan address without a challenge shares as before: no https and no signature.
    const lan = "http://192.168.1.5:3003/dashboard";
    expect(await share(lan, lan + "#/wallets/new/" + tools["002"].counterparty.make({ wallet_slot: 0 })))
      .toEqual([{ kind: "shareViewkey", viewkey: "view", primary_address: "two" }]);
    // the dashboard loaded at /dashboard, then a tab click moved it to #/wallets.
    expect(await share(lan + "#/wallets", lan + "#/wallets/new/" + tools["002"].counterparty.make({ wallet_slot: 0 }), lan))
      .toEqual([{ kind: "shareViewkey", viewkey: "view", primary_address: "two" }]);
    expect(signed).toHaveLength(1);
  } finally { (globalThis as any).chrome = original; }
});

test("a view-key share that the wallet cannot sign logs execute_error, so the user can dismiss it", async () => {
  const original = (globalThis as any).chrome;
  const source = { tab: { id: 3 }, frameId: 0, url: page.href, documentId: "original" };
  try {
    const { log, call, connect } = await background([]);
    // a view-only wallet has no private spend key.
    await log.bindMco({ wallets: [{ ...wallet("example.com", 2, "two"), signMessage: async () => { throw new Error("wallet has no private spend key"); } }] } as any);
    const inv = parseToolInvocation(page.origin + "/signup#" + tools["002"].counterparty.make({ wallet_slot: 2, challenge }), "", page as unknown as Location)!;
    inv.valid = await checkToolInvocationValidity(inv);
    await call("toolCall", inv, source);
    connect({ name: inv.invocation_id, sender: source, disconnect() { }, onDisconnect: { addListener() { } },
      onMessage: { addListener() { }, removeListener() { } }, postMessage() { } });
    await call("execute", { invocationId: inv.invocation_id, args: { viewkey: "view", primary_address: "two" } }, ui);
    expect((await log.invocation(inv.invocation_id))?.lastType).toBe("execute_error");
    await call("dismiss", { invocationId: inv.invocation_id }, ui);
    expect((await log.invocation(inv.invocation_id))?.status).toBe("dismissed");
  } finally { (globalThis as any).chrome = original; }
});

test("the SDK share route still takes an unsigned view-key share", async () => {
  const { tools: serverTools } = await import("../../../dist/xmr3");
  const added: unknown[] = [];
  const route = serverTools["002"].counterparty.execute_route({
    wallets: [], addViewWallet: async (...args: unknown[]) => { added.push(args); },
    setWalletName: async () => { }, setWalletSlot: async () => { },
  }, { successUrl: "/dashboard#/wallets" });
  const response = await route(new Request("http://192.168.1.5:3003/monerochan002/", {
    method: "POST", body: JSON.stringify({ viewkey: "view", primary_address: "two", wallet_slot: 0 }),
  }));
  expect(await response.json()).toEqual({ ok: true, successUrl: "/dashboard#/wallets" });
  expect(added).toEqual([["two", "view", { wallet_name: "unnamed wallet 0", wallet_slot: 0 }]]);
});

test("view-key share requires a valid call, rejects cross-origin redirects, and reports before navigating", async () => {
  const globals = globalThis as any;
  const old = { chrome: globals.chrome, window: globals.window, location: globals.location, fetch: globals.fetch };
  const order: string[] = [];
  let connectCount = 0;
  let receive!: Function;
  const inv = parseToolInvocation(page.origin + "/#monerochan002_create_and_share_viewkey_slot_0", "", page as unknown as Location)!;
  globals.location = { href: page.href, origin: page.origin, assign: (url: string) => order.push("assign:" + url), reload: () => order.push("reload") };
  globals.window = { location: globals.location, history: { replaceState: () => {} } };
  globals.chrome = { runtime: {
    getURL: (p: string) => "chrome-extension://wallet/" + p,
    connect: () => { connectCount++; return { onMessage: { addListener: (fn: Function) => { receive = fn; } } }; },
    sendMessage: async (msg: { kind: string }) => { order.push("send:" + msg.kind); },
  } };
  try {
    tools["002"].content.execute_deliver!(inv);
    expect(connectCount).toBe(0);
    inv.valid = await checkToolInvocationValidity(inv);
    tools["002"].content.execute_deliver!(inv);
    expect(connectCount).toBe(1);
    globals.fetch = async () => Response.json({ ok: true, successUrl: "https://other.example.com/phish" });
    receive({ kind: "shareViewkey", payload: { viewkey: "vk", primary_address: "two", tool_invo: inv } });
    await Bun.sleep(20);
    expect(order).toEqual(["send:shareViewkeyFAILED"]);
    order.length = 0;
    globals.fetch = async () => Response.json({ ok: true, successUrl: "/dashboard" });
    receive({ kind: "shareViewkey", payload: { viewkey: "vk", primary_address: "two", tool_invo: inv } });
    await Bun.sleep(20);
    expect(order).toEqual(["send:shareViewkeyOK", "assign:" + page.origin + "/dashboard"]);

    const log = await ActionLogOpened.create({ backend: "sqlite", path: ":memory:" });
    const sender = { frameId: 0, url: page.href, tab: { id: 1 }, documentId: "doc1" };
    let posted = 0;
    const ctx = {
      log,
      getWallets: () => ({ wallets: [wallet("example.com", 0, "two")] }) as any,
      getPort: () => ({ sender, postMessage: () => { posted++; }, onMessage: { addListener() {}, removeListener() {} }, onDisconnect: { addListener() {}, removeListener() {} } }),
    };
    await expect(log.toolCall({ ...inv, invocation_id: "naked-002", valid: "valid" })).rejects.toThrow("tool call requires the page that made the request");
    expect(await log.invocation("naked-002")).toBeNull();
    await log.toolCall({ ...inv, invocation_id: "bad-002", valid: "invalid" }, sender);
    await log.execute("bad-002", { viewkey: "vk", primary_address: "two" });
    expect((await log.invocation("bad-002"))?.lastType).toBe("validate_result");
    await tools["002"].worker.execute_run!(ctx, "bad-002", { viewkey: "vk", primary_address: "two" });
    expect(posted).toBe(0);
  } finally { Object.assign(globals, old); }
});
