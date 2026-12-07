// ═══════════════════════════════════════════════════════════
// LEAD — «درخواست تماس با مشاور»
// وقتی بات اطلاعات را ندارد (شهریه، ظرفیت، ...) کاربر به‌جای تماس خودش، شماره می‌گذارد و مرکز
// هدایت تحصیلی تماس می‌گیرد. ذخیره: Redis (لیست leads، ۱۰۰۰ مورد آخر) · مشاهده: GET /api/admin
// اختیاری: LEAD_WEBHOOK_URL → هر درخواست به‌صورت JSON به آن آدرس POST می‌شود (مثلاً بات بله/ایتا/تلگرام)
// ═══════════════════════════════════════════════════════════
const crypto = require('crypto');
const { kv, ipHash, originAllowed, rateLimited, baseHeaders } = require('../lib/common');
const { digits } = require('../lib/learn');
const { currentUser } = require('./auth');

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001F<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function normPhone(p) {
  const d = digits(String(p || '')).replace(/[\s\-()]/g, '').replace(/^\+98|^0098/, '0');
  if (/^09\d{9}$/.test(d)) return d;          // موبایل
  if (/^0[1-8]\d{9}$/.test(d)) return d;      // ثابت با کد شهر
  if (/^9\d{9}$/.test(d)) return '0' + d;
  return null;
}

function isSafeWebhookUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    const prod = process.env.NODE_ENV === 'production';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && !prod)) return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h === 'metadata.google.internal' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (prod && /^(127\.|::1$)/i.test(h)) return false;
    if (/^(10\.|192\.168\.|169\.254\.|0\.|fc|fd|fe80)/i.test(h)) return false;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
    return true;
  } catch { return false; }
}

module.exports = async (req, res) => {
  baseHeaders(res);
  if (req.method !== 'POST') return res.status(405).end();
  if (!originAllowed(req)) return res.status(403).json({ error: 'forbidden' });
  if (await rateLimited(req, 'lead', 2, 5)) return res.status(429).json({ error: 'rate_limited', message: 'درخواست شما قبلاً ثبت شده است.' });
  const hook = process.env.LEAD_WEBHOOK_URL;
  const safeHook = hook && isSafeWebhookUrl(hook) ? hook : '';
  // بدون Redis یا webhook معتبر، درخواست فقط در حافظهٔ همین instance می‌ماند و گم می‌شود → قبول نکن
  if (!kv.remote && !safeHook && !require('../config').leadAllowMemory) {
    return res.status(503).json({ error: 'lead_unavailable', message: 'ثبت درخواست تماس فعلاً فعال نیست؛ لطفاً با ۰۳۱-۳۵۳۵۴۰۴۹ تماس بگیرید.' });
  }
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  const phone = normPhone(b.phone);
  if (!phone) return res.status(400).json({ error: 'bad_phone', message: 'شمارهٔ تماس معتبر نیست.' });
  if (b.consent !== true) return res.status(400).json({ error: 'no_consent', message: 'برای ثبت، رضایت تماس لازم است.' });
  // کاربر واردشده → ثبت با نام حساب؛ در غیر این صورت تیکت «کاربر مهمان» است
  const acct = await currentUser(req).catch(() => null);
  const lead = {
    id: crypto.randomUUID().slice(0, 8),
    at: new Date().toISOString(),
    userType: acct ? 'registered' : 'guest',
    userLabel: acct ? 'کاربر ثبت‌نام‌شده' : 'کاربر مهمان',
    accountUsername: acct ? acct.username : '',
    accountEmail: acct ? acct.email : '',
    name: clean(b.name, 60) || (acct ? acct.username : ''),
    phone,
    major: clean(b.major, 80),
    question: clean(b.question, 300),   // آخرین سؤالی که بات جوابش را نداشت
    lang: clean(b.lang, 4),
    ip: ipHash(req),
  };
  const r = await kv.exec([['LPUSH', 'leads', JSON.stringify(lead)], ['LTRIM', 'leads', 0, 999], ['HINCRBY', 'stats', 'leads', 1]]);
  let hooked = false;
  if (safeHook) {
    try {
      const payload = JSON.stringify({ type: 'lead', ...lead, ip: undefined });
      const headers = { 'Content-Type': 'application/json' };
      const hookSecret = process.env.LEAD_WEBHOOK_SECRET || process.env.CHAT_SIGNING_SECRET;
      if (hookSecret) {
        headers['X-Nooka-Signature'] = 'sha256=' + crypto.createHmac('sha256', hookSecret).update(payload).digest('hex');
      }
      const hr = await fetch(safeHook, { method: 'POST', headers, body: payload, signal: AbortSignal.timeout(3000) });
      hooked = hr.ok;
    } catch (e) { console.warn('lead webhook failed', e && e.message); }
  }
  // حداقل یکی از دو مقصد ماندگار باید موفق شده باشد
  if (!((r && kv.remote) || hooked || (r && require('../config').leadAllowMemory))) {
    return res.status(503).json({ error: 'store_unavailable', message: 'ثبت درخواست ممکن نشد؛ لطفاً با ۰۳۱-۳۵۳۵۴۰۴۹ تماس بگیرید.' });
  }
  return res.status(200).json({ ok: true, id: lead.id, message: 'درخواست شما ثبت شد؛ همکاران مرکز هدایت تحصیلی با شما تماس می‌گیرند.' });
};
