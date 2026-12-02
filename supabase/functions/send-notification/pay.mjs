// Driver pay for an offer email. Plain JS so node tests and the edge
// function share one rule.
//
// The garage no longer sends drivers' $/tier to a crew login's browser
// (migration 20261202050100). A driver who passes a job triggers an offer
// email to the next driver, and that email says "You'd earn $X". The browser
// can't work out X for someone else any more, so the edge function does it
// from the saved booking tier and the recipient's rate on the roster.
//
// Same arithmetic the garage used: tier times rate. A tier outside 1-5 or a
// missing or zero rate is no pay line, not $0.

export function driverPayUsd(tier, rate) {
  const t = Number(tier);
  const r = Number(rate);
  if (!Number.isFinite(t) || !Number.isFinite(r)) return null;
  if (t < 1 || t > 5 || r <= 0) return null;
  return Math.round(t * r * 100) / 100;
}

// A client-sent pay figure is only believed from the owner or a server job.
// A driver session gets the server's figure or none.
export function offerPayToSend({ via, serverPay, bodyPay }) {
  if (serverPay != null) return serverPay;
  if (via === "driver") return null;
  return bodyPay ?? null;
}
