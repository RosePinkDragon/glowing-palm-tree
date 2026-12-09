// Shared account-drawer helpers (#304). The drawer slides in over 220 ms (AccountDrawer.tsx: Animated translateX, JS-driven on web, so there is no CSS
// animation to wait for) and re-lays out when the profile loads, which can replace the button node. Playwright's own "stable" check needs two
// identical frames, which a CPU-starved browser can miss until the click times out, so wait on the real condition first: the control has stopped
// moving and sits inside the viewport horizontally (the slide-in axis; vertically the drawer body scrolls, so Log out can legitimately sit below the fold and
// Playwright scrolls it into view on click, while the rect must still be identical for 4 frames). Resolves true when settled, false when the node was replaced meanwhile (the caller looks it up again).
export const settled = (locator, { timeout = 10000 } = {}) => locator.evaluate((node, ms) => new Promise((resolve, reject) => {
  let last = '', stable = 0, done = false;
  const timer = setTimeout(() => { done = true; reject(new Error(`The drawer control did not stop moving inside the viewport (last rect ${last}, viewport ${innerWidth}x${innerHeight})`)); }, ms);
  const frame = () => {
    if (done) return;
    if (!node.isConnected) { done = true; clearTimeout(timer); return resolve(false); }
    const r = node.getBoundingClientRect(), key = [r.x, r.y, r.width, r.height].map(v => v.toFixed(1)).join();
    stable = key === last && r.width > 0 && r.left >= 0 && r.right <= innerWidth ? stable + 1 : 0;
    last = key;
    if (stable >= 4) { done = true; clearTimeout(timer); resolve(true); } else requestAnimationFrame(frame);
  }; frame();
}), timeout);

// Waits until the named button inside an already-open drawer is visible and has stopped moving; returns it. A node replaced by a re-render is looked up again.
export const settleControl = async (target, name) => {
  const control = () => target.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  for (let lookup = 0; lookup < 20; lookup++) if (await settled(control())) return control();
  throw new Error(`The drawer control kept being replaced (${name})`);
};

// Opens the drawer (the Account button does nothing until the stored session is restored, so a capped re-click covers a swallowed open click only),
// then waits until `ready` is visible and has stopped moving. Returns the settled button.
export const openDrawerOn = async (target, ready) => {
  for (let attempt = 0; attempt < 12; attempt++) {
    await target.getByRole('button', { name: 'Account', exact: true }).filter({ visible: true }).click();
    if (await target.getByRole('button', { name: ready, exact: true }).filter({ visible: true }).first().waitFor({ timeout: 1500 }).then(() => true, () => false)) return settleControl(target, ready);
  }
  throw new Error(`The account drawer did not open (${ready})`);
};

// Opens the drawer and, when the signed-in Account settings button is there, clicks it once it has settled. The drawer is awaited first so the
// presence check cannot run before the slide-in has rendered anything.
export const openAccountSettings = async target => {
  await target.getByRole('button', { name: 'Account', exact: true }).click();
  // Signed in the drawer opens; a guest lands on the sign-in screen (Get code). Either way something has rendered before the presence check below.
  await target.getByRole('dialog').or(target.getByRole('button', { name: 'Get code', exact: true })).filter({ visible: true }).first().waitFor();
  if (await target.getByRole('button', { name: 'Account settings', exact: true }).count()) await (await settleControl(target, 'Account settings')).click();
};
