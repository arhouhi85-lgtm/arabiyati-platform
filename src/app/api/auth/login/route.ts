// ============================================================
//  مسار الدخول — بدون بريد إلكتروني وبدون كلمة مرور
//  المكان: src/app/api/auth/login/route.ts
//
//  يعمل على الخادم فقط. يستعمل مفتاح service_role للتحقّق من الحسابات
//  وإنشائها، ثم يبني جلسة Supabase حقيقية، فتستمر كل الصفحات
//  وسياسات RLS في العمل بلا تعديل.
//
//  المتطلّبات:
//   - متغيّر البيئة SUPABASE_SERVICE_ROLE_KEY في Vercel
//   - تطبيق supabase/migrations/20270101120000_login_attempts.sql قبل النشر
// ============================================================

import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import bcrypt from 'bcryptjs'
import { createHmac, randomUUID } from 'crypto'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!

const noSession = { auth: { autoRefreshToken: false, persistSession: false } }

// عميل بصلاحيات كاملة (يتجاوز RLS) — لا يُستعمل إلا هنا على الخادم
const admin = createClient(supabaseUrl, serviceKey, noSession)

// حدود المحاولات
// الحساب: 5 أخطاء، ثم محاولة واحدة كل 30 دقيقة (تُصفَّر بعد دخول ناجح)
const ACCOUNT_LIMIT = { max: 5, window: 24 * 3600, lock: 30 * 60 }
// الشبكة: حدّ واسع لأن القسم كله قد يتصل من نفس العنوان
const NETWORK_LIMIT = { max: 100, window: 15 * 60, lock: 15 * 60 }

type UserRow = { id: string; auth_email: string }

const fail = (error: string, status: number, extra: object = {}) =>
  NextResponse.json({ error, ...extra }, { status })

const tryLater = () => fail('تعذّر تسجيل الدخول، حاول مجدداً بعد لحظات', 500)

const tooMany = (seconds: number) =>
  fail(`محاولات كثيرة. حاول مجدداً بعد ${Math.ceil(seconds / 60)} دقيقة`, 429)

const legacy = () =>
  fail('حسابك أُنشئ بالبريد الإلكتروني. ادخل ببريدك وكلمة المرور', 409, { code: 'legacy' })

const text = (v: unknown) => (typeof v === 'string' ? v.normalize('NFC').trim() : '')

