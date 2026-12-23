-- Wall of Content – zentrales, unveränderliches Sicherheitsprotokoll (Audit-Log)
--
-- Prinzip:
--   * Alle Tabellen liegen im Schema woc_private, das über die Supabase-API NICHT erreichbar ist
--     (nicht in „Exposed schemas“) und zusätzlich Row Level Security ohne Policies hat.
--   * Der Wall-of-Content-Server benutzt nur den öffentlichen (publishable) Schlüssel – nie den Service-Role-Key.
--     Er darf ausschließlich drei Funktionen aufrufen: woc_pair (einmalig koppeln), woc_log_event (Eintrag anhängen),
--     woc_read_events / woc_verify_chain (lesen / prüfen). Jede Funktion verlangt das geheime Installations-Token
--     des Servers; in der Datenbank liegt davon nur der SHA-256-Hash.
--   * Einträge können nicht geändert oder gelöscht werden: Trigger verbieten UPDATE, DELETE und TRUNCATE –
--     auch für den Service-Role-Key. Jeder Eintrag ist per Hash-Kette mit dem vorherigen verbunden,
--     dadurch fallen nachträgliche Manipulationen direkt in der Datenbank auf (woc_verify_chain).

create extension if not exists pgcrypto with schema extensions;

create schema if not exists woc_private;
revoke all on schema woc_private from public, anon, authenticated;

create table if not exists woc_private.installations (
  id          bigint generated always as identity primary key,
  label       text not null,
  token_hash  text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz
);

