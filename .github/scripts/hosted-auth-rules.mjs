function badUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol !== 'https:' || /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|.+\.local)$/i.test(url.hostname);
  } catch { return true; }
}
export const SEND_SMS_URI_ENV = 'SUPABASE_AUTH_HOOK_SEND_SMS_URI';
export const SEND_SMS_SECRET_ENV = 'SUPABASE_AUTH_HOOK_SEND_SMS_SECRET';
export const authHookNames = ['custom_access_token', 'mfa_verification_attempt', 'password_verification_attempt', 'send_sms', 'send_email', 'before_user_created', 'after_user_created'];
export const sendSmsUri = projectRef => `https://${projectRef}.supabase.co/functions/v1/send-sms-hook`;

export function checkAuthRules(auth, { live = false, projectRef } = {}) {
  const problems = [];
  const testOtp = auth.sms?.test_otp;
  if (testOtp && Object.keys(testOtp).length) problems.push('[auth.sms.test_otp] has entries; fixed OTPs must not be in the committed config.');
  const captcha = auth.captcha;
  if (!captcha || captcha.enabled !== true) problems.push('[auth.captcha] enabled must be true in the committed config.');
  else {
    if ((live ? typeof captcha.secret !== 'string' || !captcha.secret.trim() : captcha.secret !== 'env(SUPABASE_AUTH_CAPTCHA_SECRET)')) problems.push('[auth.captcha] secret must be env(SUPABASE_AUTH_CAPTCHA_SECRET).');
    if (!captcha.provider) problems.push('[auth.captcha] provider is missing.');
  }
  const sendSms = auth.hook?.send_sms;
  if (sendSms?.enabled !== true) {
    problems.push('The Send SMS Auth hook must be enabled.');
  } else {
    // The promotion wrapper supplies this exact URI to the committed env reference.
    const uri = !live && sendSms.uri === `env(${SEND_SMS_URI_ENV})` && projectRef
      ? sendSmsUri(projectRef)
      : sendSms.uri;
    const validUri = projectRef
      ? /^[a-z]{20}$/.test(projectRef) && uri === sendSmsUri(projectRef)
      : !live && uri === `env(${SEND_SMS_URI_ENV})`;
    if (!validUri) problems.push('The Send SMS Auth hook must use the target project’s HTTPS send-sms-hook function URL.');
    const validSecret = live
      ? typeof sendSms.secrets === 'string' && Boolean(sendSms.secrets.trim())
      : sendSms.secrets === `env(${SEND_SMS_SECRET_ENV})`;
    if (!validSecret) problems.push('The Send SMS Auth hook must have a configured secret.');
  }
  for (const [name, hook] of Object.entries(auth.hook ?? {})) {
    if (name === 'send_sms') continue;
    if (typeof hook !== 'object' || hook === null || Array.isArray(hook) || (hook.enabled !== undefined && hook.enabled !== false)) {
      const label = authHookNames.includes(name) ? `Auth hook ${name}` : 'Unrecognized Auth hook';
      problems.push(`${label} must be disabled.`);
    }
  }
  if (auth.site_url !== undefined && badUrl(auth.site_url)) problems.push('[auth] site_url must be an https URL on a non-local host.');
  if (auth.additional_redirect_urls !== undefined) {
    const urls = auth.additional_redirect_urls;
    if (!Array.isArray(urls) || urls.some(badUrl)) problems.push('[auth] additional_redirect_urls must be https URLs on non-local hosts.');
  }
  return problems;
}

