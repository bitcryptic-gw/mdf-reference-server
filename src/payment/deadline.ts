/**
 * A deadline around a promise that cannot be cancelled.
 *
 * The NWC call is a round trip to someone else's wallet: it is bounded inside
 * the relay pool, but a future invoice backend (#46) will not be, and the 402
 * must never be at the mercy of one. `within` is the outer bound, and `null`
 * means "the deadline passed" rather than "it failed" so the caller can count a
 * timeout separately from an error.
 *
 * The abandoned promise keeps a rejection handler attached: a late failure must
 * not surface as an unhandled rejection, and a late *success* (an invoice minted
 * after we stopped waiting) is discarded by construction — nothing here stores
 * it, so it can never be offered or reused.
 */
export async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    if (timer) clearTimeout(timer);
    // Nothing awaits the loser; make sure its rejection is handled.
    promise.catch(() => {});
  }
}
