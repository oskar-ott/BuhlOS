'use strict';
// Preloaded (node --require) into the app processes under test: the mock store's
// public URLs look exactly like production ones (https://<id>.public.blob.vercel-storage.com/<key>),
// so the app's deterministic-URL fast path runs unchanged; this maps them to the local mock.
const HOST = 'https://perfmock.public.blob.vercel-storage.com/';
const TARGET = `http://127.0.0.1:${process.env.MOCK_BLOB_PORT || 4460}/store/`;
const orig = globalThis.fetch;
globalThis.fetch = function shimmedFetch(input, init) {
  if (typeof input === 'string' && input.startsWith(HOST)) input = TARGET + input.slice(HOST.length);
  else if (input instanceof URL && input.href.startsWith(HOST)) input = TARGET + input.href.slice(HOST.length);
  return orig.call(this, input, init);
};
