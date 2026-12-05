-- normalize_answer() calls private.fail() (which raises) to reject bad input.
-- A function that can raise via a VOLATILE helper should itself be VOLATILE;
-- flagged by `supabase db lint`. No behaviour change: it's only ever called
-- from rsvp_submit, which is already VOLATILE.
alter function private.normalize_answer(public.questions, jsonb) volatile;
