import { handleHook, msg91Client, type Send } from './hook.ts';

// All values are Supabase Edge Function secrets, never committed. See docs/RELEASE.md.
const secret = Deno.env.get('SEND_SMS_HOOK_SECRET') ?? '';
const authKey = Deno.env.get('MSG91_AUTH_KEY') ?? '';
const integratedNumber = Deno.env.get('MSG91_WHATSAPP_NUMBER') ?? '';
const templateName = Deno.env.get('MSG91_TEMPLATE_NAME') ?? '';
const namespace = Deno.env.get('MSG91_TEMPLATE_NAMESPACE') ?? '';
const languageCode = Deno.env.get('MSG91_TEMPLATE_LANGUAGE') ?? 'en';

const configured = !!authKey && !!integratedNumber && !!templateName && !!namespace;
const send: Send = configured
  ? msg91Client({ authKey, integratedNumber, templateName, namespace, languageCode })
  : async () => { console.error('send sms hook: MSG91 is not configured'); return 'provider_error'; };

const supabase = Deno.env.get('SUPABASE_URL') ?? '';
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
async function admitPhoneChange(userId: string, current: string, destination: string): Promise<boolean> {
  if (!supabase || !serviceKey) return false;
  const response = await fetch(`${supabase}/rest/v1/rpc/admit_customer_phone_change_sms`, {
    method: 'POST', signal: AbortSignal.timeout(900),
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_user: userId, p_current: current, p_destination: destination }),
  });
  if (!response.ok) throw new Error('Phone-change admission could not be checked');
  return await response.json() === true;
}

Deno.serve((request) => handleHook(request, { secret, send, admitPhoneChange }));
