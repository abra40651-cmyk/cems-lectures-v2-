
import { getStore } from '@netlify/blobs';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const PROJECT = 'cems-lectures';
const OWNER_EMAIL = 'abra40651@gmail.com';
const CHUNK_SIZE = 3 * 1024 * 1024;
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const store = getStore('cems-lecture-files');

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  }
});

const bad = (message, status = 400) => json({ error: message }, status);

function adminApp() {
  if (getApps().length) return getApps()[0];
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw Object.assign(new Error('إعداد الخادم غير مكتمل: FIREBASE_SERVICE_ACCOUNT_JSON'), { status: 503 });
  const serviceAccount = JSON.parse(raw);
  if (serviceAccount.project_id !== PROJECT) throw Object.assign(new Error('حساب خدمة Firebase لا يطابق المشروع.'), { status: 503 });
  return initializeApp({ credential: cert(serviceAccount), projectId: PROJECT });
}

async function authenticate(request) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) throw Object.assign(new Error('سجّل الدخول أولاً'), { status: 401 });
  let claims;
  try { claims = await getAuth(adminApp()).verifyIdToken(token); }
  catch (error) {
    console.error('CEMS lecture-files token verification failed:', error?.code || 'unknown');
    throw Object.assign(new Error('تعذر التحقق من جلسة الدخول (' + (error?.code || 'unknown') + ').'), { status: 401 });
  }

  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/cems_v2_users/${encodeURIComponent(claims.uid)}`;
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw Object.assign(new Error('تعذر التحقق من صلاحيات الحساب في Firestore'), { status: response.status === 403 ? 403 : 401 });
  const doc = await response.json();
  const f = doc.fields || {};
  const user = {
    uid: claims.uid,
    email: String(claims.email || '').toLowerCase(),
    role: f.role?.stringValue || 'student',
    status: f.status?.stringValue || 'active',
    departmentId: f.departmentId?.stringValue || '',
    year: f.year?.stringValue || '',
    emailVerified: claims.email_verified === true
  };
  user.owner = user.email === OWNER_EMAIL;
  if (!user.owner && !user.emailVerified) throw Object.assign(new Error('أكد بريدك الإلكتروني أولاً.'), { status: 403 });
  if (user.status === 'disabled') throw Object.assign(new Error('هذا الحساب معطّل.'), { status: 403 });
  return user;
}

async function checkScope(user, meta, write = false) {
  const manager = user.owner || user.role === 'admin';
  if (manager) return true;
  if (write) throw Object.assign(new Error('رفع وتعديل المحاضرات متاح للإدارة والمالك فقط.'), { status: 403 });

  if (user.role === 'student' &&
      user.departmentId === meta.departmentId &&
      String(user.year) === String(meta.year)) return true;

  if (user.role === 'doctor' && meta.subjectId) {
    const id = user.uid + '_' + meta.subjectId;
    const assignment = await getFirestore(adminApp()).collection('cems_v2_doctorAssignments').doc(id).get();
    if (assignment.exists) {
      const a = assignment.data();
      if (a.active === true && a.doctorUid === user.uid &&
          a.departmentId === meta.departmentId &&
          String(a.year) === String(meta.year) &&
          a.subjectId === meta.subjectId) return true;
    }
  }
  throw Object.assign(new Error('ما عندك صلاحية للوصول لملفات المادة دي.'), { status: 403 });
}

function safeName(name) {
  return String(name || 'lecture.bin')
    .replace(/[\\/#?%:*<>|"\x00-\x1f]/g, '_')
    .slice(0, 150);
}

export default async (request) => {
  try {
    const url = new URL(request.url);
    const op = url.searchParams.get('op');

    if (op === 'download' && request.method === 'GET') {
      const ticket = url.searchParams.get('ticket') || '';
      if (!/^[a-f0-9-]{36}$/i.test(ticket)) return bad('رابط التنزيل غير صالح', 400);
      const ticketData = await store.get(`_download_tickets/${ticket}`, { type: 'json' });
      if (!ticketData || ticketData.expiresAt < Date.now()) {
        return bad('انتهت صلاحية رابط التنزيل. اضغط تنزيل مرة أخرى.', 410);
      }
      const meta = await store.get(`_meta/${encodeURIComponent(ticketData.key)}`, { type: 'json' });
      if (!meta) return bad('بيانات الملف غير موجودة', 404);
      const blob = await store.get(ticketData.key, { type: 'blob' });
      if (!blob) return bad('الملف غير موجود في التخزين', 404);
      return new Response(blob.stream(), {
        status: 200,
        headers: {
          'content-type': meta.contentType || 'application/octet-stream',
          'content-length': String(meta.size),
          'content-disposition': `attachment; filename="lecture"; filename*=UTF-8''${encodeURIComponent(meta.fileName)}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff'
        }
      });
    }


    const user = await authenticate(request);

    if (op === 'ticket' && request.method === 'POST') {
      const body = await request.json();
      const key = String(body.key || '');
      if (!key.startsWith('lectures/')) return bad('مسار الملف غير صحيح', 400);
      const meta = await store.get(`_meta/${encodeURIComponent(key)}`, { type: 'json' });
      if (!meta) return bad('الملف غير موجود', 404);
      await checkScope(user, meta, false);
      const ticket = crypto.randomUUID();
      await store.set(`_download_tickets/${ticket}`, JSON.stringify({
        key,
        uid: user.uid,
        expiresAt: Date.now() + 10 * 60 * 1000
      }));
      return json({ ticket });
    }

    if (op === 'start' && request.method === 'POST') {
      const body = await request.json();

      const meta = {
        uid: user.uid,
        departmentId: String(body.departmentId || ''),
        year: String(body.year || ''),
        subjectId: String(body.subjectId || ''),
        lectureId: String(body.lectureId || ''),
        fileName: safeName(body.fileName),
        contentType: String(body.contentType || 'application/octet-stream'),
        size: Number(body.size || 0),
        createdAt: Date.now()
      };

      await checkScope(user, meta, true);

      if (
        !meta.departmentId ||
        !meta.year ||
        !meta.subjectId ||
        !meta.lectureId ||
        !Number.isSafeInteger(meta.size) ||
        meta.size < 1 ||
        meta.size > MAX_FILE_SIZE
      ) {
        return bad('الملف غير صالح أو أكبر من الحد المسموح (20MB)');
      }

      const uploadId = crypto.randomUUID();
      meta.chunks = Math.ceil(meta.size / CHUNK_SIZE);

      await store.set(`_uploads/${uploadId}`, JSON.stringify(meta));

      return json({ uploadId, chunks: meta.chunks });
    }

    if (op === 'chunk' && request.method === 'POST') {
      const uploadId = request.headers.get('x-upload-id') || '';
      const index = Number(request.headers.get('x-chunk-index'));

      const raw = await store.get(`_uploads/${uploadId}`, { type: 'json' });

      if (!raw || raw.uid !== user.uid) {
        return bad('جلسة الرفع غير موجودة أو انتهت', 404);
      }

      await checkScope(user, raw, true);

      if (!Number.isInteger(index) || index < 0 || index >= raw.chunks) {
        return bad('رقم الجزء غير صحيح');
      }

      const bytes = new Uint8Array(await request.arrayBuffer());

      const expected = index === raw.chunks - 1
        ? raw.size - index * CHUNK_SIZE
        : CHUNK_SIZE;

      if (bytes.byteLength !== expected) {
        return bad('حجم جزء الملف غير صحيح');
      }

      await store.set(`_tmp/${uploadId}/${index}`, new Blob([bytes]));

      return json({ ok: true, index });
    }

    if (op === 'finish' && request.method === 'POST') {
      const { uploadId } = await request.json();

      const meta = await store.get(`_uploads/${uploadId}`, { type: 'json' });

      if (!meta || meta.uid !== user.uid) {
        return bad('جلسة الرفع غير موجودة أو انتهت', 404);
      }

      await checkScope(user, meta, true);

      const parts = [];
      let total = 0;

      for (let i = 0; i < meta.chunks; i++) {
        const part = await store.get(`_tmp/${uploadId}/${i}`, {
          type: 'arrayBuffer'
        });

        if (!part) {
          return bad(`جزء ${i + 1} من الملف لم يصل`);
        }

        const bytes = new Uint8Array(part);
        parts.push(bytes);
        total += bytes.byteLength;
      }

      if (total !== meta.size) {
        return bad('حجم الملف النهائي غير مطابق');
      }

      const merged = new Uint8Array(total);
      let offset = 0;

      for (const part of parts) {
        merged.set(part, offset);
        offset += part.byteLength;
      }

      const key = `lectures/${meta.departmentId}/${meta.year}/${meta.subjectId}/${meta.lectureId}/${meta.fileName}`;

      await store.set(key, new Blob([merged], {
        type: meta.contentType
      }));

      await store.set(`_meta/${encodeURIComponent(key)}`, JSON.stringify({
        departmentId: meta.departmentId,
        year: meta.year,
        subjectId: meta.subjectId,
        lectureId: meta.lectureId,
        fileName: meta.fileName,
        contentType: meta.contentType,
        size: meta.size,
        uploadedBy: user.uid
      }));

      for (let i = 0; i < meta.chunks; i++) {
        await store.delete(`_tmp/${uploadId}/${i}`);
      }

      await store.delete(`_uploads/${uploadId}`);

      return json({ ok: true, key });
    }

    if ((op === 'abort' || op === 'delete') && request.method === 'POST') {
      const body = await request.json();

      if (op === 'abort') {
        const meta = await store.get(`_uploads/${body.uploadId}`, {
          type: 'json'
        });

        if (meta && meta.uid === user.uid) {
          for (let i = 0; i < meta.chunks; i++) {
            await store.delete(`_tmp/${body.uploadId}/${i}`);
          }

          await store.delete(`_uploads/${body.uploadId}`);
        }

        return json({ ok: true });
      }

      const key = String(body.key || '');

      const meta = await store.get(`_meta/${encodeURIComponent(key)}`, {
        type: 'json'
      });

      if (!meta) return json({ ok: true });

      await checkScope(user, meta, true);

      await store.delete(key);
      await store.delete(`_meta/${encodeURIComponent(key)}`);

      return json({ ok: true });
    }

    if (op === 'ticket' && request.method === 'POST') {
      const body = await request.json();
      const key = String(body.key || '');
      if (!key.startsWith('lectures/')) return bad('مسار الملف غير صحيح', 400);
      const meta = await store.get(`_meta/${encodeURIComponent(key)}`, { type: 'json' });
      if (!meta) return bad('الملف غير موجود', 404);
      await checkScope(user, meta, false);
      const ticket = crypto.randomUUID();
      await store.set(`_download_tickets/${ticket}`, JSON.stringify({ key, expiresAt: Date.now() + 60000 }));
      return json({ ticket });
    }

    if (op === 'get' && request.method === 'GET') {
      const key = url.searchParams.get('key') || '';

      if (!key.startsWith('lectures/')) {
        return bad('مسار الملف غير صحيح', 400);
      }

      const meta = await store.get(`_meta/${encodeURIComponent(key)}`, {
        type: 'json'
      });

      if (!meta) return bad('الملف غير موجود', 404);

      await checkScope(user, meta, false);

      const blob = await store.get(key, { type: 'blob' });

      if (!blob) return bad('الملف غير موجود', 404);

      return new Response(blob.stream(), {
        status: 200,
        headers: {
          'content-type': meta.contentType || 'application/octet-stream',
          'content-length': String(meta.size),
          'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(meta.fileName)}`,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff'
        }
      });
    }

    return bad('العملية غير مدعومة', 404);
  } catch (error) {
    return bad(error.message || 'حدث خطأ غير متوقع', error.status || 500);
  }
};
