-- =====================================================================
-- 008: E-postvarsler, som tillegg ved siden av Telegram
-- Kjøres ÉN gang i Supabase: SQL Editor → lim inn alt → Run
--
-- Bare nye tabeller, nye funksjoner og to nye planlagte jobber. Ingenting
-- eksisterende endres, så Telegram-varslene påvirkes ikke.
--
-- SKRU AV E-POST:
--   Enklest:  sett secreten EMAIL_ALERTS_ENABLED til false (Edge Functions → Secrets).
--   Helt av:  select cron.unschedule('send-email-alerts');
--   Fjerne alt:  se bunnen av filen.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. HVEM VIL HA E-POST — brukeren velger selv på nettsiden. Standard er av.
--    E-postadressen hentes fra innloggingen (auth.users) hver gang.
-- ---------------------------------------------------------------------
create table if not exists public.email_subscriptions (
  user_id     uuid primary key references public.profiles (id) on delete cascade,
  enabled     boolean not null default false,
  -- Adressen brukeren har bekreftet med kode. Vi sender bare hit, og bare så lenge den er lik
  -- adressen på kontoen. Registreringen krever ikke bekreftelse, så uten dette kunne noen
  -- meldt på en fremmed.
  verified_email  text,
  updated_at  timestamptz not null default now()
);

-- Koden brukeren får på e-post når han slår på varsler. Bare avtrykket (hash) lagres.
create table if not exists public.email_codes (
  user_id     uuid primary key references public.profiles (id) on delete cascade,
  email       text not null,
  code_hash   text not null,
  attempts    smallint not null default 0,
  expires_at  timestamptz not null
);

-- Én rad per e-post, så vi holder oss under grensen hos Resend (100 i døgnet på gratisplanen).
-- «admin» er beskjeder til eieren på Telegram, og telles ikke som e-post.
create table if not exists public.email_log (
  id       bigint generated always as identity primary key,
  user_id  uuid references public.profiles (id) on delete set null,
  kind     text not null check (kind in ('varsel', 'kode', 'admin')),
  sent_at  timestamptz not null default now()
);
create index if not exists email_log_sent_idx on public.email_log (sent_at);

-- ---------------------------------------------------------------------
-- 2. HVA ER SENDT PÅ E-POST — egen oversikt, uavhengig av Telegram
-- ---------------------------------------------------------------------
create table if not exists public.email_sent (
  user_id  uuid not null references public.profiles (id) on delete cascade,
  trip_id  text not null,
  sent_at  timestamptz not null default now(),
  primary key (user_id, trip_id)
);

-- ---------------------------------------------------------------------
-- 2b. HVEM HAR RESEND AVVIST — husker det i et døgn, så noen få dårlige adresser
--     aldri står i veien for de andre
-- ---------------------------------------------------------------------
create table if not exists public.email_rejected (
  user_id      uuid primary key references public.profiles (id) on delete cascade,
  rejected_at  timestamptz not null default now(),
  reason       text
);

-- ---------------------------------------------------------------------
-- 3. TILGANGSKONTROLL — samme prinsipp som ellers: start fra null
-- ---------------------------------------------------------------------
alter table public.email_subscriptions enable row level security;
alter table public.email_sent          enable row level security;
alter table public.email_rejected      enable row level security;
alter table public.email_codes         enable row level security;
alter table public.email_log           enable row level security;

revoke all on public.email_subscriptions, public.email_sent, public.email_rejected,
              public.email_codes, public.email_log
  from anon, authenticated;

-- Brukeren kan se sin egen innstilling. Endring går gjennom set_email_alerts() under.
grant select on public.email_subscriptions to authenticated;

drop policy if exists email_subscriptions_select_own on public.email_subscriptions;
create policy email_subscriptions_select_own on public.email_subscriptions
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- De andre tabellene: ingen tilgang fra nettsiden, bare backenden (service_role)