create table if not exists woc_private.pair_codes (
  code_hash   text primary key,
  label       text not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table if not exists woc_private.security_audit_log (
  id              bigint generated always as identity primary key,
  installation_id bigint not null references woc_private.installations(id),
  received_at     timestamptz not null default now(),
  event_ts        timestamptz not null,
  seq             bigint not null,
  user_id         text,
  action          text not null,
  result          text not null check (result in ('success', 'failure', 'info')),
  severity        text not null check (severity in ('info', 'warning', 'critical')),
  ip              text,
  device          text,
  target          text,
  details         jsonb,
  local_hash      text,
  prev_hash       text not null,
  chain_hash      text not null,
  unique (installation_id, seq)
);
create index if not exists security_audit_log_inst_id on woc_private.security_audit_log (installation_id, id desc);

alter table woc_private.installations      enable row level security;
alter table woc_private.installations      force row level security;
alter table woc_private.pair_codes         enable row level security;
alter table woc_private.pair_codes         force row level security;
alter table woc_private.security_audit_log enable row level security;
alter table woc_private.security_audit_log force row level security;
revoke all on all tables in schema woc_private from public, anon, authenticated;

-- Unveränderlichkeit: kein UPDATE/DELETE/TRUNCATE, egal mit welchem Schlüssel
create or replace function woc_private.audit_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'Das Sicherheitsprotokoll ist unveränderlich (% verboten)', tg_op;
end $$;

drop trigger if exists audit_no_change on woc_private.security_audit_log;
create trigger audit_no_change before update or delete on woc_private.security_audit_log
  for each row execute function woc_private.audit_immutable();
drop trigger if exists audit_no_truncate on woc_private.security_audit_log;
create trigger audit_no_truncate before truncate on woc_private.security_audit_log
  for each statement execute function woc_private.audit_immutable();

-- Token prüfen -> Installation
create or replace function woc_private.installation_for(p_token text) returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare v_id bigint;
begin
  if p_token is null or length(p_token) < 32 or length(p_token) > 200 then
    raise exception 'nicht berechtigt' using errcode = '42501';
  end if;
  select id into v_id from woc_private.installations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex') and revoked_at is null;
  if v_id is null then
    raise exception 'nicht berechtigt' using errcode = '42501';
  end if;
  return v_id;
end $$;
revoke all on function woc_private.installation_for(text) from public, anon, authenticated;

-- Einmalig koppeln: Kopplungscode (vom Projektbesitzer erzeugt) + Hash des Server-Tokens
create or replace function public.woc_pair(p_code text, p_token_hash text, p_label text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_label text; v_id bigint;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'ungültiger Token-Hash' using errcode = '22023';
  end if;
  update woc_private.pair_codes set used_at = now()
   where code_hash = encode(extensions.digest(coalesce(p_code, ''), 'sha256'), 'hex')
     and used_at is null and expires_at > now()
   returning label into v_label;
  if v_label is null then
    raise exception 'Kopplungscode ungültig, abgelaufen oder schon benutzt' using errcode = '42501';
  end if;
  insert into woc_private.installations(label, token_hash)
  values (coalesce(nullif(left(p_label, 80), ''), v_label), p_token_hash)
  returning id into v_id;
  return v_id;
end $$;

-- Eintrag anhängen (idempotent pro seq, damit Wiederholungen nach Netzfehlern keine Duplikate erzeugen)
create or replace function public.woc_log_event(
  p_token text, p_seq bigint, p_event_ts timestamptz, p_user_id text, p_action text, p_result text,
  p_severity text, p_ip text, p_device text, p_target text, p_details jsonb, p_local_hash text
) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_inst bigint; v_prev text; v_chain text; v_id bigint;
begin
  v_inst := woc_private.installation_for(p_token);
  if p_seq is null or p_seq < 1 then raise exception 'ungültige Folgenummer' using errcode = '22023'; end if;
  if p_event_ts is null or p_event_ts > now() + interval '10 minutes' or p_event_ts < now() - interval '60 days' then
    raise exception 'ungültiger Zeitstempel' using errcode = '22023';
  end if;
  if p_details is not null and length(p_details::text) > 4000 then
    raise exception 'Details zu lang' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(v_inst);
  select id into v_id from woc_private.security_audit_log where installation_id = v_inst and seq = p_seq;
  if v_id is not null then return v_id; end if;
  select chain_hash into v_prev from woc_private.security_audit_log
   where installation_id = v_inst order by id desc limit 1;
  v_prev := coalesce(v_prev, repeat('0', 64));
  v_chain := encode(extensions.digest(
    v_prev || '|' || p_seq::text || '|' || to_char(p_event_ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') || '|' ||
    coalesce(p_user_id, '') || '|' || left(p_action, 80) || '|' || p_result || '|' || coalesce(p_local_hash, ''), 'sha256'), 'hex');
  insert into woc_private.security_audit_log
    (installation_id, event_ts, seq, user_id, action, result, severity, ip, device, target, details, local_hash, prev_hash, chain_hash)
  values
    (v_inst, p_event_ts, p_seq, left(p_user_id, 80), left(p_action, 80), p_result, p_severity,
     left(p_ip, 64), left(p_device, 120), left(p_target, 200), p_details, left(p_local_hash, 64), v_prev, v_chain)
  returning id into v_id;
  return v_id;
end $$;

-- Lesen (nur die eigene Installation)
create or replace function public.woc_read_events(p_token text, p_limit int default 100, p_before bigint default null)
returns table (id bigint, received_at timestamptz, event_ts timestamptz, seq bigint, user_id text, action text, result text,
               severity text, ip text, device text, target text, details jsonb, chain_hash text)
language plpgsql stable security definer set search_path = '' as $$
declare v_inst bigint;
begin
  v_inst := woc_private.installation_for(p_token);
  return query
    select l.id, l.received_at, l.event_ts, l.seq, l.user_id, l.action, l.result, l.severity, l.ip, l.device, l.target, l.details, l.chain_hash
      from woc_private.security_audit_log l
     where l.installation_id = v_inst and (p_before is null or l.id < p_before)
     order by l.id desc
     limit least(greatest(coalesce(p_limit, 100), 1), 500);
end $$;

-- Hash-Kette prüfen
create or replace function public.woc_verify_chain(p_token text)
returns table (ok boolean, checked bigint, first_bad_id bigint)
language plpgsql stable security definer set search_path = '' as $$
declare v_inst bigint; r record; v_prev text := repeat('0', 64); v_n bigint := 0; v_calc text;
begin
  v_inst := woc_private.installation_for(p_token);
  for r in select * from woc_private.security_audit_log where installation_id = v_inst order by id loop
    v_calc := encode(extensions.digest(
      v_prev || '|' || r.seq::text || '|' || to_char(r.event_ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') || '|' ||
      coalesce(r.user_id, '') || '|' || r.action || '|' || r.result || '|' || coalesce(r.local_hash, ''), 'sha256'), 'hex');
    if r.prev_hash <> v_prev or r.chain_hash <> v_calc then
      return query select false, v_n, r.id; return;
    end if;
    v_prev := r.chain_hash; v_n := v_n + 1;
  end loop;
  return query select true, v_n, null::bigint;
end $$;

revoke all on function public.woc_pair(text, text, text) from public;
revoke all on function public.woc_log_event(text, bigint, timestamptz, text, text, text, text, text, text, text, jsonb, text) from public;
revoke all on function public.woc_read_events(text, int, bigint) from public;
revoke all on function public.woc_verify_chain(text) from public;
grant execute on function public.woc_pair(text, text, text) to anon, authenticated;
grant execute on function public.woc_log_event(text, bigint, timestamptz, text, text, text, text, text, text, text, jsonb, text) to anon, authenticated;
grant execute on function public.woc_read_events(text, int, bigint) to anon, authenticated;
grant execute on function public.woc_verify_chain(text) to anon, authenticated;

-- Kopplungscode erzeugen (nur Projektbesitzer, z. B. im SQL-Editor): select woc_private.new_pair_code('Mac Wall');
create or replace function woc_private.new_pair_code(p_label text) returns text
language plpgsql security definer set search_path = '' as $$
declare v_code text := encode(extensions.gen_random_bytes(18), 'base64');
begin
  v_code := translate(v_code, '+/=', 'xyz');
  insert into woc_private.pair_codes(code_hash, label, expires_at)
  values (encode(extensions.digest(v_code, 'sha256'), 'hex'), p_label, now() + interval '7 days');
  return v_code;
end $$;
revoke all on function woc_private.new_pair_code(text) from public, anon, authenticated;

-- Der Server nutzt nur den publishable/anon-Schlüssel; angemeldete Supabase-Benutzer brauchen die Funktionen nicht.
revoke execute on function public.woc_pair(text, text, text) from authenticated;
revoke execute on function public.woc_log_event(text, bigint, timestamptz, text, text, text, text, text, text, text, jsonb, text) from authenticated;
revoke execute on function public.woc_read_events(text, int, bigint) from authenticated;
revoke execute on function public.woc_verify_chain(text) from authenticated;
