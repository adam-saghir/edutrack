-- =========================================================
-- EduTrack — حساب بالرقم السري (بدون إيميل)
-- كل الوصول للبيانات عن طريق دوال RPC بس، مفيش وصول مباشر للجداول.
-- =========================================================

create extension if not exists pgcrypto;

-- 0) نظرة على مكان pgcrypto
do $$
declare s text;
begin
  select n.nspname into s
  from pg_extension e join pg_namespace n on n.oid = e.extnamespace
  where e.extname = 'pgcrypto';
  raise notice 'pgcrypto schema: %', s;
end $$;

-- 1) فلفل سري على السيرفر (مش متاح للعميل) — بيمنع تكرار الرقم السري
create table if not exists public.edu_pepper (
  id int primary key,
  val text not null
);
insert into public.edu_pepper (id, val)
  select 1, encode(gen_random_bytes(32), 'hex')
  where not exists (select 1 from public.edu_pepper where id = 1);

-- 2) الحسابات
create table if not exists public.edu_accounts (
  id uuid primary key default gen_random_uuid(),
  secret_uid text not null unique,
  secret_hash text not null,
  school text not null default '',
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);

-- 3) الجلسات (التوكن مخزن مشفّر)
create table if not exists public.edu_sessions (
  token_hash text primary key,
  account_id uuid not null references public.edu_accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create index if not exists edu_sessions_acc_idx on public.edu_sessions (account_id);

-- 4) محاولات دخول غلط (قفل مؤقت)
create table if not exists public.edu_guard (
  account_id uuid primary key references public.edu_accounts(id) on delete cascade,
  fails int not null default 0,
  until timestamptz
);

-- 5) الطلبة
create table if not exists public.edu_students (
  account_id uuid not null references public.edu_accounts(id) on delete cascade,
  local_id text not null,
  token text not null default '',
  name text not null default '',
  grade text not null default '',
  phone text not null default '',
  gender text not null default 'm',
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (account_id, local_id)
);

-- 6) الحضور
create table if not exists public.edu_attendance (
  account_id uuid not null references public.edu_accounts(id) on delete cascade,
  local_id text not null,
  student_name text not null default '',
  day date not null,
  ts timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, day, local_id)
);
create index if not exists edu_attendance_acc_day_idx on public.edu_attendance (account_id, day desc);

-- 7) إعدادات المدرس
create table if not exists public.edu_settings (
  account_id uuid primary key references public.edu_accounts(id) on delete cascade,
  tpl text not null default '',
  school text not null default '',
  ttl_minutes int not null default 120 check (ttl_minutes between 1 and 1440),
  updated_at timestamptz not null default now()
);

-- 8) العزل: RLS مقفول + مفيش صلاحيات مباشرة
alter table public.edu_pepper     enable row level security;
alter table public.edu_accounts   enable row level security;
alter table public.edu_sessions   enable row level security;
alter table public.edu_guard      enable row level security;
alter table public.edu_students   enable row level security;
alter table public.edu_attendance enable row level security;
alter table public.edu_settings   enable row level security;

revoke all on public.edu_pepper, public.edu_accounts, public.edu_sessions,
              public.edu_guard, public.edu_students, public.edu_attendance,
              public.edu_settings from anon, authenticated;

-- =========================================================
-- الدوال
-- =========================================================

create or replace function public.edu_secret_uid(p_secret text)
returns text
language sql
stable
security definer
set search_path = public, extensions
as $$
  select encode(digest(p_secret || coalesce((select val from public.edu_pepper where id = 1), ''), 'sha256'), 'hex');
$$;

create or replace function public.edu_new_token(p_account uuid)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_token text;
begin
  v_token := encode(gen_random_bytes(24), 'hex');
  insert into public.edu_sessions (token_hash, account_id)
    values (encode(digest(v_token, 'sha256'), 'hex'), p_account);
  delete from public.edu_sessions
    where account_id = p_account and created_at < now() - interval '120 days';
  return v_token;
end $$;

