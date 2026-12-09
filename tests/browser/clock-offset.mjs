// Clock-independence harness (#134). Preloaded with `node --import` (scripts/browser-journeys.mjs does this for you) when BROWSER_CLOCK_OFFSET_DAYS is set:
// the whole run is moved that many days later: the journey's own Date (so fixture JWT expiries, created_at stamps and "N days ago" rows are
// relative to the shifted time, exactly as on that later day) and the clock of every browser context it creates (time keeps flowing). Journeys that pin their own
// fixture instant (context.clock.install({ time }) / page.clock.install({ time })) override it, so a journey that passes with an offset
// does not depend on the real date. A no-argument context.clock.install() keeps the offset clock and only makes fastForward available.
// Unset or 0: this file does nothing. See docs/WORKFLOW.md, "Clock-independence run".
import { chromium } from 'playwright';

const days = Number(process.env.BROWSER_CLOCK_OFFSET_DAYS ?? 0);
if (!Number.isFinite(days)) throw new Error(`BROWSER_CLOCK_OFFSET_DAYS must be a number of days, got "${process.env.BROWSER_CLOCK_OFFSET_DAYS}".`);

async function shift(context) {
  const original = context.clock.install.bind(context.clock);
  await original({ time: Date.now() }); // the journey-facing Date is already shifted
  // Chromium stamps a geolocation fix with the real time, which the fake clock cannot move; a device on that later day would stamp it with that day.
  await context.addInitScript(shiftMs => {
    const geolocation = navigator.geolocation; if (!geolocation) return;
    const moved = position => ({ coords: position.coords, timestamp: position.timestamp + shiftMs });
    for (const method of ['getCurrentPosition', 'watchPosition']) {
      const original = geolocation[method].bind(geolocation);
      geolocation[method] = (success, ...rest) => original(position => success(moved(position)), ...rest);
    }
  }, days * 86_400_000);
  context.clock.install = (options) => (options?.time === undefined ? Promise.resolve() : original(options));
  return context;
}

if (days) {
  // Playwright runs its server in this process and compares Date.now() with the page's real time to build the fake clock, so only the journey's own
  // callers see shifted time; calls from inside playwright keep the real clock.
  const RealDate = Date, shiftMs = days * 86_400_000;
  const fromPlaywright = () => {
    const { prepareStackTrace, stackTraceLimit } = Error;
    Error.stackTraceLimit = 4; Error.prepareStackTrace = (_, sites) => sites;
    const sites = new Error().stack; Error.prepareStackTrace = prepareStackTrace; Error.stackTraceLimit = stackTraceLimit;
    return sites.some(site => /[\\/]node_modules[\\/]playwright(?:-core)?[\\/]/.test(site.getFileName() ?? ''));
  };
  const now = () => RealDate.now() + (fromPlaywright() ? 0 : shiftMs);
  globalThis.Date = class extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(now()); }
    static now() { return now(); }
  };
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (...args) => {
    const browser = await launch(...args);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (...options) => shift(await newContext(...options));
    browser.newPage = async (...options) => { const context = await browser.newContext(...options); return context.newPage(); };
    return browser;
  };
  console.log(`Browser clock offset: +${days} day(s) (BROWSER_CLOCK_OFFSET_DAYS)`);
}
