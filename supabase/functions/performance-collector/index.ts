import { createIngest, handle } from './handler.ts';

const ingest = createIngest({
  supabase: Deno.env.get('SUPABASE_URL') ?? '',
  serviceKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  rateSecret: Deno.env.get('PERFORMANCE_RATE_LIMIT_SECRET') ?? '',
});

Deno.serve(request => handle(request, ingest));
