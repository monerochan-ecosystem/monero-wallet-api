import { randomBytes, createHash } from "node:crypto";
import { html } from "@spirobel/mininext";
import { tools, ViewPair } from "@spirobel/monero-wallet-api";
import { createCheckoutSession, sql, updateCheckoutSessionAddress } from "../standard-checkout/db";
import { documentStyles, skeleton } from "../standard-checkout/page";

const defaultAddress = Bun.env.MONERO_PRIMARY_ADDRESS || "";
const defaultKey = Bun.env.MONERO_VIEW_KEY || "";
const defaultConfirmations = Number(Bun.env.REQUIRED_CONFIRMATIONS || 10);
if (!!defaultAddress !== !!defaultKey) throw new Error("Set both MONERO_PRIMARY_ADDRESS and MONERO_VIEW_KEY.");
if (!Number.isSafeInteger(defaultConfirmations) || defaultConfirmations < 1) throw new Error("REQUIRED_CONFIRMATIONS must be a positive integer.");
await sql`CREATE TABLE IF NOT EXISTS merchant (
  primary_address TEXT PRIMARY KEY, view_key TEXT, confirmations INTEGER)`;
await sql`CREATE TABLE IF NOT EXISTS merchant_checkout (
  checkout_id INTEGER PRIMARY KEY, primary_address TEXT NOT NULL)`;
// a row holds an open challenge or a signed-in merchant (primary_address).
await sql`CREATE TABLE IF NOT EXISTS merchant_session (
  token TEXT PRIMARY KEY, expires INTEGER NOT NULL, challenge TEXT, primary_address TEXT)`;
if (defaultAddress) {
  await ViewPair.create(defaultAddress, defaultKey);
  await sql`INSERT INTO merchant (primary_address) VALUES (${defaultAddress}) ON CONFLICT DO NOTHING`;
}

async function merchant(address: string) {
  const [row] = await sql`SELECT view_key, confirmations FROM merchant WHERE primary_address = ${address}`;
  if (!row) return;
  const view_key = row.view_key ?? (address === defaultAddress ? defaultKey : undefined);
  if (!view_key) throw new Error("Set the environment view key for this merchant.");
  return { view: await ViewPair.create(address, String(view_key)), confirmations: Number(row.confirmations ?? defaultConfirmations) };
}

// checkouts made before merchant accounts have no row. they belong to the default merchant.
export async function viewForCheckout(id: number) {
  const [row] = await sql`SELECT primary_address FROM merchant_checkout WHERE checkout_id = ${id}`;
  const account = await merchant(row?.primary_address ?? defaultAddress);
  if (!account) throw new Error("Checkout wallet not configured.");
  return account.view;
}

const redirect = (location: string) => new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
const denied = (message: string, status = 403) => Response.json({ ok: false, error: message }, { status, headers: { "Cache-Control": "no-store" } });
const originFor = (req: Request) => new URL(Bun.env.CHECKOUT_ORIGIN || req.url).origin;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const cookieName = (name: string, origin: string) => origin.startsWith("https:") ? "__Host-" + name : name;
const cookieToken = (req: Request, name: string) =>
  digest(new Bun.CookieMap(req.headers.get("Cookie") || "").get(cookieName(name, originFor(req))) || "");
const cookie = (name: string, value: string, seconds: number, origin: string) =>
  new Bun.Cookie(cookieName(name, origin), value, { httpOnly: true, secure: origin.startsWith("https:"), sameSite: "strict", path: "/", maxAge: seconds }).serialize();
const challengeTtl = 300;
const sessionTtl = 86400;

async function newSessionRoute(req: Request) {
  const address = new URL(req.url).searchParams.get("wallet") ?? defaultAddress;
  if (!address) return redirect("/signup");
  const account = await merchant(address);
  if (!account) return denied("Unknown checkout wallet.", 404);
  const id = crypto.randomUUID();
  const row = (await createCheckoutSession("0.1337", id, account.confirmations))[0];
  // link the wallet first. a crash then leaves a row with no address, which no one can pay.
  await sql`INSERT INTO merchant_checkout (checkout_id, primary_address) VALUES (${row.id}, ${address})`;
  await updateCheckoutSessionAddress(id, account.view.makeIntegratedAddress(row.id));
  return redirect("/?checkoutId=" + id);
}

function page(body: ReturnType<typeof html>, sessionCookie?: string) {
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "frame-ancestors 'none'; form-action 'self'" });
  if (sessionCookie) headers.set("Set-Cookie", sessionCookie);
  return new Response(skeleton.fill(html`<main>${documentStyles}${body}</main>`), { headers });
}

