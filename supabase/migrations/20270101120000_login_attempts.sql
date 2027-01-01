-- حدّ محاولات الدخول (يستعمله src/app/api/auth/login/route.ts على الخادم فقط).
-- يجب تطبيق هذا الملف قبل نشر الكود، وإلا رفض المسار كل محاولات الدخول.

create table if not exists public.login_attempts (
  key text primary key,
  failures integer not null default 0,
  window_start timestamptz not null default now(),
  locked_until timestamptz
);

-- لا سياسات عمداً: لا يصل إليه أحد من المتصفّح
alter table public.login_attempts enable row level security;
revoke all on public.login_attempts from public, anon, authenticated;
grant select, insert, update, delete on public.login_attempts to service_role;

-- يحجز محاولة بشكل ذرّي قبل فحص الرقم السرّي.
-- يُرجع 0 إن كانت مسموحة، وإلا عدد ثواني الانتظار.
-- بعد بلوغ الحدّ: محاولة واحدة فقط كل p_lock_seconds حتى تنتهي النافذة.
create or replace function public.login_attempt_begin(
  p_key text, p_max integer, p_window_seconds integer, p_lock_seconds integer
) returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  r public.login_attempts%rowtype;
begin
  if random() < 0.01 then
    delete from public.login_attempts
    where window_start < now() - interval '2 days'
      and (locked_until is null or locked_until < now());
  end if;

  insert into public.login_attempts (key) values (p_key) on conflict (key) do nothing;
  select * into r from public.login_attempts where key = p_key for update;

  if r.locked_until > now() then
    return greatest(1, ceil(extract(epoch from r.locked_until - now()))::integer);
  end if;

  if r.window_start < now() - make_interval(secs => p_window_seconds) then
    r.failures := 0;
    r.window_start := now();
  end if;

  r.failures := r.failures + 1;
  update public.login_attempts
  set failures = r.failures,
      window_start = r.window_start,
      locked_until = case when r.failures >= p_max
        then now() + make_interval(secs => p_lock_seconds) end
  where key = p_key;
  return 0;
end;
$$;

-- بعد دخول ناجح: تصفير العدّاد (الحساب) أو إرجاع محاولة واحدة (عنوان الشبكة).
create or replace function public.login_attempt_release(
  p_key text, p_max integer, p_reset boolean
) returns void
language sql
security invoker
set search_path = ''
as $$
  update public.login_attempts
  set failures = case when p_reset then 0 else greatest(0, failures - 1) end,
      locked_until = case when p_reset or failures - 1 < p_max then null else locked_until end
  where key = p_key;
$$;

revoke execute on function public.login_attempt_begin(text, integer, integer, integer) from public, anon, authenticated;
revoke execute on function public.login_attempt_release(text, integer, boolean) from public, anon, authenticated;
grant execute on function public.login_attempt_begin(text, integer, integer, integer) to service_role;
grant execute on function public.login_attempt_release(text, integer, boolean) to service_role;
