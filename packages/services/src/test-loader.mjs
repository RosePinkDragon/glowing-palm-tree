// Node's TypeScript stripping does not resolve Metro's extensionless platform imports.
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('/services/src/index.ts')) {
    if (specifier === './storage') return nextResolve('./storage.ts', context);
    if (specifier === '@supabase/supabase-js') return nextResolve('./test-auth.ts', context);
  }
  return nextResolve(specifier, context);
} });
