// Default mocks for the offer RPCs (#182 slice C). `json` is the suite's own responder, `json(value)`.
// Returns the fulfilled response for an offer RPC, or null so the caller keeps routing.
export const offerRpcMock = (url, json) => {
  if (url.pathname === '/rest/v1/offer_dishes') return json([]); // the owners' dish editor asks which offers hold a dish (#182 D4b): none here
  if (url.pathname === '/rest/v1/rpc/list_active_dish_offers') return json([]);
  if (url.pathname === '/rest/v1/rpc/list_active_offers') return json([]);
  if (url.pathname === '/rest/v1/rpc/quote_order') return json({ outcome: 'quoted', pricing: null, offer_error: null, nudge: null });
  return null;
};
