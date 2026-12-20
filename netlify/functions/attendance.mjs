import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';

const PROJECT = 'cems-lectures';
const OWNER_EMAIL = 'abra40651@gmail.com';
const SESSION_COLLECTION = 'cems_v2_attendanceSessions';
const RECORD_COLLECTION = 'cems_v2_attendanceRecords';
const ASSIGNMENT_COLLECTION = 'cems_v2_doctorAssignments';
const TOKEN_TTL_MS = 5 * 60_000;

function adminApp() {
  const existing = getApps().find(app => app.name === '[DEFAULT]');
  if (existing) return existing;

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    throw Object.assign(new Error('متغير FIREBASE_SERVICE_ACCOUNT_JSON غير متاح في بيئة الدالة.'), {
      code: 'cems/admin-env-missing'
    });
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('قيمة FIREBASE_SERVICE_ACCOUNT_JSON ليست JSON صالحاً.'), {
      code: 'cems/admin-json-invalid'
    });
  }

  if (serviceAccount.project_id !== PROJECT) {
    throw Object.assign(new Error('حساب خدمة Firebase لا يطابق المشروع cems-lectures.'), {
      code: 'cems/admin-project-mismatch'
    });
  }
  if (!serviceAccount.client_email || !serviceAccount.private_key) {
    throw Object.assign(new Error('حساب الخدمة ناقص: client_email أو private_key غير موجود.'), {
      code: 'cems/admin-credentials-incomplete'
    });
  }

  serviceAccount.private_key = String(serviceAccount.private_key).replace(/\\n/g, '\n');
  try {
    return initializeApp({ credential: cert(serviceAccount), projectId: PROJECT });
  } catch (error) {
    console.error('CEMS attendance Firebase Admin initialization failed:', {
      name: error?.name || 'Error',
      code: error?.code || 'no-code',
      message: String(error?.message || '').slice(0, 300)
    });
    throw Object.assign(new Error('فشل تجهيز اتصال Firebase Admin. راجع متغير FIREBASE_SERVICE_ACCOUNT_JSON في إعدادات Netlify.'), {
      code: 'cems/admin-init-failed'
    });
  }
}
const db = () => getFirestore(adminApp());
const auth = () => getAuth(adminApp());
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
const fail = (message, status = 400) => json({ error: message }, status);
const sha = value => createHash('sha256').update(value).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const sameHash = (a, b) => {
  const x = Buffer.from(String(a || ''), 'hex');
  const y = Buffer.from(String(b || ''), 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};
function requireMethod(request) {
  if (request.method !== 'POST') throw Object.assign(new Error('طريقة الطلب غير مدعومة.'), { status: 405 });
}
async function signedIn(request) {
  const header = request.headers.get('authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '');
  if (!token) throw Object.assign(new Error('سجّل الدخول أولاً.'), { status: 401 });
  let firebaseAuth;
  try {
    firebaseAuth = auth();
  } catch (error) {
    console.error('CEMS attendance Firebase Admin setup failed before token verification:', {
      name: error?.name || 'Error',
      code: error?.code || 'no-code',
      message: String(error?.message || '').slice(0, 300)
    });
    throw Object.assign(new Error('خدمة الحضور غير مهيأة على الخادم. رمز الخطأ: ' + (error?.code || 'cems/admin-init-failed')), {
      status: 503
    });
  }

  let claims;
  try {
    claims = await firebaseAuth.verifyIdToken(token);
  } catch (error) {
    console.error('CEMS attendance ID token verification failed:', {
      name: error?.name || 'Error',
      code: error?.code || 'no-code',
      message: String(error?.message || '').slice(0, 300)
    });
    throw Object.assign(new Error('تعذر التحقق من جلسة الدخول (' + (error?.code || error?.name || 'unknown') + ').'), {
      status: 401
    });
  }
  const snap = await db().collection('cems_v2_users').doc(claims.uid).get();
  if (!snap.exists) throw Object.assign(new Error('ملف الحساب غير موجود.'), { status: 403 });
  const user = { ...snap.data(), uid: claims.uid, email: String(claims.email || '').toLowerCase(), emailVerified: claims.email_verified === true };
  user.owner = user.email === OWNER_EMAIL;
  if (!user.owner && !user.emailVerified) throw Object.assign(new Error('يجب تأكيد البريد الإلكتروني أولاً.'), { status: 403 });
  if (user.status === 'disabled') throw Object.assign(new Error('هذا الحساب معطّل.'), { status: 403 });
  return user;
}
function requireRole(user, roles) {
  if (!roles.includes(user.role)) throw Object.assign(new Error('ما عندك صلاحية لتنفيذ العملية دي.'), { status: 403 });
}
async function getAssignment(assignmentId, doctorUid) {
  const ref = db().collection(ASSIGNMENT_COLLECTION).doc(String(assignmentId || ''));
  const snap = await ref.get();
  if (!snap.exists) throw Object.assign(new Error('تعيين المادة غير موجود.'), { status: 404 });
  const a = snap.data();
  if (snap.id !== doctorUid + '_' + String(a.subjectId || '')) throw Object.assign(new Error('معرّف التعيين غير مطابق لبنية النظام.'), { status: 409 });
  if (a.active !== true || a.doctorUid !== doctorUid) throw Object.assign(new Error('المادة دي ما معينة لحساب الدكتور.'), { status: 403 });
  if (!a.departmentId || !['1', '2'].includes(String(a.year)) || !a.semesterId || !a.subjectId) {
    throw Object.assign(new Error('بيانات تعيين المادة غير مكتملة.'), { status: 409 });
  }
  const [dep, sem, subject] = await Promise.all([
    db().collection('cems_v2_departments').doc(a.departmentId).get(),
    db().collection('cems_v2_semesters').doc(a.semesterId).get(),
    db().collection('cems_v2_subjects').doc(a.subjectId).get()
  ]);
  if (!dep.exists || !sem.exists || !subject.exists) throw Object.assign(new Error('التخصص أو الفصل أو المادة غير موجود.'), { status: 409 });
  const sm = sem.data(), su = subject.data();
  if (sm.departmentId !== a.departmentId || String(sm.year) !== String(a.year) ||
      su.semesterId !== a.semesterId || su.departmentId !== a.departmentId || String(su.year) !== String(a.year)) {
    throw Object.assign(new Error('بيانات التعيين لا تطابق بيانات المادة المسجلة.'), { status: 409 });
  }
  return { ...a, id: snap.id, subjectName: su.name || '', departmentName: dep.data().name || '', semesterName: sm.name || '' };
}
async function handleStart(user, body) {
  requireRole(user, ['doctor']);
  const assignment = await getAssignment(body.assignmentId, user.uid);
  const now = Date.now(), token = newToken();
  const ref = db().collection(SESSION_COLLECTION).doc();
  await ref.create({
    doctorUid: user.uid, doctorName: String(user.name || ''), assignmentId: assignment.id,
    departmentId: assignment.departmentId, departmentName: assignment.departmentName,
    year: String(assignment.year), semesterId: assignment.semesterId,
    semesterName: assignment.semesterName, subjectId: assignment.subjectId,
    subjectName: assignment.subjectName, status: 'active', tokenHash: sha(token),
    tokenExpiresAt: Timestamp.fromMillis(now + TOKEN_TTL_MS),
    startedAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp()
  });
  return json({ sessionId: ref.id, qr: { sessionId: ref.id, token }, tokenExpiresAt: now + TOKEN_TTL_MS });
}
async function handleRotate(user, body) {
  requireRole(user, ['doctor']);
  const ref = db().collection(SESSION_COLLECTION).doc(String(body.sessionId || ''));
  const token = newToken(), now = Date.now();
  await db().runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('جلسة الحضور غير موجودة.'), { status: 404 });
    const s = snap.data();
    if (s.doctorUid !== user.uid || s.status !== 'active') throw Object.assign(new Error('الجلسة غير نشطة أو لا تخص حسابك.'), { status: 403 });
    const assignmentRef = db().collection(ASSIGNMENT_COLLECTION).doc(String(s.assignmentId));
    const assignmentSnap = await tx.get(assignmentRef);
    if (!assignmentSnap.exists || assignmentSnap.data().active !== true || assignmentSnap.data().doctorUid !== user.uid ||
        assignmentSnap.data().departmentId !== s.departmentId || String(assignmentSnap.data().year) !== String(s.year) ||
        assignmentSnap.data().semesterId !== s.semesterId || assignmentSnap.data().subjectId !== s.subjectId) {
      throw Object.assign(new Error('تم إيقاف تعيين المادة. أنهِ الجلسة وراجع الإدارة.'), { status: 403 });
    }
    tx.update(ref, { tokenHash: sha(token), tokenExpiresAt: Timestamp.fromMillis(now + TOKEN_TTL_MS) });
  });
  const snap = await ref.get();
  return json({ qr: { sessionId: ref.id, token }, tokenExpiresAt: snap.data().tokenExpiresAt.toMillis() });
}
async function sendAttendanceEmail(sessionId) {
  const endpoint = String(process.env.CEMS_ATTENDANCE_REPORT_URL || '').trim();
  const requestSecret = String(process.env.CEMS_ATTENDANCE_REPORT_SECRET || '');
  if (!endpoint || !requestSecret) throw new Error('إعداد إرسال تقارير الحضور غير مكتمل في Netlify.');
  const sessionSnap = await db().collection(SESSION_COLLECTION).doc(sessionId).get();
  if (!sessionSnap.exists) throw new Error('جلسة الحضور غير موجودة عند تجهيز التقرير.');
  const session = sessionSnap.data();
  const recordsSnap = await db().collection(RECORD_COLLECTION).where('sessionId', '==', sessionId).get();
  const names = recordsSnap.docs.map(doc => String(doc.data().name || 'الاسم غير متوفر').trim()).sort((a, b) => a.localeCompare(b, 'ar'));
  const started = session.startedAt?.toDate?.() || session.createdAt?.toDate?.() || null;
  const ended = session.endedAt?.toDate?.() || new Date();
  const report = [
    'تقرير حضور وغياب - CEMS',
    'المادة: ' + String(session.subjectName || 'غير محددة'),
    'التخصص: ' + String(session.departmentName || 'غير محدد'),
    'السنة: ' + String(session.year || ''),
    'الفصل: ' + String(session.semesterName || ''),
    'الدكتور: ' + String(session.doctorName || ''),
    'بداية الجلسة: ' + (started ? started.toLocaleString('ar-EG', { timeZone: 'Africa/Khartoum' }) : 'غير متوفر'),
    'نهاية الجلسة: ' + ended.toLocaleString('ar-EG', { timeZone: 'Africa/Khartoum' }),
    'عدد الحاضرين: ' + names.length,
    '',
    'أسماء الحاضرين:',
    ...(names.length ? names.map((name, index) => (index + 1) + '. ' + name) : ['لا يوجد حضور مسجل.'])
  ].join('\n');
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      secret: requestSecret,
      subject: 'تقرير حضور - ' + String(session.subjectName || 'CEMS'),
      report
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success !== true) throw new Error(String(result.error || 'تعذر إرسال تقرير الحضور بالبريد.'));
}
async function handleEnd(user, body) {
  requireRole(user, ['doctor']);
  const sessionId = String(body.sessionId || '');
  if (!sessionId || sessionId.length > 150) return fail('رقم الجلسة غير صالح.');
  const ref = db().collection(SESSION_COLLECTION).doc(sessionId);
  const shouldSend = await db().runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw Object.assign(new Error('جلسة الحضور غير موجودة.'), { status: 404 });
    const session = snap.data();
    if (session.doctorUid !== user.uid) throw Object.assign(new Error('الجلسة لا تخص حسابك.'), { status: 403 });
    if (session.status !== 'ended') {
      tx.update(ref, { status: 'ended', endedAt: FieldValue.serverTimestamp(), tokenHash: FieldValue.delete(), tokenExpiresAt: FieldValue.delete(), reportEmailStatus: 'sending' });
      return true;
    }
    if (session.reportEmailStatus === 'sent' || session.reportEmailStatus === 'sending') return false;
    tx.update(ref, { reportEmailStatus: 'sending' });
    return true;
  });
  if (!shouldSend) return json({ ok: true, emailSent: true, alreadyProcessed: true });
  try {
    await sendAttendanceEmail(sessionId);
    await ref.update({ reportEmailStatus: 'sent', reportEmailSentAt: FieldValue.serverTimestamp(), reportEmailError: FieldValue.delete() });
    return json({ ok: true, emailSent: true });
  } catch (error) {
    await ref.update({ reportEmailStatus: 'failed', reportEmailError: String(error?.message || 'Email delivery failed').slice(0, 300) });
    return json({ ok: true, emailSent: false, emailError: String(error?.message || 'تعذر إرسال التقرير بالبريد.') });
  }
}
async function handleDelete(user, body) {
  requireRole(user, ['owner', 'admin', 'doctor']);
  const sessionId = String(body.sessionId || '');
  if (!sessionId || sessionId.length > 150) return fail('رقم الجلسة غير صالح.');
  const sessionRef = db().collection(SESSION_COLLECTION).doc(sessionId);
  const sessionSnap = await sessionRef.get();
  if (!sessionSnap.exists) throw Object.assign(new Error('الجلسة غير موجودة.'), { status: 404 });
  if (user.role === 'doctor' && sessionSnap.data().doctorUid !== user.uid) throw Object.assign(new Error('الجلسة لا تخص حسابك.'), { status: 403 });
  const recordsSnap = await db().collection(RECORD_COLLECTION).where('sessionId', '==', sessionId).get();
  for (let i = 0; i < recordsSnap.docs.length; i += 450) {
    const batch = db().batch();
    recordsSnap.docs.slice(i, i + 450).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
  await sessionRef.delete();
  return json({ ok: true, deletedRecords: recordsSnap.size });
}
async function handleDeleteGroup(user, body) {
  if (!user.owner && user.role !== 'admin' && user.role !== 'doctor') {
    throw Object.assign(new Error('ما عندك صلاحية لحذف مجموعة الجلسات.'), { status: 403 });
  }
  const subjectId = String(body.subjectId || ''), doctorUid = String(body.doctorUid || '');
  const departmentId = String(body.departmentId || ''), year = String(body.year || ''), semesterId = String(body.semesterId || '');
  if (!subjectId || !doctorUid || !departmentId || !['1','2'].includes(year) || !semesterId) return fail('بيانات مجموعة الجلسات غير مكتملة.');
  if (user.role === 'doctor' && doctorUid !== user.uid) throw Object.assign(new Error('يمكنك حذف جلساتك أنت فقط.'), { status: 403 });
  const allSessions = await db().collection(SESSION_COLLECTION).get();
  const matching = allSessions.docs.filter(doc => {
    const x = doc.data();
    return x.subjectId === subjectId && x.doctorUid === doctorUid &&
      x.departmentId === departmentId && String(x.year) === year && x.semesterId === semesterId;
  });
  if (!matching.length) return json({ ok: true, deletedSessions: 0, deletedRecords: 0 });
  const ids = new Set(matching.map(doc => doc.id));
  const allRecords = await db().collection(RECORD_COLLECTION).get();
  const records = allRecords.docs.filter(doc => ids.has(String(doc.data().sessionId || '')));
  for (let i = 0; i < records.length; i += 450) {
    const batch = db().batch();
    records.slice(i, i + 450).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
  for (let i = 0; i < matching.length; i += 450) {
    const batch = db().batch();
    matching.slice(i, i + 450).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
  return json({ ok: true, deletedSessions: matching.length, deletedRecords: records.length });
}
async function handleDeleteAll(user) {
  if (!user.owner && user.role !== 'admin') throw Object.assign(new Error('حذف سجل الحضور بالكامل متاح للمالك والإدارة فقط.'), { status: 403 });
  const [recordsSnap, sessionsSnap] = await Promise.all([
    db().collection(RECORD_COLLECTION).get(),
    db().collection(SESSION_COLLECTION).get()
  ]);
  for (let i = 0; i < recordsSnap.docs.length; i += 450) {
    const batch = db().batch();
    recordsSnap.docs.slice(i, i + 450).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
  for (let i = 0; i < sessionsSnap.docs.length; i += 450) {
    const batch = db().batch();
    sessionsSnap.docs.slice(i, i + 450).forEach(doc => batch.delete(doc.ref));
    await batch.commit();
  }
  return json({ ok: true, deletedSessions: sessionsSnap.size, deletedRecords: recordsSnap.size });
}
async function handleDeleteAccount(user, body) {
  if (!user.owner && user.role !== 'admin') throw Object.assign(new Error('حذف الحسابات متاح للمالك والإدارة فقط.'), { status: 403 });
  const uid = String(body.uid || '');
  if (!uid || uid.length > 128) return fail('معرّف الحساب غير صالح.');
  if (uid === user.uid) return fail('ما ممكن تحذف الحساب المسجل به حالياً.');
  const userRef = db().collection('cems_v2_users').doc(uid);
  const profileSnap = await userRef.get();
  const targetRole = profileSnap.exists ? String(profileSnap.data().role || '') : '';
  if (targetRole === 'owner') return fail('حساب المالك الأساسي محمي ولا يمكن حذفه.', 403);
  if (!user.owner && !['student', 'doctor'].includes(targetRole)) return fail('الإدارة يمكنها حذف حسابات الطلاب والدكاترة فقط.', 403);
  if (!profileSnap.exists) { try { await auth().getUser(uid); } catch (error) { if (error.code === 'auth/user-not-found') return fail('الحساب غير موجود في Firebase ولا يوجد ملف لحذفه.', 404); throw error; } }
  if (targetRole === 'doctor') {
    const assignments = await db().collection(ASSIGNMENT_COLLECTION).where('doctorUid', '==', uid).get();
    for (let i = 0; i < assignments.docs.length; i += 450) {
      const batch = db().batch();
      assignments.docs.slice(i, i + 450).forEach(doc => batch.update(doc.ref, { active: false, deletedDoctor: true, updatedAt: FieldValue.serverTimestamp() }));
      await batch.commit();
    }
  }
  try { await auth().deleteUser(uid); } catch (error) { if (error.code !== 'auth/user-not-found') throw error; }
  if (profileSnap.exists) await userRef.delete();
  return json({ ok: true, uid, deletedProfile: profileSnap.exists, preservedAttendanceHistory: true });
}
async function handleScan(user, body) {
  requireRole(user, ['student']);
  const sessionId = String(body.sessionId || ''), token = String(body.token || '');
  if (!sessionId || sessionId.length > 150 || token.length < 30 || token.length > 100) return fail('رمز الحضور غير صالح.');
  const sessionRef = db().collection(SESSION_COLLECTION).doc(sessionId);
  const recordRef = db().collection(RECORD_COLLECTION).doc(sessionId + '_' + user.uid);
  const now = Date.now();
  const result = await db().runTransaction(async tx => {
    const ss = await tx.get(sessionRef);
    if (!ss.exists) throw Object.assign(new Error('جلسة الحضور غير موجودة.'), { status: 404 });
    const sessionData = ss.data();
    const [rs, us, assignmentSnap] = await Promise.all([
      tx.get(recordRef),
      tx.get(db().collection('cems_v2_users').doc(user.uid)),
      tx.get(db().collection(ASSIGNMENT_COLLECTION).doc(String(sessionData.assignmentId)))
    ]);
    const s = sessionData, student = us.data() || {};
    if (student.role !== 'student' || student.status === 'disabled') {
      throw Object.assign(new Error('الحساب غير مؤهل لتسجيل الحضور.'), { status: 403 });
    }
    if (!assignmentSnap.exists || assignmentSnap.data().active !== true || assignmentSnap.data().doctorUid !== s.doctorUid ||
        assignmentSnap.data().departmentId !== s.departmentId || String(assignmentSnap.data().year) !== String(s.year) ||
        assignmentSnap.data().semesterId !== s.semesterId || assignmentSnap.data().subjectId !== s.subjectId) {
      throw Object.assign(new Error('تم إيقاف تعيين المادة، ولا يمكن تسجيل الحضور.'), { status: 403 });
    }
    if (s.status !== 'active') throw Object.assign(new Error('جلسة الحضور انتهت. الدكتور أنهى الجلسة.'), { status: 410 });
    if (!s.tokenExpiresAt || s.tokenExpiresAt.toMillis() <= now || !sameHash(s.tokenHash, sha(token))) {
      throw Object.assign(new Error('رمز QR انتهت صلاحيته. امسح الرمز الظاهر حالياً.'), { status: 410 });
    }
    if (String(student.departmentId || '') !== String(s.departmentId) || String(student.year || '') !== String(s.year)) {
      throw Object.assign(new Error('الجلسة دي ما تابعة لتخصصك وسنتك.'), { status: 403 });
    }
    if (rs.exists) throw Object.assign(new Error('حضورك مسجل مسبقاً للمحاضرة دي.'), { status: 409 });
    tx.create(recordRef, {
      sessionId, uid: user.uid, doctorUid: s.doctorUid,
      assignmentId: s.assignmentId, departmentId: s.departmentId,
      year: String(s.year), semesterId: s.semesterId, subjectId: s.subjectId,
      name: String(student.name || user.name || ''),
      attendedAt: FieldValue.serverTimestamp(), status: 'present'
    });
    return { ok: true };
  });
  return json(result);
}
async function handleReport(user, body) {
  if (!user.owner && !['admin', 'doctor'].includes(user.role)) {
    throw Object.assign(new Error('التقرير متاح للإدارة والدكتور فقط.'), { status: 403 });
  }
  const sessionId = String(body.sessionId || '');
  if (!sessionId || sessionId.length > 150) return fail('رقم الجلسة غير صالح.');
  const sessionSnap = await db().collection(SESSION_COLLECTION).doc(sessionId).get();
  if (!sessionSnap.exists) throw Object.assign(new Error('جلسة الحضور غير موجودة.'), { status: 404 });
  const session = sessionSnap.data();
  if (!user.owner && user.role !== 'admin' && session.doctorUid !== user.uid) {
    throw Object.assign(new Error('الجلسة لا تخص حسابك.'), { status: 403 });
  }
  const [recordsSnap, subjectSnap, departmentSnap, semesterSnap] = await Promise.all([
    db().collection(RECORD_COLLECTION).where('sessionId', '==', sessionId).get(),
    db().collection('cems_v2_subjects').doc(session.subjectId).get(),
    db().collection('cems_v2_departments').doc(session.departmentId).get(),
    db().collection('cems_v2_semesters').doc(session.semesterId).get()
  ]);
  const present = await Promise.all(recordsSnap.docs.map(async doc => {
    const record = doc.data();
    let studentName = String(record.name || '').trim();
    if (!studentName) {
      const profileSnap = await db().collection('cems_v2_users').doc(record.uid).get();
      studentName = String(profileSnap.data()?.name || '').trim();
    }
    if (!studentName) {
      try {
        const authUser = await getAuth(adminApp()).getUser(record.uid);
        studentName = String(authUser.displayName || '').trim();
      } catch {}
    }
    return {
      uid: record.uid,
      name: studentName || 'الاسم غير متوفر',
      attendedAt: record.attendedAt?.toDate?.()?.toISOString?.() || null
    };
  }));
  present.sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  const startedAt = session.startedAt?.toDate?.()?.toISOString?.() ||
    session.createdAt?.toDate?.()?.toISOString?.() || null;
  return json({
    sessionId,
    subjectName: session.subjectName || (subjectSnap.exists ? (subjectSnap.data().name || '') : ''),
    departmentName: session.departmentName || (departmentSnap.exists ? (departmentSnap.data().name || '') : ''),
    semesterName: session.semesterName || (semesterSnap.exists ? (semesterSnap.data().name || '') : ''),
    year: String(session.year),
    startedAt,
    endedAt: session.endedAt?.toDate?.()?.toISOString?.() || null,
    status: session.status || '',
    present,
    presentCount: present.length
  });
}
export default async request => {
  try {
    requireMethod(request);
    const user = await signedIn(request);
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('بيانات الطلب غير صحيحة.');
    switch (body.action) {
      case 'start': return await handleStart(user, body);
      case 'rotate': return await handleRotate(user, body);
      case 'end': return await handleEnd(user, body);
      case 'delete': return await handleDelete(user, body);
      case 'deleteAll': return await handleDeleteAll(user);
      case 'deleteGroup': return await handleDeleteGroup(user, body);
      case 'deleteAccount': return await handleDeleteAccount(user, body);
      case 'scan': return await handleScan(user, body);
      case 'report': return await handleReport(user, body);
      default: return fail('العملية غير مدعومة.', 404);
    }
  } catch (error) {
    return fail(error.message || 'حدث خطأ غير متوقع.', error.status || 500);
  }
};
