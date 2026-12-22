import { tools } from "@spirobel/monero-wallet-api";
import { checkoutPage, instanceInfo, paymentStatusPage, skeleton, walletInfoPage } from "../standard-checkout/page";
import { getCheckoutSessionByAddress, getCheckoutSessionBySessionId } from "../standard-checkout/db";
import { validateAddressRequest } from "../standard-checkout/payment";
import { openCheckoutTrackers } from "./tracker";
import { merchantRoutes, viewForCheckout } from "./merchant";

const trackers = await openCheckoutTrackers(Bun.env.MONERO_NODE_URL || "http://127.0.0.1:18081", viewForCheckout);

async function checkoutRoute(req: Request) {
  const id = new URL(req.url).searchParams.get("checkoutId") || "";
  const row = (await getCheckoutSessionBySessionId(id))[0];
  if (!row?.address) return instanceInfo("walletless checkout");
  const link = tools["001"].counterparty.make({ address: row.address, amount: row.amount, no_check: false });
  return checkoutPage(row, `/wallet_info?checkoutId=${encodeURIComponent(id)}#${link}`, true);
}

async function paymentStatusRoute(req: Request) {
  const id = new URL(req.url).searchParams.get("checkoutId") || "";
  const row = (await getCheckoutSessionBySessionId(id))[0];
  if (!row?.address) return paymentStatusPage("Checkout session not found.");
  const current = await trackers.refresh(row);
  return paymentStatusPage(trackers.status(current), !!current.paid_status);
}

async function handoverRoute(req: Request & { params: { address: string } }) {
  const row = (await getCheckoutSessionByAddress(req.params.address))[0];
  return trackers.handoverRequest(req, row);
}

Bun.serve({ port: Number(Bun.env.CHECKOUT_PORT || 3006), maxRequestBodySize: 2_010_000, routes: {
  ...skeleton.static_routes,
  ...merchantRoutes,
  "/": { GET: checkoutRoute },
  "/paymentstatus": { GET: paymentStatusRoute },
  "/wallet_info": { GET: (req: Request) => walletInfoPage(new URL(req.url).searchParams.get("checkoutId")) },
  "/return": { GET: checkoutRoute },
  "/monerochan001/:address": {
    GET: async (req: Request & { params: { address: string } }) =>
      validateAddressRequest(req, (await getCheckoutSessionByAddress(req.params.address))[0]),
    POST: handoverRoute,
  },
} });
