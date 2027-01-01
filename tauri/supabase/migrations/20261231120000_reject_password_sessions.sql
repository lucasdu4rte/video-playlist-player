-- The app signs people in with an email code or Google only. A password on an
-- account can only have been set by someone who signed the address up before
-- its owner did, so a session that used one is refused everywhere.
create function public.signed_in_without_password() returns boolean
language sql stable set search_path = ''
as $$
  select not coalesce(auth.jwt() -> 'amr', '[]'::jsonb) @> '[{"method":"password"}]'::jsonb;
$$;

create or replace function public.is_owner() returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.signed_in_without_password()
    and exists (select 1 from public.app_owner where user_id = auth.uid());
$$;

create or replace function public.is_allowed() returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.is_owner()
    or (
      public.signed_in_without_password()
      and exists (
        select 1 from auth.users u
        join public.allowed_emails a on a.email = lower(u.email)
        where u.id = auth.uid() and u.email_confirmed_at is not null
      )
    );
$$;

revoke execute on function public.signed_in_without_password from public, anon;
grant execute on function public.signed_in_without_password to authenticated;
