-- صلاحيات جدول users، وإنشاء الأساتذة، والانضمام إلى الفصول.
-- يُطبَّق بعد login_attempts. لا يحذف ولا يعدّل أي صف موجود.

-- ============ 1) RLS والمنح على public.users ============
alter table public.users enable row level security;

-- لا وصول لغير المسجَّلين. المسجَّل: قراءة أعمدة محدّدة (بلا pin_hash وauth_email)
-- وإنشاء سجله فقط. لا تعديل ولا حذف من المتصفّح إطلاقاً.
revoke all on public.users from public, anon, authenticated;
grant select (id, name, role, created_at, grade_level, class_id)
  on public.users to authenticated;
grant insert (id, name, role, grade_level, class_id)
  on public.users to authenticated;

-- ============ 2) سياسات public.users ============
drop policy if exists update_own_user on public.users;

drop policy if exists select_own_user on public.users;
create policy select_own_user on public.users for select to authenticated
using ((select auth.uid()) = id);

-- ضرورية للوحة الأستاذ والغياب ولائحة القسم: تلاميذ فصوله فقط
drop policy if exists teacher_view_students on public.users;
create policy teacher_view_students on public.users for select to authenticated
using (
  role = 'student'
  and class_id in (
    select c.id from public.classes c where c.teacher_id = (select auth.uid())
  )
);

-- التسجيل الذاتي: تلميذ فقط، وبلا فصل
drop policy if exists insert_own_user on public.users;
create policy insert_own_user on public.users for insert to authenticated
with check (
  (select auth.uid()) = id
  and role is not null
  and role = 'student'
  and class_id is null
);

-- ============ 3) دور الأستاذ: إجراء إداري فقط ============
-- مخطّط غير معروض عبر الـ API ولا يصل إليه أي دور من أدوار الموقع
create schema if not exists private;
revoke all on schema private from public, anon, authenticated, service_role;

-- RLS لا تقيّد service_role (يستعمله خادم الموقع)، لذلك نحمي الدور بـ trigger:
-- لا يمنح دوراً غير student ولا يغيّر دوراً إلا مدير القاعدة (SQL Editor).
create or replace function private.protect_user_role()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user in ('postgres', 'supabase_admin') then
    return new;
  end if;
  if tg_op = 'INSERT' and new.role is distinct from 'student' then
    raise exception 'role can only be granted by an administrator' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.role is distinct from old.role then
    raise exception 'role can only be changed by an administrator' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists protect_user_role on public.users;
create trigger protect_user_role before insert or update on public.users
for each row execute function private.protect_user_role();

-- الاستعمال من SQL Editor بعد إنشاء الحساب في Authentication > Users:
--   select private.grant_teacher('teacher@example.com', 'الاسم الكامل');
create or replace function private.grant_teacher(p_email text, p_name text)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if coalesce(trim(p_name), '') = '' then
    raise exception 'name is required';
  end if;
  if lower(trim(p_email)) like '%@arabiyati.internal' then
    raise exception 'this account has no password and cannot become a teacher';
  end if;

  -- البريد غير المؤكَّد قد يكون سجّله شخص آخر
  select a.id into v_id from auth.users a
  where lower(a.email) = lower(trim(p_email)) and a.email_confirmed_at is not null;
  if v_id is null then
    raise exception 'no confirmed account with this email';
  end if;

  insert into public.users (id, name, role) values (v_id, trim(p_name), 'teacher')
  on conflict (id) do update
    set name = excluded.name, role = 'teacher', class_id = null, grade_level = null;
  return v_id;
end;
$$;

revoke all on function private.protect_user_role() from public, anon, authenticated, service_role;
revoke all on function private.grant_teacher(text, text) from public, anon, authenticated, service_role;

-- ============ 4) الانضمام إلى فصل: بالرمز، وللتلاميذ فقط ============
-- security definer ضروري لأن التلميذ لا يملك تعديل users ولا قراءة فصول غيره.
-- الرمز الخاطئ يُرجع نتيجة فارغة (لا استثناء) حتى يبقى عدّاد المحاولات محفوظاً.
create or replace function public.join_class(p_code text)
returns table (class_id bigint, class_name text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_id bigint;
  v_name text;
begin
  if v_uid is null or not exists (
    select 1 from public.users u where u.id = v_uid and u.role = 'student'
  ) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if public.login_attempt_begin('join:' || v_uid::text, 10, 900, 900) > 0 then
    raise exception 'too many attempts' using errcode = 'P0001';
  end if;

  select c.id, c.name into v_id, v_name
  from public.classes c
  where upper(c.join_code) = upper(trim(p_code))
  limit 1;
  if v_id is null then return; end if;

  update public.users u set class_id = v_id where u.id = v_uid;
  perform public.login_attempt_release('join:' || v_uid::text, 10, true);
  return query select v_id, v_name;
end;
$$;

revoke all on function public.join_class(text) from public, anon, authenticated, service_role;
grant execute on function public.join_class(text) to authenticated;

-- ============ 5) جداول قديمة فارغة لا يستعملها الموقع ============
alter table public.units enable row level security;
alter table public.lessons enable row level security;
alter table public.exercises enable row level security;
alter table public.answers enable row level security;
revoke all on public.units, public.lessons, public.exercises, public.answers
  from public, anon, authenticated;

-- ============ 6) فحص ذاتي: يفشل التطبيق إن لم تتحقّق الشروط ============
do $$
begin
  if not (select relrowsecurity from pg_catalog.pg_class where oid = 'public.users'::regclass) then
    raise exception 'check failed: RLS is off on public.users';
  end if;
  if has_any_column_privilege('anon', 'public.users', 'select, insert, update') then
    raise exception 'check failed: anon can access public.users';
  end if;
  if has_any_column_privilege('authenticated', 'public.users', 'update')
     or has_table_privilege('authenticated', 'public.users', 'delete, truncate') then
    raise exception 'check failed: authenticated can modify public.users';
  end if;
  if has_column_privilege('authenticated', 'public.users', 'pin_hash', 'select')
     or has_column_privilege('authenticated', 'public.users', 'auth_email', 'select') then
    raise exception 'check failed: login fields are readable';
  end if;
  if exists (
    select 1 from pg_catalog.pg_policies
    where schemaname = 'public' and tablename = 'users'
      and (cmd in ('UPDATE', 'DELETE', 'ALL') or roles <> '{authenticated}'::name[])
  ) then
    raise exception 'check failed: unexpected policy on public.users';
  end if;
end;
$$;
