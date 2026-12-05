-- Fix: finish_outbox() gave back the attempt for EVERY requeued row, so a row
-- that kept hitting Resend 5xx errors never reached the attempt limit and was
-- retried forever. Now only rows the sender marks `uncount` (never actually
-- attempted: quota reached, or an ambiguous network error retried with the
-- same idempotency key) get their attempt back.
create or replace function public.finish_outbox(results jsonb)
returns int
language plpgsql
volatile
set search_path = ''
as $$
declare
  n int;
begin
  update public.email_outbox o set
    status     = (r ->> 'status')::public.email_status,
    resend_id  = coalesce(r ->> 'resend_id', o.resend_id),
    last_error = case when r ->> 'status' = 'sent' then null else left(r ->> 'error', 1000) end,
    sent_at    = case when r ->> 'status' = 'sent' then now() else o.sent_at end,
    attempts   = case when r ->> 'status' = 'queued' and coalesce((r ->> 'uncount')::boolean, false)
                      then greatest(o.attempts - 1, 0) else o.attempts end,
    subject    = coalesce(r ->> 'subject', o.subject),
    html       = coalesce(r ->> 'html', o.html),
    text       = coalesce(r ->> 'text', o.text)
  from jsonb_array_elements(results) r
  where o.id = (r ->> 'id')::uuid and o.status = 'sending'
    and r ->> 'status' in ('sent', 'failed', 'queued');
  get diagnostics n = row_count;
  return n;
end;
$$;
-- create or replace keeps existing grants (service_role only).