create or replace function public.edu_acc(p_token text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v uuid;
begin
  if p_token is null or length(p_token) < 16 then return null; end if;
  update public.edu_sessions
     set last_seen = now()
   where token_hash = encode(digest(p_token, 'sha256'), 'hex')
  returning account_id into v;
  return v;
end $$;

create or replace function public.edu_register(p_secret text, p_school text default '')
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_uid text; v_id uuid; v_token text;
begin
  if p_secret is null or p_secret !~ '^[0-9]{6,12}$' then
    return jsonb_build_object('error', 'weak');
  end if;
  v_uid := public.edu_secret_uid(p_secret);
  begin
    insert into public.edu_accounts (secret_uid, secret_hash, school)
    values (v_uid, crypt(p_secret, gen_salt('bf', 10)), coalesce(p_school, ''))
    returning id into v_id;
  exception when unique_violation then
    return jsonb_build_object('error', 'taken');
  end;
  insert into public.edu_settings (account_id, school)
    values (v_id, coalesce(p_school, ''))
    on conflict (account_id) do nothing;
  v_token := public.edu_new_token(v_id);
  return jsonb_build_object('ok', true, 'token', v_token, 'school', coalesce(p_school, ''));
end $$;

create or replace function public.edu_login(p_secret text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare r public.edu_accounts; v_token text; v_fails int; v_until timestamptz;
begin
  if p_secret is null or p_secret !~ '^[0-9]{6,12}$' then
    return jsonb_build_object('error', 'bad');
  end if;
  select * into r from public.edu_accounts where secret_uid = public.edu_secret_uid(p_secret);
  if r.id is null then
    perform pg_sleep(0.4);
    return jsonb_build_object('error', 'bad');
  end if;
  select fails, until into v_fails, v_until from public.edu_guard where account_id = r.id;
  if v_until is not null and v_until > now() then
    return jsonb_build_object('error', 'locked');
  end if;
  if r.secret_hash <> crypt(p_secret, r.secret_hash) then
    insert into public.edu_guard (account_id, fails, until) values (r.id, 1, null)
      on conflict (account_id) do update
        set fails = public.edu_guard.fails + 1,
            until = case when public.edu_guard.fails + 1 >= 8
                         then now() + interval '10 minutes'
                         else public.edu_guard.until end;
    perform pg_sleep(0.4);
    return jsonb_build_object('error', 'bad');
  end if;
  delete from public.edu_guard where account_id = r.id;
  update public.edu_accounts set last_seen = now() where id = r.id;
  v_token := public.edu_new_token(r.id);
  return jsonb_build_object('ok', true, 'token', v_token, 'school', r.school);
end $$;

create or replace function public.edu_change_secret(p_token text, p_new text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_acc uuid; v_uid text; v_token text;
begin
  v_acc := public.edu_acc(p_token);
  if v_acc is null then return jsonb_build_object('error', 'auth'); end if;
  if p_new is null or p_new !~ '^[0-9]{6,12}$' then
    return jsonb_build_object('error', 'weak');
  end if;
  v_uid := public.edu_secret_uid(p_new);
  begin
    update public.edu_accounts
       set secret_uid = v_uid,
           secret_hash = crypt(p_new, gen_salt('bf', 10))
     where id = v_acc;
  exception when unique_violation then
    return jsonb_build_object('error', 'taken');
  end;
  delete from public.edu_sessions where account_id = v_acc;
  v_token := public.edu_new_token(v_acc);
  return jsonb_build_object('ok', true, 'token', v_token);
end $$;

create or replace function public.edu_pull(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_acc uuid; v_students jsonb; v_att jsonb; v_settings jsonb;
begin
  v_acc := public.edu_acc(p_token);
  if v_acc is null then return jsonb_build_object('error', 'auth'); end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'local_id', local_id, 'token', token, 'name', name,
           'grade', grade, 'phone', phone, 'gender', gender,
           'deleted', deleted, 'updated_at', updated_at)), '[]'::jsonb)
    into v_students
    from public.edu_students
   where account_id = v_acc;

  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_att
    from (select jsonb_build_object(
                 'local_id', a.local_id,
                 'student_name', a.student_name,
                 'day', a.day,
                 'ts', a.ts) as x
            from public.edu_attendance a
           where a.account_id = v_acc
           order by a.ts desc
           limit 8000) t;

  select jsonb_build_object('tpl', s.tpl, 'school', s.school, 'ttl_minutes', s.ttl_minutes)
    into v_settings
    from public.edu_settings s
   where s.account_id = v_acc;

  return jsonb_build_object(
    'ok', true,
    'students', v_students,
    'attendance', v_att,
    'settings', coalesce(v_settings, '{}'::jsonb));
end $$;

create or replace function public.edu_push(
  p_token text,
  p_students jsonb default '[]'::jsonb,
  p_attendance jsonb default '[]'::jsonb,
  p_del_attendance jsonb default '[]'::jsonb,
  p_settings jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare v_acc uuid; v_n int := 0; v_m int := 0;
begin
  v_acc := public.edu_acc(p_token);
  if v_acc is null then return jsonb_build_object('error', 'auth'); end if;

  if p_students is not null and jsonb_typeof(p_students) = 'array' then
    insert into public.edu_students (account_id, local_id, token, name, grade, phone, gender, deleted, updated_at)
    select v_acc,
           x->>'local_id',
           coalesce(x->>'token', ''),
           coalesce(x->>'name', ''),
           coalesce(x->>'grade', ''),
           coalesce(x->>'phone', ''),
           coalesce(nullif(x->>'gender', ''), 'm'),
           coalesce((x->>'deleted')::boolean, false),
           now()
      from jsonb_array_elements(p_students) x
     where coalesce(x->>'local_id', '') <> ''
    on conflict (account_id, local_id) do update
      set token = excluded.token,
          name = excluded.name,
          grade = excluded.grade,
          phone = excluded.phone,
          gender = excluded.gender,
          deleted = excluded.deleted,
          updated_at = now();
    get diagnostics v_n = row_count;
  end if;

  if p_attendance is not null and jsonb_typeof(p_attendance) = 'array' then
    insert into public.edu_attendance (account_id, local_id, student_name, day, ts, updated_at)
    select v_acc,
           x->>'local_id',
           coalesce(x->>'student_name', ''),
           (x->>'day')::date,
           (x->>'ts')::timestamptz,
           now()
      from jsonb_array_elements(p_attendance) x
     where coalesce(x->>'local_id', '') <> ''
       and coalesce(x->>'day', '') <> ''
       and coalesce(x->>'ts', '') <> ''
    on conflict (account_id, day, local_id) do update
      set student_name = excluded.student_name,
          ts = greatest(public.edu_attendance.ts, excluded.ts),
          updated_at = now();
    get diagnostics v_m = row_count;
  end if;

  if p_del_attendance is not null and jsonb_typeof(p_del_attendance) = 'array' then
    delete from public.edu_attendance a
     using jsonb_array_elements(p_del_attendance) x
     where a.account_id = v_acc
       and a.local_id = x->>'local_id'
       and a.day = (x->>'day')::date;
  end if;

  if p_settings is not null and jsonb_typeof(p_settings) = 'object' then
    insert into public.edu_settings (account_id, tpl, school, ttl_minutes, updated_at)
    values (v_acc,
            coalesce(p_settings->>'tpl', ''),
            coalesce(p_settings->>'school', ''),
            coalesce((p_settings->>'ttl_minutes')::int, 120),
            now())
    on conflict (account_id) do update
      set tpl = case when excluded.tpl <> '' then excluded.tpl else public.edu_settings.tpl end,
          school = case when excluded.school <> '' then excluded.school else public.edu_settings.school end,
          ttl_minutes = excluded.ttl_minutes,
          updated_at = now();
  end if;

  return jsonb_build_object('ok', true, 'students', v_n, 'attendance', v_m);
end $$;

-- =========================================================
-- الصلاحيات: الدوال بس للعميل
-- =========================================================
revoke all on function public.edu_secret_uid(text) from public, anon, authenticated;
revoke all on function public.edu_new_token(uuid) from public, anon, authenticated;
revoke all on function public.edu_acc(text) from public, anon, authenticated;

revoke all on function public.edu_register(text, text) from public;
revoke all on function public.edu_login(text) from public;
revoke all on function public.edu_change_secret(text, text) from public;
revoke all on function public.edu_pull(text) from public;
revoke all on function public.edu_push(text, jsonb, jsonb, jsonb, jsonb) from public;

grant execute on function public.edu_register(text, text) to anon, authenticated;
grant execute on function public.edu_login(text) to anon, authenticated;
grant execute on function public.edu_change_secret(text, text) to anon, authenticated;
grant execute on function public.edu_pull(text) to anon, authenticated;
grant execute on function public.edu_push(text, jsonb, jsonb, jsonb, jsonb) to anon, authenticated;

notify pgrst, 'reload schema';