async function start(req: Request, purpose: "signup" | "login") {
  const challenge = BigInt("0x" + randomBytes(16).toString("hex")).toString();
  let slot = Number(new URL(req.url).searchParams.get("slot") ?? 0);
  if (!Number.isSafeInteger(slot) || slot < 0) slot = 0;
  const body = purpose === "signup"
    ? html`<h1>Sign up</h1><form action="/signup"><label>Wallet slot <input type="number" name="slot" min="0" value="${slot}" required></label>
        <button>Use slot</button></form><p><a href="/signup#${tools["002"].counterparty.make({ wallet_slot: slot, challenge })}">Share view key and sign up</a></p>`
    : html`<h1>Sign in</h1><a href="/login#${tools["003"].counterparty.make({ challenge })}">Sign in with your wallet</a><p><a href="/signup">Sign up</a></p>`;
  const id = crypto.randomUUID();
  const now = Date.now();
  await sql`DELETE FROM merchant_session WHERE expires <= ${now} OR token = ${cookieToken(req, "checkout_challenge")}`;
  await sql`INSERT INTO merchant_session (token, expires, challenge) VALUES (${digest(id)}, ${now + challengeTtl * 1000}, ${challenge})`;
  return page(body, cookie("checkout_challenge", id, challengeTtl, originFor(req)));
}

async function finish(req: Request, purpose: "signup" | "login") {
  const origin = originFor(req);
  if (req.headers.get("Origin") !== origin) return denied("Invalid request origin.");
  const oldToken = cookieToken(req, "checkout_challenge");
  const [stored] = await sql`SELECT challenge FROM merchant_session WHERE token = ${oldToken} AND expires > ${Date.now()}`;
  if (!stored) return denied("Start again to get a new challenge.");
  const body = await req.json().catch(() => null);
  const address = body?.primary_address;
  // sign-up and sign-in carry the same tool 003 proof. it verifies only for a primary address.
  if (!await tools["003"].counterparty.verify({ origin, challenge: stored.challenge, primary_address: address, signature: body?.signature })) {
    return denied("Invalid authorization.");
  }
  const viewKey = body.viewkey;
  if (purpose === "signup") {
    if (typeof viewKey !== "string" || !/^[a-fA-F0-9]{64}$/.test(viewKey)) return denied("Invalid view-key share.");
    try { await ViewPair.create(address, viewKey); } catch { return denied("The view key does not match this wallet."); }
  } else if (!(await sql`SELECT 1 FROM merchant WHERE primary_address = ${address}`).length) {
    // check before the challenge is used, so the user can pick another wallet and try again.
    return denied("Sign up first.");
  }
  // one atomic delete, so two posts of one proof get one session.
  if (!(await sql`DELETE FROM merchant_session WHERE token = ${oldToken} AND expires > ${Date.now()} RETURNING token`).length) {
    return denied("Start again to get a new challenge.");
  }
  if (purpose === "signup") await sql`INSERT INTO merchant (primary_address, view_key) VALUES (${address}, ${viewKey}) ON CONFLICT DO NOTHING`;
  const session = crypto.randomUUID();
  await sql`DELETE FROM merchant_session WHERE token = ${cookieToken(req, "checkout_merchant")}`;
  await sql`INSERT INTO merchant_session (token, expires, primary_address) VALUES (${digest(session)}, ${Date.now() + sessionTtl * 1000}, ${address})`;
  return Response.json({ ok: true, successUrl: "/dashboard" }, { headers: {
    "Cache-Control": "no-store", "Set-Cookie": cookie("checkout_merchant", session, sessionTtl, origin),
  } });
}

async function dashboard(req: Request) {
  const origin = originFor(req);
  const [account] = await sql`SELECT m.primary_address, m.confirmations FROM merchant_session s
    JOIN merchant m ON m.primary_address = s.primary_address
    WHERE s.token = ${cookieToken(req, "checkout_merchant")} AND s.expires > ${Date.now()}`;
  if (req.method === "POST") {
    if (!account || req.headers.get("Origin") !== origin) return denied("Sign in to change settings.");
    const form = await req.formData().catch(() => null);
    const count = Number(form?.get("confirmations"));
    if (!Number.isSafeInteger(count) || count < 1) return denied("Enter a positive confirmation count.", 400);
    await sql`UPDATE merchant SET confirmations = ${count} WHERE primary_address = ${account.primary_address}`;
    return redirect("/dashboard");
  }
  if (!account) return redirect("/login");
  return page(html`<h1>Checkout settings</h1><p class="wallet-address">${account.primary_address}</p>
    <form method="post"><label>Required confirmations <input name="confirmations" type="number" min="1" value="${account.confirmations ?? defaultConfirmations}" required></label>
      <button>Save</button></form><p><a href="/newsession?wallet=${account.primary_address}">Open checkout</a></p>
    <form method="post" action="/logout"><button>Sign out</button></form>`);
}

async function logout(req: Request) {
  const origin = originFor(req);
  if (req.headers.get("Origin") !== origin) return denied("Invalid request origin.");
  await sql`DELETE FROM merchant_session WHERE token = ${cookieToken(req, "checkout_merchant")}`;
  const response = redirect("/login");
  response.headers.set("Set-Cookie", cookie("checkout_merchant", "", 0, origin));
  return response;
}

export const merchantRoutes = {
  "/newsession": { GET: newSessionRoute },
  "/signup": { GET: (req: Request) => start(req, "signup") },
  "/login": { GET: (req: Request) => start(req, "login") },
  "/monerochan002/": { POST: (req: Request) => finish(req, "signup") },
  "/monerochan003/": { POST: (req: Request) => finish(req, "login") },
  "/dashboard": { GET: dashboard, POST: dashboard },
  "/logout": { POST: logout },
};
