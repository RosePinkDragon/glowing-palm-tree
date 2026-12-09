import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { authHookNames as hooks, checkAuthRules } from './hosted-auth-rules.mjs';

const hookFields = new Set(hooks.flatMap(name => ['enabled', 'uri', 'secrets'].map(suffix => `hook_${name}_${suffix}`)));
const stringFields = [
  'sms_test_otp', 'security_captcha_provider', 'security_captcha_secret', 'site_url',
  'uri_allow_list', 'hook_send_sms_uri', 'hook_send_sms_secrets',
];
const booleanFields = [
  'security_captcha_enabled', 'external_email_enabled', 'external_phone_enabled', 'disable_signup', 'sms_autoconfirm',
  ...hooks.map(name => `hook_${name}_enabled`),
];

const integerFields = ['sms_otp_exp', 'sms_max_frequency', 'rate_limit_sms_sent'];
export async function checkLiveAuth({ env = process.env, fetchImpl = fetch } = {}) {
  const ref = env.SUPABASE_PROJECT_REF;
  const token = env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !/^[a-z]{20}$/.test(ref)) return ['Missing or invalid SUPABASE_PROJECT_REF.'];
  if (!token || !token.trim()) return ['Missing SUPABASE_ACCESS_TOKEN.'];
  let response, data;
  try {
    response = await fetchImpl(`https://api.supabase.com/v1/projects/${ref}/config/auth`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  }
  catch { return ['Could not retrieve hosted Auth configuration.']; }
  if (!response.ok) return ['Management API request failed.'];
  try { data = await response.json(); } catch { return ['Management API returned invalid JSON.']; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['Invalid hosted Auth configuration.'];
  if (Object.keys(data).some(key => key.startsWith('hook_') && !hookFields.has(key))) {
    return ['Hosted Auth configuration contains an unknown hook field.'];
  }
  if ([...stringFields, ...booleanFields, ...integerFields].some(field => !Object.hasOwn(data, field))) {
    return ['Hosted Auth configuration is missing a required field.'];
  }
  if (integerFields.some(field => data[field] !== null && !Number.isInteger(data[field]))) return ['Hosted Auth configuration has a malformed field.'];
  if (stringFields.some(field => data[field] !== null && typeof data[field] !== 'string')
    || booleanFields.some(field => data[field] !== null && typeof data[field] !== 'boolean')
    || (data.security_captcha_provider !== null && !data.security_captcha_provider.trim())) {
    return ['Hosted Auth configuration has a malformed field.'];
  }
  if (data.sms_autoconfirm !== false) {
    return ['Hosted Auth: require phone confirmations and disable automatic phone confirmation (sms_autoconfirm must be false).'];
  }
  const auth = {
    sms: { enable_signup: data.external_phone_enabled === false ? false : undefined, test_otp: data.sms_test_otp?.trim() ? { present: true } : {}, otp_expiry: data.sms_otp_exp, max_frequency: data.sms_max_frequency },
    rate_limit: { sms_sent: data.rate_limit_sms_sent },
    email: { enable_signup: data.external_email_enabled },
    enable_signup: data.disable_signup === true ? false : undefined,
    captcha: { enabled: data.security_captcha_enabled, provider: data.security_captcha_provider, secret: data.security_captcha_secret },
    site_url: data.site_url,
    additional_redirect_urls: data.uri_allow_list ? data.uri_allow_list.split(',').map(s => s.trim()) : [],
    hook: Object.fromEntries(hooks.map(h => [h, { enabled: data[`hook_${h}_enabled`] ?? false }]))
  };
  auth.hook.send_sms.uri = data.hook_send_sms_uri;
  auth.hook.send_sms.secrets = data.hook_send_sms_secrets;
  return checkAuthRules(auth, { live: true, projectRef: ref });
}
let invoked = false;
try { invoked = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (invoked) {
  const problems = await checkLiveAuth();
  if (problems.length) { console.error(`Unsafe hosted Auth configuration:\n- ${problems.join('\n- ')}`); process.exitCode = 1; }
  else console.log('Hosted Auth configuration passed.');
}
