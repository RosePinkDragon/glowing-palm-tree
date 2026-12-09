function badUrl(raw) {
  try {
    const url = new URL(String(raw));
    return url.protocol !== 'https:' || /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|.+\.local)$/i.test(url.hostname);
  } catch { return true; }
}
export const SEND_SMS_URI_ENV = 'SUPABASE_AUTH_HOOK_SEND_SMS_URI';
export const SEND_SMS_SECRET_ENV = 'SUPABASE_AUTH_HOOK_SEND_SMS_SECRET';
export const authHookNames = ['custom_access_token', 'mfa_verification_attempt', 'password_verification_attempt', 'send_sms', 'send_email', 'before_user_created', 'after_user_created'];
// OTP policy from #50: codes expire within 10 minutes (Supabase defaults to 1 hour) and the resend interval keeps
// WhatsApp cost down. Config keys: [auth.sms] otp_expiry (seconds), [auth.sms] max_frequency (duration string) and
// [auth.rate_limit] sms_sent. Management API names: sms_otp_exp, sms_max_frequency (seconds), rate_limit_sms_sent.
export const OTP_EXPIRY_MAX_SECONDS = 600;
export const SMS_MIN_FREQUENCY_SECONDS = 30;
export const SMS_SENT_RATE_LIMIT_MAX = 30; // Supabase's own per-hour default; a higher limit is refused.
export const sendSmsUri = projectRef => `https://${projectRef}.supabase.co/functions/v1/send-sms-hook`;

// Seconds from a number (Management API) or a single-unit duration such as "30s" (config.toml); null when unreadable.
function seconds(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  const match = typeof value === 'string' ? value.match(/^(\d+)(s|m|h)$/) : null;
  return match ? Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2]] : null;
}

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
  // A value is required for the expiry and the resend interval (unset means Supabase's longer defaults); null is unset.
  const expiry = auth.sms?.otp_expiry;
  if (expiry === undefined || expiry === null) problems.push('[auth.sms] otp_expiry (SMS OTP expiry) must be set to at most ' + OTP_EXPIRY_MAX_SECONDS + ' seconds.');
  else if (seconds(expiry) === null || seconds(expiry) < 1 || seconds(expiry) > OTP_EXPIRY_MAX_SECONDS) problems.push('[auth.sms] otp_expiry must be between 1 and ' + OTP_EXPIRY_MAX_SECONDS + ' seconds.');
  const frequency = auth.sms?.max_frequency;
  if (frequency === undefined || frequency === null) problems.push('[auth.sms] max_frequency (resend interval) must be set to at least ' + SMS_MIN_FREQUENCY_SECONDS + ' seconds.');
  else if (seconds(frequency) === null || seconds(frequency) < SMS_MIN_FREQUENCY_SECONDS) problems.push('[auth.sms] max_frequency must be at least ' + SMS_MIN_FREQUENCY_SECONDS + ' seconds.');
  // The SMS rate limit has a safe default, so unset passes; a set value must not exceed it.
  const sent = auth.rate_limit?.sms_sent;
  if (sent !== undefined && sent !== null && (!Number.isInteger(sent) || sent < 0 || sent > SMS_SENT_RATE_LIMIT_MAX)) problems.push('[auth.rate_limit] sms_sent must be at most ' + SMS_SENT_RATE_LIMIT_MAX + ' per hour.');
  // Email and password login is removed (#50): email signup and the email provider must be off. Unset fails, because both default to on.
  const emailOff = auth.email?.enable_signup;
  if (emailOff !== false) problems.push(live ? "Hosted Auth: the email provider (external_email_enabled) must be disabled." : "[auth.email] enable_signup must be false (email and password login is removed).");
  // Phone signup is how a new number gets its account, so the global and phone sign-up switches must not be turned off.
  if (auth.enable_signup === false || auth.sms?.enable_signup === false) problems.push("Sign-up must stay enabled for phone numbers (do not disable [auth] or [auth.sms] enable_signup).");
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
