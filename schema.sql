-- =========================================================
-- EduTrack — سكيما النسخة اللي فيها سيرفر (Supabase)
-- شغّل الملف ده مرة واحدة من SQL Editor.
-- كل مدرس بيشوف بياناته بس (Row Level Security).
-- =========================================================

create extension if not exists pgcrypto;

-- 1) صف لكل مدرس، مربوط بحساب الدخول في auth.users
create table if not exists public.teachers (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  name text,
  created_at timestamptz not null default now()
);

-- 2) إعدادات المدرس: قالب رسالة الواتساب، اسم المدرسة، مدة العرض الحي
create table if not exists public.teacher_settings (
  teacher_id uuid primary key references public.teachers(id) on delete cascade,
  tpl text not null default '',
  school text not null default '',
  ttl_minutes int not null default 120 check (ttl_minutes between 1 and 1440),
  updated_at timestamptz not null default now()
);

-- 3) الطلبة (local_id = نفس id اللي في التطبيق على الموبايل)
create table if not exists public.students (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  local_id text not null,
  token text not null,
  name text not null,
  grade text not null default '',
  phone text not null default '',
  gender text not null default 'm' check (gender in ('m','f')),
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (teacher_id, local_id),
  unique (teacher_id, token)
);
create index if not exists students_teacher_idx on public.students (teacher_id);

-- 4) الحضور: صف لكل (طالب، يوم)
create table if not exists public.attendance (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.teachers(id) on delete cascade,
  local_id text not null,
  student_name text not null default '',
  day date not null,
  ts timestamptz not null,
  updated_at timestamptz not null default now(),
  unique (teacher_id, day, local_id)
);
create index if not exists attendance_teacher_day_idx on public.attendance (teacher_id, day desc);

-- 5) أول ما حد يعمل حساب، يتعمل له صف مدرس + إعدادات افتراضية
create or replace function public.edu_new_teacher()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.teachers (id, email) values (new.id, coalesce(new.email, ''))
    on conflict (id) do nothing;
  insert into public.teacher_settings (teacher_id) values (new.id)
    on conflict (teacher_id) do nothing;
  return new;
end;
$$;

drop trigger if exists edu_on_auth_user_created on auth.users;
create trigger edu_on_auth_user_created
after insert on auth.users
for each row execute function public.edu_new_teacher();

-- 6) العزل: كل مدرس يشوف ويكتب بياناته بس
alter table public.teachers enable row level security;
alter table public.teacher_settings enable row level security;
alter table public.students enable row level security;
alter table public.attendance enable row level security;

drop policy if exists teachers_self on public.teachers;
create policy teachers_self on public.teachers
  for all using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists settings_owner on public.teacher_settings;
create policy settings_owner on public.teacher_settings
  for all using (teacher_id = auth.uid()) with check (teacher_id = auth.uid());

drop policy if exists students_owner on public.students;
create policy students_owner on public.students
  for all using (teacher_id = auth.uid()) with check (teacher_id = auth.uid());

drop policy if exists attendance_owner on public.attendance;
create policy attendance_owner on public.attendance
  for all using (teacher_id = auth.uid()) with check (teacher_id = auth.uid());

-- 7) صلاحيات الـ API للمستخدم المسجّل بس
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.teachers, public.teacher_settings, public.students, public.attendance to authenticated;
revoke all on public.teachers, public.teacher_settings, public.students, public.attendance from anon;
