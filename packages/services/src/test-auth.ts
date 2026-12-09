// The Node test loader gives the fixture access to the service's real SDK client.
// Using that client preserves auth events, session storage and identity-change checks.
import { createClient as createSupabaseClient, type SupabaseClient } from '@supabase/supabase-js';
import { createMarketServices, type MarketServices, type ServiceOptions } from './index.ts';

const clients = new WeakMap<MarketServices, SupabaseClient>();
let captureClient: ((client: SupabaseClient) => void) | undefined;

export function createClient(...args: Parameters<typeof createSupabaseClient>) {
  const client = createSupabaseClient(...args);
  captureClient?.(client);
  return client;
}

export function createTestMarketServices(options: ServiceOptions): MarketServices {
  let client: SupabaseClient | undefined;
  captureClient = created => { client = created; };
  try {
    const service = createMarketServices(options);
    if (client) clients.set(service, client);
    return service;
  } finally {
    captureClient = undefined;
  }
}

export async function signInFixture(service: MarketServices, email: string, password: string): Promise<void> {
  const client = clients.get(service);
  if (!client) throw new Error('Create a backend service with createTestMarketServices before signing in a fixture.');
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
}
