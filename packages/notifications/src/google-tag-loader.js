// The worker can fetch the public loader. The page that executes it cannot
// contact Tag Manager, and the worker never receives the page URL or events.
self.onmessage = async ({ data: measurementId }) => {
  if (typeof measurementId !== 'string' || !/^G-[A-Z0-9]+$/.test(measurementId)) {
    self.postMessage(null);
    return;
  }
  try {
    const loader = new URL('https://www.googletagmanager.com/gtag/js');
    loader.searchParams.set('l', 'dataLayer');
    loader.searchParams.set('id', measurementId);
    const response = await fetch(loader, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    self.postMessage(response.ok ? await response.blob() : null);
  } catch {
    self.postMessage(null);
  }
};
