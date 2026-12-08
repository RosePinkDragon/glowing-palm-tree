import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkAuthRules } from './hosted-auth-rules.mjs';

const hooks = ['custom_access_token', 'mfa_verification_attempt', 'password_verification_attempt', 'send_sms', 'send_email', 'before_user_created', 'after_user_created'];

export async function checkLiveAuth({ env = process.env, fetchImpl = fetch } = {}) {
  const ref = env.SUPABASE_PROJECT_REF;
  const token = env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !/^[a-z]{20}$/.test(ref)) return ['Missing or invalid SUPABASE_PROJECT_REF.'];
  if (!token || !token.trim()) return ['Missing SUPABASE_ACCESS_TOKEN.'];
  let response, data;
  try { response = await fetchImpl(`https://api.supabase.com/v1/projects/${ref}/config/auth`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' }); }
  catch { return ['Could not retrieve hosted Auth configuration.']; }
  if (!response.ok) return ['Management API request failed.'];
  try { data = await response.json(); } catch { return ['Management API returned invalid JSON.']; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['Invalid hosted Auth configuration.'];
  const fields = ['sms_test_otp', 'security_captcha_enabled', 'security_captcha_provider', 'security_captcha_secret', 'site_url', 'uri_allow_list', ...hooks.map(h => `hook_${h}_enabled`)];
  if (fields.some(field => !Object.hasOwn(data, field))) return ['Hosted Auth configuration is missing a required field.'];
  if ((typeof data.security_captcha_provider !== 'string' || !data.security_captcha_provider.trim()) || typeof data.security_captcha_enabled !== 'boolean' || typeof data.sms_test_otp !== 'string' || typeof data.site_url !== 'string' || typeof data.uri_allow_list !== 'string' || hooks.some(h => typeof data[`hook_${h}_enabled`] !== 'boolean')) return ['Hosted Auth configuration has a malformed field.'];
  const auth = {
    sms: { test_otp: data.sms_test_otp.trim() ? { present: true } : {} },
    captcha: { enabled: data.security_captcha_enabled, provider: data.security_captcha_provider, secret: data.security_captcha_secret },
    site_url: data.site_url,
    additional_redirect_urls: data.uri_allow_list ? data.uri_allow_list.split(',').map(s => s.trim()) : [],
    hook: Object.fromEntries(hooks.map(h => [h, { enabled: data[`hook_${h}_enabled`] }]))
  };
  return checkAuthRules(auth, { live: true });
}
let invoked = false;
try { invoked = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (invoked) {
  const problems = await checkLiveAuth();
  if (problems.length) { console.error(`Unsafe hosted Auth configuration:\n- ${problems.join('\n- ')}`); process.exitCode = 1; }
  else console.log('Hosted Auth configuration passed.');
}
