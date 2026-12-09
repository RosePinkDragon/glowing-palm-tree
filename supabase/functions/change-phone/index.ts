import { phoneChangePorts } from './auth.ts';
import { handle } from './handler.ts';

const ports = phoneChangePorts({
  supabase: Deno.env.get('SUPABASE_URL') ?? '',
  serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  publicKey: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
});
Deno.serve(request => handle(request, ports));
