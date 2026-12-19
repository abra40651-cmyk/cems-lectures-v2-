import { getStore } from '@netlify/blobs';

const PROJECT = 'cems-lectures';
const OWNER_EMAIL = 'abra40651@gmail.com';
const MODEL = 'gemini-3.5-flash-lite';
const MAX_PDF_SIZE = 15 * 1024 * 1024;
const store = getStore('cems-lecture-files');

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const fail = (message, status = 400) => json({ error: message }, status);

function decodeJwt(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(part, 'base64').toString('utf8'));
  } catch { return null; }
}
function value(fields, name) {
  const v = fields?.[name];
  if (!v) return '';
  return v.stringValue ?? v.integerValue ?? v.booleanValue ?? '';
}
async function firestoreDocument(path, token) {
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${path}`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const error = new Error(res.status === 404 ? 'المحاضرة غير موجودة' : 'تعذر التحقق من بيانات المحاضرة والحساب');
    error.status = res.status === 403 ? 403 : res.status === 404 ? 404 : 401;
    throw error;
  }
  return res.json();
}
async function authenticate(request) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw Object.assign(new Error('سجّل الدخول أولاً'), { status: 401 });
  const claims = decodeJwt(token);
  if (!claims?.sub || claims.aud !== PROJECT || claims.exp * 1000 < Date.now()) {
    throw Object.assign(new Error('جلسة الدخول غير صالحة. سجّل الدخول من جديد.'), { status: 401 });
  }
  const doc = await firestoreDocument(`cems_v2_users/${encodeURIComponent(claims.sub)}`, token);
  const f = doc.fields || {};
  const user = {
    uid: claims.sub,
    email: String(value(f, 'email') || claims.email || '').toLowerCase(),
    role: value(f, 'role') || 'student',
    departmentId: value(f, 'departmentId'),
    year: String(value(f, 'year') || ''),
    status: String(value(f, 'status') || 'active')
  };
  user.owner = user.email === OWNER_EMAIL || user.role === 'owner';
  if (user.status === 'disabled') throw Object.assign(new Error('هذا الحساب معطّل.'), { status: 403 });
  if (!user.owner && claims.email_verified !== true) {
    throw Object.assign(new Error('أكد بريدك الإلكتروني أولاً ثم سجّل الدخول من جديد.'), { status: 403 });
  }
  if (!user.owner && user.role !== 'student') {
    throw Object.assign(new Error('ميزة الشرح والتلخيص متاحة للطلاب فقط حالياً.'), { status: 403 });
  }
  return { user, token };
}
function makePrompt(mode, title, description) {
  const context = `عنوان المحاضرة: ${title || 'محاضرة دراسية'}\nوصف المحاضرة: ${description || 'لا يوجد'}`;
  if (mode === 'explain') return `أنت مساعد تعليمي جامعي تشرح باللغة العربية الواضحة القريبة من الطالب السوداني. اشرح محتوى ملف PDF المرفق شرحاً منظماً ومفهوماً، مع توضيح المصطلحات والقوانين والخطوات والأمثلة المهمة. استخدم عناوين ونقاط، ولا تخترع معلومات غير موجودة في الملف. إذا كان جزء غير مقروء فاذكر ذلك بوضوح. لا تكتفِ بملخص قصير.\n${context}`;
  return `أنت مساعد تعليمي جامعي. لخّص ملف PDF المرفق باللغة العربية الواضحة القريبة من الطالب السوداني. استخرج الأفكار الأساسية والتعريفات والقوانين والخطوات المهمة، ونظّمها بعناوين ونقاط، واختم بأهم ما ينبغي مراجعته. لا تضف معلومات غير موجودة في الملف، واذكر إذا كان جزء غير مقروء.\n${context}`;
}

export default async (request) => {
  if (request.method !== 'POST') return fail('طريقة الطلب غير مدعومة', 405);
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return fail('مفتاح الذكاء الاصطناعي غير مضبوط في إعدادات الاستضافة.', 503);

    const { user, token } = await authenticate(request);
    const body = await request.json();
    const lectureId = String(body.lectureId || '').trim();
    const mode = String(body.mode || '');
    if (mode === 'chat') {
      const question = String(body.question || '').trim();
      if (!question || question.length > 5000) return fail('اكتب سؤالاً دراسياً لا يتجاوز 5000 حرف.');
      const day = new Date().toISOString().slice(0, 10);
      const usageKey = `_ai_usage/${user.uid}/${day}`;
      const used = Number(await store.get(usageKey, { type: 'text' }) || 0);
      if (used >= 10) return fail('وصلت للحد اليومي: 10 عمليات ذكاء اصطناعي. حاول بكرة.', 429);
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `أنت مساعد دراسي جامعي عام. أجب باللغة العربية الواضحة القريبة من الطالب السوداني، واشرح خطوة بخطوة عند الحاجة، ووضح القوانين والأمثلة. إذا كان السؤال خارج الدراسة فأجب باختصار ووضوح. لا تخترع حقائق، وإذا لم تكن متأكداً فقل ذلك. سؤال الطالب: ${question}` }] }],
          generationConfig: { maxOutputTokens: 2500 }
        })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) return fail(result?.error?.message || 'تعذر الاتصال بخدمة الذكاء الاصطناعي.', response.status === 429 ? 429 : 502);
      const answer = (result.candidates || []).flatMap(c => c.content?.parts || []).map(p => p.text || '').join('\\n').trim();
      if (!answer) return fail('ما قدرنا نجهز إجابة. جرّب مرة تانية.', 502);
      await store.set(usageKey, String(used + 1));
      return json({ answer, remaining: Math.max(0, 9 - used) });
    }
    if (!lectureId || lectureId.length > 150 || !['explain', 'summarize'].includes(mode)) {
      return fail('بيانات الطلب غير مكتملة أو غير صحيحة.');
    }

    const lectureDoc = await firestoreDocument(`cems_v2_lectures/${encodeURIComponent(lectureId)}`, token);
    const lf = lectureDoc.fields || {};
    const lecture = {
      title: String(value(lf, 'title') || ''),
      description: String(value(lf, 'description') || ''),
      fileName: String(value(lf, 'fileName') || ''),
      storagePath: String(value(lf, 'storagePath') || ''),
      departmentId: String(value(lf, 'departmentId') || ''),
      year: String(value(lf, 'year') || ''),
      subjectId: String(value(lf, 'subjectId') || '')
    };

    if (!user.owner && (lecture.departmentId !== user.departmentId || lecture.year !== user.year)) {
      return fail('المحاضرة دي ما تابعة لتخصصك وسنتك.', 403);
    }
    if (!lecture.storagePath.startsWith('lectures/')) {
      return fail('الشرح والتلخيص متاحان حالياً لملفات PDF المرفوعة على مساحة المحاضرات الجديدة فقط.', 415);
    }
    if (!lecture.fileName.toLowerCase().endsWith('.pdf')) {
      return fail('الشرح والتلخيص متاحان لملفات PDF فقط.', 415);
    }

    const meta = await store.get(`_meta/${encodeURIComponent(lecture.storagePath)}`, { type: 'json' });
    if (!meta || meta.departmentId !== lecture.departmentId ||
        String(meta.year) !== lecture.year || meta.lectureId !== lectureId ||
        meta.subjectId !== lecture.subjectId) {
      return fail('تعذر التحقق من ملف المحاضرة. اطلب من الليدر إعادة رفعه.', 404);
    }
    if (!Number.isSafeInteger(meta.size) || meta.size < 1 || meta.size > MAX_PDF_SIZE) {
      return fail('حجم ملف PDF يتجاوز الحد المتاح للشرح والتلخيص (15 ميجابايت).', 413);
    }
    const blob = await store.get(lecture.storagePath, { type: 'arrayBuffer' });
    if (!blob) return fail('ملف المحاضرة غير موجود في التخزين.', 404);
    const pdf = Buffer.from(blob);
    if (pdf.subarray(0, 5).toString() !== '%PDF-') return fail('الملف المرفوع ليس ملف PDF صالحاً.', 415);

    const day = new Date().toISOString().slice(0, 10);
    const usageKey = `_ai_usage/${user.uid}/${day}`;
    const used = Number(await store.get(usageKey, { type: 'text' }) || 0);
    if (used >= 10) return fail('وصلت للحد اليومي: 10 عمليات شرح أو تلخيص. حاول بكرة.', 429);
    const prompt = makePrompt(mode, lecture.title, lecture.description);
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [
          { inlineData: { mimeType: 'application/pdf', data: pdf.toString('base64') } },
          { text: prompt }
        ] }],
        generationConfig: { temperature: 0.25, maxOutputTokens: 5000 }
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = result?.error?.message || 'تعذر الاتصال بخدمة الذكاء الاصطناعي.';
      return fail(message, response.status === 429 ? 429 : 502);
    }
    const answer = (result.candidates || []).flatMap(c => c.content?.parts || [])
      .map(p => p.text || '').join('\n').trim();
    if (!answer) return fail('ما قدرنا نستخرج شرحاً من الملف. جرّب مرة تانية أو راجع جودة ملف PDF.', 502);
    await store.set(usageKey, String(used + 1));
    return json({ answer, remaining: Math.max(0, 9 - used) });
  } catch (error) {
    return fail(error.message || 'حدث خطأ غير متوقع.', error.status || 500);
  }
};
