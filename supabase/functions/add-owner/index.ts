import { handle } from './handler.ts';
import { makePorts } from './ports.ts';

const ports = makePorts({
  supabaseUrl: Deno.env.get('SUPABASE_URL') ?? '',
  anonKey: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
  serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
});

Deno.serve((request) => handle(request, ports));