grant all on public.email_subscriptions, public.email_sent, public.email_rejected,
             public.email_codes, public.email_log
  to service_role;

-- ---------------------------------------------------------------------
-- 4a. SLÅ E-POST AV OG PÅ — nettsiden kaller denne. På krever at adressen er bekreftet.
-- ---------------------------------------------------------------------
create or replace function public.set_email_alerts(p_enabled boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Ikke innlogget';
  end if;
  if p_enabled is null then
    raise exception 'p_enabled må være true eller false';
  end if;

  if p_enabled and not exists (
    select 1
      from public.email_subscriptions s
      join auth.users u on u.id = s.user_id
     where s.user_id = auth.uid()
       and s.verified_email = lower(u.email)
  ) then
    raise exception 'epost_ikke_bekreftet';
  end if;

  insert into public.email_subscriptions (user_id, enabled)
  values (auth.uid(), p_enabled)
  on conflict (user_id) do update
    set enabled = excluded.enabled,
        updated_at = now();
end;
$$;

revoke execute on function public.set_email_alerts(boolean) from public, anon;
grant  execute on function public.set_email_alerts(boolean) to authenticated;

-- ---------------------------------------------------------------------
-- 4b. NY KODE — kalles bare av send-email-alerts, rett før koden sendes.
--     Svarer ok, vent (under ett minutt siden sist), for_mange (5 i døgnet per bruker)
--     eller fullt (15 i døgnet for hele siden).
-- ---------------------------------------------------------------------
create or replace function public.create_email_code(p_user_id uuid, p_email text, p_code_hash text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Én om gangen, så ikke to samtidige kall begge slipper under taket
  perform pg_advisory_xact_lock(hashtext('create_email_code'));

  if exists (select 1 from public.email_log
              where user_id = p_user_id and kind = 'kode' and sent_at > now() - interval '1 minute') then
    return 'vent';
  end if;
  if (select count(*) from public.email_log
       where user_id = p_user_id and kind = 'kode' and sent_at > now() - interval '24 hours') >= 5 then
    return 'for_mange';
  end if;
  if (select count(*) from public.email_log
       where kind = 'kode' and sent_at > now() - interval '24 hours') >= 15 then
    return 'fullt';
  end if;

  insert into public.email_codes (user_id, email, code_hash, attempts, expires_at)
  values (p_user_id, lower(p_email), p_code_hash, 0, now() + interval '15 minutes')
  on conflict (user_id) do update
    set email = excluded.email,
        code_hash = excluded.code_hash,
        attempts = 0,
        expires_at = excluded.expires_at;
  insert into public.email_log (user_id, kind) values (p_user_id, 'kode');
  return 'ok';
end;
$$;

revoke execute on function public.create_email_code(uuid, text, text) from public, anon, authenticated;
grant  execute on function public.create_email_code(uuid, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 4c. BEKREFT KODEN — nettsiden kaller denne. Riktig kode slår på e-postvarsler.
--     Svarer ok, feil, for_mange (5 forsøk per kode) eller utlopt. Gir svar i stedet for
--     feilmelding, ellers ville telleren for forsøk blitt rullet tilbake.
-- ---------------------------------------------------------------------
create or replace function public.confirm_email_code(p_code text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row   public.email_codes%rowtype;
  v_email text;
begin
  if auth.uid() is null then
    raise exception 'Ikke innlogget';
  end if;

  select * into v_row from public.email_codes where user_id = auth.uid() for update;
  if not found or v_row.expires_at < now() then
    return 'utlopt';
  end if;
  if v_row.attempts >= 5 then
    return 'for_mange';
  end if;

  select lower(email) into v_email from auth.users where id = auth.uid();
  if v_email is distinct from v_row.email then
    return 'utlopt'; -- adressen på kontoen er endret siden koden ble sendt
  end if;

  if v_row.code_hash is distinct from
     encode(sha256(convert_to(auth.uid()::text || ':' || coalesce(p_code, ''), 'UTF8')), 'hex') then
    update public.email_codes set attempts = attempts + 1 where user_id = auth.uid();
    return 'feil';
  end if;

  insert into public.email_subscriptions (user_id, enabled, verified_email)
  values (auth.uid(), true, v_email)
  on conflict (user_id) do update
    set enabled = true, verified_email = excluded.verified_email, updated_at = now();
  delete from public.email_codes where user_id = auth.uid();
  delete from public.email_rejected where user_id = auth.uid();
  return 'ok';
end;
$$;

revoke execute on function public.confirm_email_code(text) from public, anon;
grant  execute on function public.confirm_email_code(text) to authenticated;

-- ---------------------------------------------------------------------
-- 4d. LAGRE AT EN E-POST ER SENDT — bilene og tellingen i samme operasjon
-- ---------------------------------------------------------------------
create or replace function public.record_email_sent(p_user_id uuid, p_trip_ids text[])
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.email_log (user_id, kind) values (p_user_id, 'varsel');
  insert into public.email_sent (user_id, trip_id)
  select p_user_id, t from unnest(p_trip_ids) as t
  on conflict (user_id, trip_id) do nothing;
$$;

revoke execute on function public.record_email_sent(uuid, text[]) from public, anon, authenticated;
grant  execute on function public.record_email_sent(uuid, text[]) to service_role;

-- ---------------------------------------------------------------------
-- 5. PLANLAGTE JOBBER
--    send-email-alerts: hvert 5. minutt, ett minutt etter check-trips, så nye biler
--                       er lagret før e-postene sendes.
--    cleanup-email-sent: rydder bort rader eldre enn 60 dager hver søndag kl. 04:15 (UTC), men
--                        bare for biler som ikke lenger finnes i trips. Ellers ville en bil som
--                        fortsatt er ledig bli sendt på nytt. Fjerner også avvisninger eldre
--                        enn 30 dager, telling eldre enn 30 dager og utløpte koder.
--    Jobben gjør ingenting før Edge Function-en er opprettet og EMAIL_ALERTS_ENABLED er true.
-- ---------------------------------------------------------------------
select cron.schedule(
  'send-email-alerts',
  '1-59/5 * * * *',
  $$
  select net.http_post(
    url := 'https://kbyuqkrzpjgnuuqpvhft.supabase.co/functions/v1/send-email-alerts',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    timeout_milliseconds := 60000
  );
  $$
);

select cron.schedule(
  'cleanup-email-sent',
  '15 4 * * 0',
  $$
  delete from public.email_sent e
   where e.sent_at < now() - interval '60 days'
     and not exists (select 1 from public.trips t where t.id = e.trip_id);
  delete from public.email_rejected where rejected_at < now() - interval '30 days';
  delete from public.email_log where sent_at < now() - interval '30 days';
  delete from public.email_codes where expires_at < now();
  $$
);

notify pgrst, 'reload schema';

-- Kontroll: skal vise begge jobbene
select jobname, schedule from cron.job where jobname in ('send-email-alerts', 'cleanup-email-sent') order by jobname;

-- ---------------------------------------------------------------------
-- FJERNE ALT (kjør bare dette hvis e-post skal bort for godt):
--
--   select cron.unschedule('send-email-alerts');
--   select cron.unschedule('cleanup-email-sent');
--   drop function if exists public.set_email_alerts(boolean);
--   drop function if exists public.create_email_code(uuid, text, text);
--   drop function if exists public.confirm_email_code(text);
--   drop function if exists public.record_email_sent(uuid, text[]);
--   drop table if exists public.email_log;
--   drop table if exists public.email_codes;
--   drop table if exists public.email_rejected;
--   drop table if exists public.email_sent;
--   drop table if exists public.email_subscriptions;
-- ---------------------------------------------------------------------
