// Run best-effort bookkeeping AFTER the response instead of in front of it.
//
// On Vercel a function may be frozen the moment it has answered, so work that
// is simply left running can be lost. The platform's own answer is waitUntil:
// it keeps the instance alive until the promise settles. It is reached through
// the request context the runtime publishes (the same door @vercel/functions
// uses), so there is no new dependency.
//
// The rule that makes this safe to adopt: when there is NO such context (local
// dev, tests, a runtime that doesn't publish one) the work is awaited exactly
// as before — slower, never lost. So a caller writes
//
//     await afterResponse(() => appendAudit(...));
//
// and gets "after the response" where the platform can promise it and "before
// the response" everywhere else.
//
// Only for work that is ALREADY best-effort (audit rows, journals, caches).
// Never for the write the response is confirming.

const CONTEXT = Symbol.for('@vercel/request-context');

function platformWaitUntil() {
  try {
    const holder = globalThis[CONTEXT];
    const ctx = holder && typeof holder.get === 'function' ? holder.get() : null;
    return ctx && typeof ctx.waitUntil === 'function' ? ctx.waitUntil.bind(ctx) : null;
  } catch {
    return null;
  }
}

/**
 * @param {() => Promise<unknown>} task  must not reject for the caller's sake;
 *   a rejection is logged and swallowed either way.
 * @returns {Promise<'deferred'|'awaited'>}
 */
async function afterResponse(task) {
  const run = () =>
    Promise.resolve()
      .then(task)
      .catch((e) => {
        console.error('after-response task failed', e && e.message);
      });
  const waitUntil = platformWaitUntil();
  if (!waitUntil) {
    await run();
    return 'awaited';
  }
  const running = run(); // started once, whichever way it is then held
  try {
    waitUntil(running);
    return 'deferred';
  } catch {
    await running;
    return 'awaited';
  }
}

module.exports = { afterResponse };
