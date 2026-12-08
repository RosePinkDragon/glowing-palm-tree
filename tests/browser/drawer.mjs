// Shared account-drawer helpers (#304). The drawer slides in over 220 ms (AccountDrawer.tsx: Animated translateX, JS-driven on web, so there is no CSS
// animation to wait for) and re-lays out when the profile loads. Playwright's own "stable" check needs two identical frames, which a CPU-starved
// browser can miss until the click times out, so wait on the real condition first: the control has stopped moving and sits inside the viewport.
export const settled = (locator, { timeout = 10000 } = {}) => locator.evaluate((node, ms) => new Promise((resolve, reject) => {
  let last = '', stable = 0;
  const timer = setTimeout(() => reject(new Error('The drawer control did not stop moving inside the viewport')), ms);
  const frame = () => {
    const r = node.getBoundingClientRect(), key = [r.x, r.y, r.width, r.height].map(v => v.toFixed(1)).join();
    stable = key === last && r.width > 0 && r.left >= 0 && r.right <= innerWidth ? stable + 1 : 0;
    last = key;
    if (stable >= 4) { clearTimeout(timer); resolve(); } else requestAnimationFrame(frame);
  }; frame();
}), timeout);

// Opens the drawer (the Account button does nothing until the stored session is restored, so a capped re-click covers a swallowed open click only),
// then waits until `ready` is visible and has stopped moving. Returns the settled button.
export const openDrawerOn = async (target, ready) => {
  const control = () => target.getByRole('button', { name: ready, exact: true }).filter({ visible: true }).first();
  for (let attempt = 0; attempt < 12; attempt++) {
    await target.getByRole('button', { name: 'Account', exact: true }).filter({ visible: true }).click();
    if (await control().waitFor({ timeout: 1500 }).then(() => true, () => false)) { await settled(control()); return control(); }
  }
  throw new Error(`The account drawer did not open (${ready})`);
};
