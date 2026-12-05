// Edge function entry point. Logic lives in handler.ts so it can be tested locally.
import { createHandler } from './handler.ts';

Deno.serve(createHandler({
  SUPABASE_URL: Deno.env.get('SUPABASE_URL')!,
  SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  RESEND_API_KEY: Deno.env.get('RESEND_API_KEY'),
  OUTBOX_SECRET: Deno.env.get('OUTBOX_SECRET'),
}));