export async function POST(req: Request) {
  try {
    const body = await req.json()
    const role = body?.role
    const name = text(body?.name)

    if (role !== 'student' && role !== 'teacher') return fail('طلب غير صحيح', 400)
    if (!name) return fail('الرجاء إدخال الاسم الكامل', 400)
    if (name.length > 60) return fail('الاسم طويل جداً', 400)
    // هذه الرموز لها معنى خاص في البحث ilike: الاسم «%» كان يطابق أي حساب
    if (/[%_*\\]/.test(name)) return fail('الاسم يحتوي على رموز غير مسموحة', 400)

    const networkKey = 'net:' + hashNetwork(req)
    const networkWait = await beginAttempt(networkKey, NETWORK_LIMIT)
    if (networkWait > 0) return tooMany(networkWait)

    let user: UserRow | null = null

    if (role === 'student') {
      // ---------- التلميذ: الاسم + رمز الفصل ----------
      const classCode = text(body.classCode).toUpperCase()
      if (!classCode) return fail('الرجاء إدخال رمز الفصل', 400)
      const gradeLevel = /^[1-6]$/.test(text(body.gradeLevel)) ? text(body.gradeLevel) : null

      const { data: cls, error: clsErr } = await admin
        .from('classes').select('id').eq('join_code', classCode).maybeSingle()
      if (clsErr) throw clsErr
      if (!cls) return fail('رمز الفصل غير صحيح. تحقّق منه مع أستاذك', 400)

      const { data: matches, error } = await admin
        .from('users')
        .select('id, auth_email, grade_level')
        .eq('role', 'student')
        .eq('class_id', cls.id)
        .ilike('name', name)
        .limit(2)
      if (error) throw error

      if (matches.length > 1) {
        return fail('يوجد أكثر من تلميذ بهذا الاسم في الفصل. أخبر أستاذك', 409)
      }
      const existing = matches[0]
      if (existing && !existing.auth_email) return legacy()

      // المستوى ضروري للوحة الصدارة، فنطلبه مرّة واحدة إن كان ناقصاً
      if (!existing?.grade_level && !gradeLevel) {
        await releaseAttempt(networkKey, NETWORK_LIMIT.max, false)
        return NextResponse.json({ needsGrade: true, isNew: !existing })
      }

      if (existing) {
        if (!existing.grade_level) {
          const { error: gradeErr } = await admin
            .from('users').update({ grade_level: gradeLevel }).eq('id', existing.id)
          if (gradeErr) throw gradeErr
        }
        user = existing
      } else {
        user = await createStudentAccount({ name, classId: cls.id, gradeLevel })
      }
    } else {
      // ---------- الأستاذ: الاسم + رقم سرّي من 4 أرقام ----------
      const pin = text(body.pin)
      if (!/^\d{4}$/.test(pin)) return fail('الرقم السرّي يجب أن يكون 4 أرقام فقط', 400)

      const { data: matches, error } = await admin
        .from('users')
        .select('id, auth_email, pin_hash')
        .eq('role', 'teacher')
        .ilike('name', name)
      if (error) throw error

      const withPin = matches.filter((m) => m.pin_hash && m.auth_email)
      if (withPin.length > 1) {
        return fail('يوجد أكثر من حساب بهذا الاسم. تواصل مع إدارة المنصة', 409)
      }

      if (withPin.length === 1) {
        const account = withPin[0]
        const accountKey = `user:${account.id}`
        const wait = await beginAttempt(accountKey, ACCOUNT_LIMIT)
        if (wait > 0) return tooMany(wait)
        if (!(await bcrypt.compare(pin, account.pin_hash))) {
          return fail('هذا الاسم مسجَّل مسبقاً، والرقم السرّي غير صحيح', 401)
        }
        await releaseAttempt(accountKey, ACCOUNT_LIMIT.max, true)
        user = account
      } else if (matches.length > 0) {
        return legacy()
      } else {
        // دور الأستاذ يُمنح من الإدارة فقط (private.grant_teacher في القاعدة)
        return fail('لا يوجد حساب أستاذ بهذا الاسم. حسابات الأساتذة تُنشئها إدارة المنصة', 403)
      }
    }

    if (!user) return fail('تعذّر إنشاء الحساب، حاول مجدداً بعد لحظات', 500)

    // ---------- بناء جلسة حقيقية عبر رابط سحري يُستهلَك فوراً هنا ----------
    // البريد يُؤخذ من نظام المصادقة حسب المعرّف، لا من users.auth_email:
    // المستخدم قد يعدّل ذلك الحقل في سجله ليدخل بحساب غيره
    const { data: authUser, error: authErr } = await admin.auth.admin.getUserById(user.id)
    if (authErr || !authUser.user?.email) return tryLater()

    const { data: link, error: linkErr } = await admin.auth.admin.generateLink({
      type: 'magiclink',
      email: authUser.user.email,
    })
    if (linkErr || !link.properties?.hashed_token) return tryLater()

    // عميل جديد لكل طلب حتى لا تختلط جلسات المستخدمين على الخادم
    const anon = createClient(supabaseUrl, anonKey, noSession)
    const { data: verified, error: verifyErr } = await anon.auth.verifyOtp({
      token_hash: link.properties.hashed_token,
      type: 'magiclink',
    })
    if (verifyErr || !verified.session) return tryLater()

    await releaseAttempt(networkKey, NETWORK_LIMIT.max, false)
    return NextResponse.json({
      access_token: verified.session.access_token,
      refresh_token: verified.session.refresh_token,
    })
  } catch (e) {
    console.error('login failed:', e)
    return fail('حدث خطأ غير متوقع، حاول مجدداً', 500)
  }
}

// لا نخزّن عنوان الشبكة نفسه، بل بصمة منه
function hashNetwork(req: Request): string {
  const ip =
    req.headers.get('x-real-ip') ||
    req.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    'unknown'
  return createHmac('sha256', serviceKey).update(ip).digest('hex')
}

// يُرجع 0 إن كانت المحاولة مسموحة، وإلا ثواني الانتظار.
// عند تعذّر الفحص يرفض الدخول بدل السماح بمحاولات بلا حدّ.
async function beginAttempt(
  key: string,
  limit: { max: number; window: number; lock: number }
): Promise<number> {
  const { data, error } = await admin.rpc('login_attempt_begin', {
    p_key: key,
    p_max: limit.max,
    p_window_seconds: limit.window,
    p_lock_seconds: limit.lock,
  })
  if (error) throw error
  return data as number
}

async function releaseAttempt(key: string, max: number, reset: boolean) {
  const { error } = await admin.rpc('login_attempt_release', {
    p_key: key,
    p_max: max,
    p_reset: reset,
  })
  if (error) console.error('login_attempt_release failed:', error)
}

// إنشاء حساب تلميذ: مصادقة (بريد داخلي عشوائي لا يظهر لأحد) + صفّ في users
async function createStudentAccount(opts: {
  name: string
  classId: number | string
  gradeLevel: string | null
}): Promise<UserRow | null> {
  const email = `s_${randomUUID()}@arabiyati.internal`

  const { data: created, error: createErr } = await admin.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { name: opts.name, role: 'student' },
  })
  if (createErr || !created.user) return null

  const { error: insertErr } = await admin.from('users').insert({
    id: created.user.id,
    name: opts.name,
    role: 'student',
    class_id: opts.classId,
    grade_level: opts.gradeLevel,
    auth_email: email,
  })

  if (insertErr) {
    console.error('profile insert failed:', insertErr)
    // تراجع كامل: لا يجوز ترك حساب مصادقة بلا صفّ مستخدم مطابق
    await admin.auth.admin.deleteUser(created.user.id)
    return null
  }

  return { id: created.user.id, auth_email: email }
}
