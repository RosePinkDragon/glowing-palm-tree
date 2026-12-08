function badUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol !== 'https:' || /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|.+\.local)$/i.test(url.hostname);
  } catch { return true; }
}
export function checkAuthRules(auth, { live = false } = {}) {
  const problems = [];
  const testOtp = auth.sms?.test_otp;
  if (testOtp && Object.keys(testOtp).length) problems.push('[auth.sms.test_otp] has entries; fixed OTPs must not be in the committed config.');
  const captcha = auth.captcha;
  if (!captcha || captcha.enabled !== true) problems.push('[auth.captcha] enabled must be true in the committed config.');
  else {
    if ((live ? typeof captcha.secret !== 'string' || !captcha.secret.trim() : captcha.secret !== 'env(SUPABASE_AUTH_CAPTCHA_SECRET)')) problems.push('[auth.captcha] secret must be env(SUPABASE_AUTH_CAPTCHA_SECRET).');
    if (!captcha.provider) problems.push('[auth.captcha] provider is missing.');
  }
  for (const hook of Object.values(auth.hook ?? {})) {
    if (typeof hook !== 'object' || hook === null || Array.isArray(hook) || (hook.enabled !== undefined && hook.enabled !== false)) {
      problems.push('[auth.hook] entries must be disabled (enabled = false) in the committed config; local hooks live in supabase/config.local.toml.');
    }
  }
  if (auth.site_url !== undefined && badUrl(auth.site_url)) problems.push('[auth] site_url must be an https URL on a non-local host.');
  if (auth.additional_redirect_urls !== undefined) {
    const urls = auth.additional_redirect_urls;
    if (!Array.isArray(urls) || urls.some(badUrl)) problems.push('[auth] additional_redirect_urls must be https URLs on non-local hosts.');
  }
  return problems;
}

