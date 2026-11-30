-- Excerpt of supabase/migrations/202611120001_init.sql (applied 12 Nov 2026; migrations never change once applied).

create schema if not exists private;
revoke all on schema private from public;

create table private.steam_keys (
  user_id uuid primary key references auth.users (id) on delete cascade,
  kek_id text not null,
  wrapped_dek text not null,
  dek_iv text not null,
  key_iv text not null,
  ciphertext text not null,
  created_at timestamptz not null default now()
);
alter table private.steam_keys enable row level security;
revoke all on private.steam_keys from public;

-- Server-only functions (service_role). The key functions are the only way into private.steam_keys.
create function public.ts_put_key(p_user uuid, p_kek_id text, p_wrapped_dek text, p_dek_iv text, p_key_iv text, p_ciphertext text)
returns void language sql security definer set search_path = '' as $$
  insert into private.steam_keys (user_id, kek_id, wrapped_dek, dek_iv, key_iv, ciphertext)
  values (p_user, p_kek_id, p_wrapped_dek, p_dek_iv, p_key_iv, p_ciphertext)
  on conflict (user_id) do update set kek_id = excluded.kek_id, wrapped_dek = excluded.wrapped_dek,
    dek_iv = excluded.dek_iv, key_iv = excluded.key_iv, ciphertext = excluded.ciphertext, created_at = now();
  insert into public.connections (user_id, status) values (p_user, 'pending')
  on conflict (user_id) do update set status = 'pending', last_error = null,
    sales_highwatermark = '0', sales_pending_dates = '{}', sales_pending_highwatermark = null;
$$;

create function public.ts_get_key(p_user uuid)
returns table (kek_id text, wrapped_dek text, dek_iv text, key_iv text, ciphertext text)
language sql stable security definer set search_path = '' as $$
  select k.kek_id, k.wrapped_dek, k.dek_iv, k.key_iv, k.ciphertext from private.steam_keys k where k.user_id = p_user;
$$;

-- Deleting a key removes the ciphertext at once. Games stay listed with their last verified numbers and stop
-- updating; the developer can remove them separately.
create function public.ts_delete_key(p_user uuid) returns void
language sql security definer set search_path = '' as $$
  delete from private.steam_keys where user_id = p_user;
  update public.connections set status = 'revoked', sales_pending_dates = '{}', sales_pending_highwatermark = null
  where user_id = p_user;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'ts_put_key(uuid, text, text, text, text, text)', 'ts_get_key(uuid)', 'ts_delete_key(uuid)',
    'ts_refresh_game_stats(integer)', 'ts_contact_rate_limit()'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end;
$$;
