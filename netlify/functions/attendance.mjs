import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';

const PROJECT = 'cems-lectures';
const OWNER_EMAIL = 'abra40651@gmail.com';
const COURSES = 'cems_v2_doctorCourses';
const SESSIONS = 'cems_v2_attendanceSessions';
const RECORDS = 'cems_v2_attendanceRecords';
const TOKEN_TTL_MS = 5 * 60_000;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (message, status = 400) => json({ error: message }, status);
const sha = value => createHash('sha256').update(value).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const sameHash = (a, b) => { const x=Buffer.from(String(a||''),'hex'), y=Buffer.from(String(b||''),'hex'); return x.length===y.length && x.length>0 && timingSafeEqual(x,y); };
function adminApp() {
  const existing=getApps().find(app=>app.name==='[DEFAULT]'); if(existing) return existing;
  const raw=process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if(!raw) throw Object.assign(new Error('متغير FIREBASE_SERVICE_ACCOUNT_JSON غير متاح.'),{status:503});
  let account; try { account=JSON.parse(raw); } catch { throw Object.assign(new Error('قيمة مفتاح Firebase ليست JSON صالحاً.'),{status:503}); }
  if(account.project_id!==PROJECT || !account.client_email || !account.private_key) throw Object.assign(new Error('مفتاح الخدمة لا يطابق مشروع cems-lectures أو بياناته ناقصة.'),{status:503});
  account.private_key=String(account.private_key).replace(/\\n/g,'\n');
  return initializeApp({credential:cert(account),projectId:PROJECT});
}
const db=()=>getFirestore(adminApp()), auth=()=>getAuth(adminApp());
async function signedIn(req) {
  const token=(req.headers.get('authorization')||'').replace(/^Bearer\s+/i,'');
  if(!token) throw Object.assign(new Error('سجّل الدخول أولاً.'),{status:401});
  const claims=await auth().verifyIdToken(token);
  const snap=await db().collection('cems_v2_users').doc(claims.uid).get();
  if(!snap.exists) throw Object.assign(new Error('ملف الحساب غير موجود.'),{status:403});
  const user={...snap.data(),uid:claims.uid,email:String(claims.email||'').toLowerCase(),emailVerified:claims.email_verified===true};
  user.owner=user.email===OWNER_EMAIL;
  if(!user.owner&&!user.emailVerified) throw Object.assign(new Error('أكد بريدك الإلكتروني أولاً.'),{status:403});
  if(user.status==='disabled') throw Object.assign(new Error('هذا الحساب معطّل.'),{status:403});
  return user;
}
function role(user, expected) { if(!expected.includes(user.role)) throw Object.assign(new Error('ما عندك صلاحية للعملية دي.'),{status:403}); }
function clean(v,max=120){return String(v??'').trim().replace(/\s+/g,' ').slice(0,max);}
function validYear(v){return ['1','2','3','4','5'].includes(String(v));}
async function getCourse(user,id) {
  const ref=db().collection(COURSES).doc(String(id||''));
  const snap=await ref.get();
  if(!snap.exists) throw Object.assign(new Error('المادة غير موجودة.'),{status:404});
  if(snap.data().doctorUid!==user.uid) throw Object.assign(new Error('المادة لا تخص حسابك.'),{status:403});
  return {ref,data:snap.data()};
}
async function createCourse(user,b) {
  role(user,['doctor']);
  const department=clean(b.department,100), year=clean(b.year,20), subject=clean(b.subject,120);
  if(!department||!year||!subject) return fail('أدخل التخصص والسنة واسم المادة.');
  if(!validYear(year)) return fail('السنة الدراسية غير صحيحة.');
  const data={doctorUid:user.uid,doctorName:clean(user.name,120),department,year,subject,active:true,createdAt:FieldValue.serverTimestamp(),updatedAt:FieldValue.serverTimestamp()};
  const ref=await db().collection(COURSES).add(data);
  return json({ok:true,courseId:ref.id});
}
async function startSession(user,b) {
  role(user,['doctor']);
  const {data:course}=await getCourse(user,b.courseId);
  if(course.active!==true) throw Object.assign(new Error('المادة موقوفة.'),{status:403});
  const lectureTitle=clean(b.lectureTitle,180);
  if(!lectureTitle) return fail('اكتب عنوان المحاضرة.');
  const token=newToken(), now=Date.now(), ref=db().collection(SESSIONS).doc();
  await ref.create({doctorUid:user.uid,doctorName:clean(user.name,120),courseId:String(b.courseId),department:course.department,year:String(course.year),subject:course.subject,lectureTitle,status:'active',tokenHash:sha(token),tokenExpiresAt:Timestamp.fromMillis(now+TOKEN_TTL_MS),startedAt:FieldValue.serverTimestamp(),createdAt:FieldValue.serverTimestamp()});
  return json({sessionId:ref.id,qr:{sessionId:ref.id,token},tokenExpiresAt:now+TOKEN_TTL_MS});
}
async function rotate(user,b) {
  role(user,['doctor']);
  const ref=db().collection(SESSIONS).doc(String(b.sessionId||'')), token=newToken(), now=Date.now();
  await db().runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)throw Object.assign(new Error('الجلسة غير موجودة.'),{status:404});const s=snap.data();if(s.doctorUid!==user.uid||s.status!=='active')throw Object.assign(new Error('الجلسة غير نشطة أو لا تخصك.'),{status:403});tx.update(ref,{tokenHash:sha(token),tokenExpiresAt:Timestamp.fromMillis(now+TOKEN_TTL_MS)});});
  return json({qr:{sessionId:ref.id,token},tokenExpiresAt:now+TOKEN_TTL_MS});
}
async function scan(user,b) {
  role(user,['student']);
  const sessionId=clean(b.sessionId,150), token=String(b.token||'');
  if(!sessionId||token.length<30||token.length>100) return fail('رمز الحضور غير صالح.');
  const sessionRef=db().collection(SESSIONS).doc(sessionId), recordRef=db().collection(RECORDS).doc(sessionId+'_'+user.uid), now=Date.now();
  await db().runTransaction(async tx=>{
    const ss=await tx.get(sessionRef); if(!ss.exists)throw Object.assign(new Error('جلسة الحضور غير موجودة.'),{status:404});
    const rs=await tx.get(recordRef), s=ss.data();
    if(s.status!=='active')throw Object.assign(new Error('الدكتور أنهى الجلسة.'),{status:410});
    if(!s.tokenExpiresAt||s.tokenExpiresAt.toMillis()<=now||!sameHash(s.tokenHash,sha(token)))throw Object.assign(new Error('رمز QR انتهت صلاحيته. اطلب الرمز الحالي.'),{status:410});
    if(rs.exists)throw Object.assign(new Error('حضورك مسجل مسبقاً.'),{status:409});
    tx.create(recordRef,{sessionId,uid:user.uid,doctorUid:s.doctorUid,name:clean(user.name,120),attendedAt:FieldValue.serverTimestamp(),status:'present'});
  });
  return json({ok:true});
}
async function getReport(sessionId) {
  const ss=await db().collection(SESSIONS).doc(sessionId).get();
  if(!ss.exists)throw Object.assign(new Error('الجلسة غير موجودة.'),{status:404});
  const s=ss.data(), rs=await db().collection(RECORDS).where('sessionId','==',sessionId).get();
  const present=rs.docs.map(d=>({name:clean(d.data().name,120),uid:d.data().uid,attendedAt:d.data().attendedAt?.toDate?.()?.toISOString?.()||null})).sort((a,b)=>a.name.localeCompare(b.name,'ar'));
  return {sessionId,...s,startedAt:s.startedAt?.toDate?.()?.toISOString?.()||null,endedAt:s.endedAt?.toDate?.()?.toISOString?.()||null,present,presentCount:present.length};
}
function dateTime(value) {
  if(!value)return 'غير متوفر';
  return new Intl.DateTimeFormat('ar', {timeZone:'Africa/Khartoum',dateStyle:'full',timeStyle:'short'}).format(new Date(value));
}
function htmlEscape(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function sendReport(report,email) {
  const apiKey=process.env.RESEND_API_KEY, from=process.env.ATTENDANCE_FROM_EMAIL;
  if(!apiKey||!from) return {sent:false,reason:'mail_not_configured'};
  const rows=report.present.map((p,i)=>'<tr><td style="padding:10px;border-bottom:1px solid #e8edf5;color:#64748b">'+(i+1)+'</td><td style="padding:10px;border-bottom:1px solid #e8edf5;font-weight:600">'+htmlEscape(p.name)+'</td></tr>').join('');
  const html='<div dir="rtl" style="font-family:Arial,sans-serif;background:#f4f7fb;padding:24px;color:#172033"><div style="max-width:680px;margin:auto;background:#fff;border:1px solid #e5eaf2;border-radius:18px;overflow:hidden"><div style="background:#173b68;color:#fff;padding:24px"><div style="font-size:13px;opacity:.85">جامعة CEMS</div><h2 style="margin:8px 0">تقرير حضور المحاضرة</h2><p style="margin:0;opacity:.9">السلام عليكم، تجدون أدناه تقرير جلسة الحضور.</p></div><div style="padding:22px"><table style="width:100%;border-collapse:collapse;font-size:14px"><tr><td style="padding:8px;color:#64748b">المادة</td><td style="padding:8px;font-weight:bold">'+htmlEscape(report.subject)+'</td></tr><tr><td style="padding:8px;color:#64748b">التخصص</td><td style="padding:8px">'+htmlEscape(report.department)+'</td></tr><tr><td style="padding:8px;color:#64748b">السنة</td><td style="padding:8px">'+htmlEscape(report.year)+'</td></tr><tr><td style="padding:8px;color:#64748b">عنوان المحاضرة</td><td style="padding:8px">'+htmlEscape(report.lectureTitle)+'</td></tr><tr><td style="padding:8px;color:#64748b">الدكتور</td><td style="padding:8px">'+htmlEscape(report.doctorName)+'</td></tr><tr><td style="padding:8px;color:#64748b">تاريخ ووقت إغلاق الجلسة (السودان)</td><td style="padding:8px">'+htmlEscape(dateTime(report.endedAt))+'</td></tr></table><h3 style="margin:22px 0 8px">الحاضرون — '+report.presentCount+'</h3><table style="width:100%;border-collapse:collapse"><thead><tr><th style="text-align:right;padding:10px;background:#f2f5fa">م</th><th style="text-align:right;padding:10px;background:#f2f5fa">الاسم الرباعي</th></tr></thead><tbody>'+rows+'</tbody></table><p style="margin-top:24px;color:#64748b;font-size:12px">معرّف الجلسة: '+htmlEscape(report.sessionId)+'</p><p style="text-align:center;margin:24px 0 0;color:#173b68;font-weight:bold">جامعة CEMS — شؤون الطلاب</p></div></div></div>';
  const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{authorization:'Bearer '+apiKey,'content-type':'application/json'},body:JSON.stringify({from,to:[email],subject:'تقرير حضور - '+report.subject+' - السنة '+report.year+' - '+dateTime(report.endedAt),html})});
  if(!response.ok){const body=await response.json().catch(()=>({}));throw Object.assign(new Error(body.message||'تعذر إرسال تقرير البريد.'),{status:502});}
  return {sent:true};
}
async function endSession(user,b) {
  role(user,['doctor']);
  const ref=db().collection(SESSIONS).doc(String(b.sessionId||''));
  let alreadyEnded=false;
  await db().runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)throw Object.assign(new Error('الجلسة غير موجودة.'),{status:404});if(snap.data().doctorUid!==user.uid)throw Object.assign(new Error('الجلسة لا تخصك.'),{status:403});if(snap.data().status==='ended'){alreadyEnded=true;return;}tx.update(ref,{status:'ended',endedAt:FieldValue.serverTimestamp(),tokenHash:FieldValue.delete(),tokenExpiresAt:FieldValue.delete()});});
  if(alreadyEnded)return json({ok:true,reportEmailSent:false,mailReason:'already_ended'});
  const report=await getReport(ref.id);
  const email=clean(user.reportEmail||'',254);
  if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json({ok:true,reportEmailSent:false,mailReason:'invalid_email'});
  try { const mail=email?await sendReport(report,email):{sent:false,reason:'email_not_set'}; if(mail.sent)await ref.update({reportEmailSentAt:FieldValue.serverTimestamp()}); return json({ok:true,reportEmailSent:mail.sent,mailReason:mail.reason||null}); }
  catch(e){console.error('CEMS attendance email failed:',e.message);return json({ok:true,reportEmailSent:false,mailReason:'send_failed'});}
}
async function deleteSession(user,b) {
  role(user,['doctor']);
  const id=clean(b.sessionId,150), ref=db().collection(SESSIONS).doc(id), snap=await ref.get();
  if(!snap.exists) return json({ok:true});
  if(snap.data().doctorUid!==user.uid)throw Object.assign(new Error('الجلسة لا تخصك.'),{status:403});
  const rs=await db().collection(RECORDS).where('sessionId','==',id).get();
  for(let i=0;i<rs.docs.length;i+=450){const batch=db().batch();rs.docs.slice(i,i+450).forEach(d=>batch.delete(d.ref));await batch.commit();}
  await ref.delete();return json({ok:true});
}
async function updateReportEmail(user,b) {
  role(user,['doctor']);
  const email=clean(b.email,254);
  if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return fail('البريد الإلكتروني غير صحيح.');
  await db().collection('cems_v2_users').doc(user.uid).update({reportEmail:email,updatedAt:FieldValue.serverTimestamp()});
  return json({ok:true});
}
export default async request=>{
  try {
    if(request.method!=='POST')return fail('طريقة الطلب غير مدعومة.',405);
    const user=await signedIn(request), body=await request.json();
    if(!body||typeof body!=='object'||Array.isArray(body))return fail('بيانات الطلب غير صحيحة.');
    switch(body.action){
      case 'courseCreate':return await createCourse(user,body);
      case 'courseDelete':{role(user,['doctor']);const c=await getCourse(user,body.courseId);await c.ref.update({active:false,updatedAt:FieldValue.serverTimestamp()});return json({ok:true});}
      case 'start':return await startSession(user,body);
      case 'rotate':return await rotate(user,body);
      case 'end':return await endSession(user,body);
      case 'scan':return await scan(user,body);
      case 'delete':return await deleteSession(user,body);
      case 'report':{role(user,['doctor']);const r=await getReport(clean(body.sessionId,150));if(r.doctorUid!==user.uid)throw Object.assign(new Error('الجلسة لا تخصك.'),{status:403});return json(r);}
      case 'setReportEmail':return await updateReportEmail(user,body);
      default:return fail('العملية غير مدعومة.',404);
    }
  } catch(error) { console.error('CEMS attendance error:',error?.code||'',error?.message||'');return fail(error.message||'حدث خطأ غير متوقع.',error.status||500); }
};
