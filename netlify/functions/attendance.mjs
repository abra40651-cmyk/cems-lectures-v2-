import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import nodemailer from 'nodemailer';

const PROJECT = 'cems-lectures';
const OWNER_EMAIL = 'abra40651@gmail.com';
const COURSES = 'cems_v2_doctorCourses';
const SESSIONS = 'cems_v2_attendanceSessions';
const RECORDS = 'cems_v2_attendanceRecords';
const TOKEN_TTL_MS = 30_000;
function mailer() {
  const host=process.env.SMTP_HOST||'smtp.gmail.com', port=Number(process.env.SMTP_PORT||465);
  const user=process.env.SMTP_USER, pass=String(process.env.SMTP_PASS||'').replace(/\s/g,'');
  if(!user||!pass) throw Object.assign(new Error('إعدادات Gmail SMTP غير مكتملة.'),{status:503});
  return nodemailer.createTransport({host,port,secure:port===465,auth:{user,pass}});
}
function mailFrom(){const address=process.env.SMTP_FROM_EMAIL||process.env.SMTP_USER;const name=process.env.SMTP_FROM_NAME||'جامعة CEMS';if(!address)throw new Error('SMTP_FROM_EMAIL غير مضبوط.');return {address,name};}
const DOCTOR_ACTIVATIONS='cems_v2_doctorActivations';
const DOCTOR_ACTIVATION_CUTOFF_MS=Date.parse('2027-01-01T00:00:00Z');
const DOCTOR_ACTIVATION_TTL_MS=10*60*1000;
async function createProfile(request,b) {
  const token=(request.headers.get('authorization')||'').replace(/^Bearer\\s+/i,'');
  if(!token) throw Object.assign(new Error('سجّل الدخول أولاً.'),{status:401});
  const claims=await auth().verifyIdToken(token);
  if(claims.email_verified!==true&&String(claims.email||'').toLowerCase()!==OWNER_EMAIL) throw Object.assign(new Error('أكد بريدك الإلكتروني أولاً.'),{status:403});
  const name=clean(b.name,120), phone=clean(b.phone,40), roleName=b.role==='doctor'?'doctor':'student';
  if(name.split(' ').filter(Boolean).length<4||!phone) throw Object.assign(new Error('أكمل الاسم الرباعي ورقم الهاتف.'),{status:400});
  const ref=db().collection('cems_v2_users').doc(claims.uid), existing=await ref.get();
  if(existing.exists) return json(existing.data());
  const data={name,phone,email:String(claims.email||'').toLowerCase(),role:roleName,status:roleName==='doctor'?'pending_doctor_activation':'active',createdAt:FieldValue.serverTimestamp()};
  await ref.create(data);
  return json({...data,createdAt:null});
}
async function createDoctorActivation(user,b) {
  if(!user.owner) throw Object.assign(new Error('إصدار رموز التفعيل متاح للمالك فقط.'),{status:403});
  const uid=clean(b.uid,128);
  if(!uid||uid===user.uid) throw Object.assign(new Error('الحساب المحدد غير صالح.'),{status:400});
  const userRef=db().collection('cems_v2_users').doc(uid), activationRef=db().collection(DOCTOR_ACTIVATIONS).doc(uid);
  const target=await userRef.get();
  if(!target.exists||target.data().role!=='doctor'||target.data().doctorActivatedAt) throw Object.assign(new Error('حساب الدكتور غير موجود أو مفعل بالفعل.'),{status:409});
  const code=String(randomInt(100000,1000000)), now=Date.now();
  await activationRef.set({uid,codeHash:sha(uid+':'+code),attempts:0,locked:false,expiresAt:Timestamp.fromMillis(now+DOCTOR_ACTIVATION_TTL_MS),createdAt:FieldValue.serverTimestamp(),createdBy:user.uid});
  return json({ok:true,code,expiresAt:now+DOCTOR_ACTIVATION_TTL_MS});
}
async function verifyDoctorActivation(request,b) {
  const token=(request.headers.get('authorization')||'').replace(/^Bearer\s+/i,'');
  if(!token) throw Object.assign(new Error('سجّل الدخول أولاً.'),{status:401});
  const claims=await auth().verifyIdToken(token);
  if(claims.email_verified!==true) throw Object.assign(new Error('أكد بريدك الإلكتروني أولاً.'),{status:403});
  const uid=claims.uid, code=String(b.code||'').trim();
  if(!/^\d{6}$/.test(code)) throw Object.assign(new Error('أدخل رمز التفعيل المكوّن من 6 أرقام.'),{status:400});
  const userRef=db().collection('cems_v2_users').doc(uid), activationRef=db().collection(DOCTOR_ACTIVATIONS).doc(uid);
  const result=await db().runTransaction(async tx=>{
    const [userSnap,activationSnap]=await Promise.all([tx.get(userRef),tx.get(activationRef)]);
    if(!userSnap.exists||userSnap.data().role!=='doctor'||userSnap.data().status!=='pending_doctor_activation') return {error:'هذا الحساب ليس بانتظار تفعيل الدكتور.',status:403};
    if(!activationSnap.exists) return {error:'لا يوجد رمز تفعيل صالح لهذا الحساب. تواصل مع المطوّر لطلب رمز جديد.',status:404};
    const a=activationSnap.data(), now=Date.now();
    if(a.locked||Number(a.attempts||0)>=5) return {error:'تم إيقاف الرمز بعد محاولات خاطئة كثيرة. اطلب رمزاً جديداً عبر واتساب.',status:429};
    if(!a.expiresAt||a.expiresAt.toMillis()<=now) {tx.delete(activationRef);return {error:'انتهت صلاحية الرمز. اطلب رمزاً جديداً عبر واتساب.',status:410};}
    if(!sameHash(a.codeHash,sha(uid+':'+code))) {
      const attempts=Number(a.attempts||0)+1;
      tx.update(activationRef,{attempts,locked:attempts>=5});
      return {error:attempts>=5?'تم إيقاف الرمز بعد 5 محاولات خاطئة. اطلب رمزاً جديداً.':'رمز التفعيل غير صحيح. حاول مرة أخرى.',status:attempts>=5?429:400};
    }
    tx.update(userRef,{status:'active',doctorActivatedAt:FieldValue.serverTimestamp()});
    tx.delete(activationRef);
    return {ok:true,status:'active'};
  });
  if(!result.ok) throw Object.assign(new Error(result.error),{status:result.status});
  return json(result);
}
async function sendVerificationRequest(req) {
  const token=(req.headers.get('authorization')||'').replace(/^Bearer\s+/i,'');
  if(!token) throw Object.assign(new Error('سجّل الدخول أولاً.'),{status:401});
  const claims=await auth().verifyIdToken(token), account=await auth().getUser(claims.uid);
  if(!account.email) throw Object.assign(new Error('الحساب لا يحتوي على بريد إلكتروني.'),{status:400});
  if(account.emailVerified) return json({ok:true,alreadyVerified:true});
  const link=await auth().generateEmailVerificationLink(account.email);
  const html='<div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.9;color:#172033"><h2>تأكيد البريد الإلكتروني</h2><p>مرحباً بك في بوابة حضور جامعة CEMS.</p><p>اضغط الرابط أدناه لتأكيد بريدك الإلكتروني:</p><p><a href="'+htmlEscape(link)+'" style="display:inline-block;background:#2457a7;color:#fff;padding:12px 22px;border-radius:9px;text-decoration:none">تأكيد البريد الإلكتروني</a></p><p>إذا لم تنشئ هذا الحساب، يمكنك تجاهل الرسالة.</p><p>جامعة CEMS</p></div>';
  const info=await mailer().sendMail({from:mailFrom(),to:account.email,subject:'تأكيد البريد الإلكتروني - جامعة CEMS',html,text:'لتأكيد بريدك الإلكتروني افتح الرابط التالي: '+link});
  const accepted=(info.accepted||[]).some(address=>String(address).toLowerCase()===account.email.toLowerCase());
  console.log('CEMS verification email result:',JSON.stringify({to:account.email,accepted,messageId:info.messageId||null,response:info.response||null}));
  if(!accepted) throw Object.assign(new Error('خادم البريد لم يقبل عنوان البريد المستلم. راجع البريد المكتوب.'),{status:502});
  return json({ok:true,sentTo:account.email,accepted:true,messageId:info.messageId||null});
}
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
  if(user.role==='doctor') {
    const account=await auth().getUser(claims.uid), createdAt=Date.parse(account.metadata.creationTime||'');
    const activationRequired=Number.isFinite(createdAt)&&createdAt>=DOCTOR_ACTIVATION_CUTOFF_MS;
    if(user.status!=='active'||(activationRequired&&!user.doctorActivatedAt)) throw Object.assign(new Error('حساب الدكتور قيد التفعيل. أدخل رمز التفعيل الذي استلمته من إدارة النظام.'),{status:403});
  }
  return user;
}
function role(user, expected) { if(user.owner && expected.includes('doctor')) return; if(!expected.includes(user.role)) throw Object.assign(new Error('ما عندك صلاحية للعملية دي.'),{status:403}); }
function clean(v,max=120){return String(v??'').trim().replace(/\s+/g,' ').slice(0,max);}
function validYear(v){const y=clean(v,40);return y.length>0;}
async function startSession(user,b) {
  role(user,['doctor']);
  const department=clean(b.department,100), year=clean(b.year,40), subject=clean(b.subject,120), lectureTitle=clean(b.lectureTitle,180);
  if(!department||!year||!subject||!lectureTitle) return fail('أكمل بيانات التخصص والسنة والمادة وعنوان المحاضرة.');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(user.reportEmail,254))) return fail('احفظ بريد استلام صحيحاً من إعدادات الدكتور أولاً.');
  const token=newToken(), now=Date.now(), ref=db().collection(SESSIONS).doc();
  await ref.create({doctorUid:user.uid,doctorName:clean(user.name,120),department,year,subject,lectureTitle,status:'active',tokenHash:sha(token),tokenExpiresAt:Timestamp.fromMillis(now+TOKEN_TTL_MS),startedAt:FieldValue.serverTimestamp(),createdAt:FieldValue.serverTimestamp()});
  return json({sessionId:ref.id,qr:{sessionId:ref.id,token},tokenExpiresAt:now+TOKEN_TTL_MS});
}
async function setReportEmail(user,b) {
  role(user,['doctor']);
  const reportEmail=clean(b.reportEmail,254).toLowerCase();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reportEmail)) return fail('أدخل بريداً إلكترونياً صحيحاً.');
  await db().collection('cems_v2_users').doc(user.uid).update({reportEmail,reportEmailUpdatedAt:FieldValue.serverTimestamp()});
  return json({ok:true,reportEmail});
}
async function rotate(user,b) {
  role(user,['doctor']);
  const ref=db().collection(SESSIONS).doc(String(b.sessionId||'')), token=newToken(), now=Date.now();
  await db().runTransaction(async tx=>{const snap=await tx.get(ref);if(!snap.exists)throw Object.assign(new Error('الجلسة غير موجودة.'),{status:404});const s=snap.data();if(s.doctorUid!==user.uid||s.status!=='active')throw Object.assign(new Error('الجلسة غير نشطة أو لا تخصك.'),{status:403});tx.update(ref,{tokenHash:sha(token),tokenExpiresAt:Timestamp.fromMillis(now+TOKEN_TTL_MS)});});
  return json({qr:{sessionId:ref.id,token},tokenExpiresAt:now+TOKEN_TTL_MS});
}
async function resumeSession(user,b) {
  role(user,['doctor']);
  const id=clean(b.sessionId,150);
  if(!id) return fail('معرّف الجلسة غير صالح.');
  const ref=db().collection(SESSIONS).doc(id), token=newToken(), now=Date.now();
  let sessionData;
  await db().runTransaction(async tx=>{
    const snap=await tx.get(ref);
    if(!snap.exists)throw Object.assign(new Error('الجلسة غير موجودة أو انتهت.'),{status:404});
    const s=snap.data();
    if(s.doctorUid!==user.uid||s.status!=='active')throw Object.assign(new Error('الجلسة غير نشطة أو لا تخصك.'),{status:403});
    sessionData={department:s.department,year:s.year,subject:s.subject,lectureTitle:s.lectureTitle};
    tx.update(ref,{tokenHash:sha(token),tokenExpiresAt:Timestamp.fromMillis(now+TOKEN_TTL_MS)});
  });
  return json({ok:true,qr:{sessionId:id,token},session:sessionData,tokenExpiresAt:now+TOKEN_TTL_MS});
}
async function sessionStatus(user,b) {
  role(user,['doctor']);
  const id=clean(b.sessionId,150);
  if(!id) return fail('معرّف الجلسة غير صالح.');
  const ref=db().collection(SESSIONS).doc(id), snap=await ref.get();
  if(!snap.exists) throw Object.assign(new Error('الجلسة غير موجودة.'),{status:404});
  const s=snap.data();
  if(s.doctorUid!==user.uid) throw Object.assign(new Error('الجلسة لا تخصك.'),{status:403});
  if(s.status!=='active') return json({ok:true,status:s.status,presentCount:0});
  const records=await db().collection(RECORDS).where('sessionId','==',id).get();
  return json({ok:true,status:s.status,presentCount:records.size});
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
  const doctorSnap=s.doctorUid?await db().collection('cems_v2_users').doc(s.doctorUid).get():null;
  const registeredDoctorName=doctorSnap?.exists?clean(doctorSnap.data().name||doctorSnap.data().displayName,120):'';
  const doctorName=registeredDoctorName||clean(s.doctorName,120)||'غير محدد';
  const present=rs.docs.map(d=>({name:clean(d.data().name,120),uid:d.data().uid,attendedAt:d.data().attendedAt?.toDate?.()?.toISOString?.()||null})).sort((a,b)=>a.name.localeCompare(b.name,'ar'));
  return {sessionId,...s,doctorName,startedAt:s.startedAt?.toDate?.()?.toISOString?.()||null,endedAt:s.endedAt?.toDate?.()?.toISOString?.()||null,present,presentCount:present.length};
}
function dateTime(value) {
  if(!value)return 'غير متوفر';
  return new Intl.DateTimeFormat('ar', {timeZone:'Africa/Khartoum',dateStyle:'full',timeStyle:'short'}).format(new Date(value));
}
function htmlEscape(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function sendReport(report,email) {
  if(!process.env.SMTP_USER||!process.env.SMTP_PASS) return {sent:false,reason:'mail_not_configured'};
  const rows=report.present.map((p,i)=>'<tr><td style="padding:10px;border-bottom:1px solid #e8edf5;color:#64748b">'+(i+1)+'</td><td style="padding:10px;border-bottom:1px solid #e8edf5;font-weight:600">'+htmlEscape(p.name)+'</td></tr>').join('');
  const html='<div dir="rtl" style="font-family:Arial,sans-serif;background:#f4f7fb;padding:24px;color:#172033"><div style="max-width:680px;margin:auto;background:#fff;border:1px solid #e5eaf2;border-radius:18px;overflow:hidden"><div style="background:#173b68;color:#fff;padding:24px"><div style="font-size:13px;opacity:.85">جامعة CEMS</div><h2 style="margin:8px 0">تقرير حضور المحاضرة</h2><p style="margin:0;opacity:.9">السلام عليكم، تجدون أدناه تقرير جلسة الحضور.</p></div><div style="padding:22px"><table style="width:100%;border-collapse:collapse;font-size:14px"><tr><td style="padding:8px;color:#64748b">المادة</td><td style="padding:8px;font-weight:bold">'+htmlEscape(report.subject)+'</td></tr><tr><td style="padding:8px;color:#64748b">التخصص</td><td style="padding:8px">'+htmlEscape(report.department)+'</td></tr><tr><td style="padding:8px;color:#64748b">السنة</td><td style="padding:8px">'+htmlEscape(report.year)+'</td></tr><tr><td style="padding:8px;color:#64748b">عنوان المحاضرة</td><td style="padding:8px">'+htmlEscape(report.lectureTitle)+'</td></tr><tr><td style="padding:8px;color:#64748b">الدكتور (الاسم المسجّل بالتطبيق)</td><td style="padding:8px">'+htmlEscape(report.doctorName)+'</td></tr><tr><td style="padding:8px;color:#64748b">تاريخ ووقت إغلاق الجلسة (السودان)</td><td style="padding:8px">'+htmlEscape(dateTime(report.endedAt))+'</td></tr></table><h3 style="margin:22px 0 8px">الحاضرون — '+report.presentCount+'</h3><table style="width:100%;border-collapse:collapse"><thead><tr><th style="text-align:right;padding:10px;background:#f2f5fa">م</th><th style="text-align:right;padding:10px;background:#f2f5fa">الاسم الرباعي</th></tr></thead><tbody>'+rows+'</tbody></table><p style="margin-top:24px;color:#64748b;font-size:12px">معرّف الجلسة: '+htmlEscape(report.sessionId)+'</p><p style="text-align:center;margin:24px 0 0;color:#173b68;font-weight:bold">جامعة CEMS — شؤون الطلاب</p></div></div></div>';
  const info=await mailer().sendMail({from:mailFrom(),to:email,subject:'تقرير حضور - '+report.subject+' - السنة '+report.year+' - '+dateTime(report.endedAt),html});
  const accepted=(info.accepted||[]).some(address=>String(address).toLowerCase()===String(email).toLowerCase());
  console.log('CEMS attendance report email result:',JSON.stringify({to:email,accepted,rejected:(info.rejected||[]).length,messageId:info.messageId||null}));
  if(!accepted) return {sent:false,reason:'recipient_rejected'};
  return {sent:true};
}
async function purgeSession(sessionId) {
  const d=db(), ref=d.collection(SESSIONS).doc(sessionId);
  const rs=await d.collection(RECORDS).where('sessionId','==',sessionId).get();
  for(let i=0;i<rs.docs.length;i+=450){const batch=d.batch();rs.docs.slice(i,i+450).forEach(x=>batch.delete(x.ref));await batch.commit();}
  await ref.delete();
}
async function deleteQueryDocuments(query) {
  const d=db(); let deleted=0;
  while(true) {
    const snap=await query.limit(400).get();
    if(snap.empty) break;
    for(let i=0;i<snap.docs.length;i+=400) {
      const batch=d.batch();
      snap.docs.slice(i,i+400).forEach(doc=>batch.delete(doc.ref));
      await batch.commit();
      deleted+=Math.min(400,snap.docs.length-i);
    }
  }
  return deleted;
}
async function deleteRecordsForStudent(uid) {
  return await deleteQueryDocuments(db().collection(RECORDS).where('uid','==',uid));
}
async function deleteDoctorAttendance(uid) {
  const sessions=await db().collection(SESSIONS).where('doctorUid','==',uid).get();
  let sessionsDeleted=0, recordsDeleted=0;
  for(const session of sessions.docs) {
    const records=await db().collection(RECORDS).where('sessionId','==',session.id).get();
    for(let i=0;i<records.docs.length;i+=400) {
      const batch=db().batch();
      records.docs.slice(i,i+400).forEach(doc=>batch.delete(doc.ref));
      await batch.commit(); recordsDeleted+=Math.min(400,records.docs.length-i);
    }
    await session.ref.delete(); sessionsDeleted++;
  }
  recordsDeleted+=await deleteQueryDocuments(db().collection(RECORDS).where('doctorUid','==',uid));
  return {sessionsDeleted,recordsDeleted};
}
async function deleteOwnerUser(user,b) {
  if(!user.owner) throw Object.assign(new Error('هذه العملية متاحة للمالك فقط.'),{status:403});
  if(b.confirm!==true) throw Object.assign(new Error('يلزم تأكيد الحذف.'),{status:400});
  const uid=clean(b.uid,128), expectedRole=clean(b.expectedRole,20);
  if(!uid||!['student','doctor'].includes(expectedRole)) throw Object.assign(new Error('بيانات الحساب المطلوب حذفه غير صحيحة.'),{status:400});
  if(uid===user.uid) throw Object.assign(new Error('لا يمكن حذف حساب المالك.'),{status:403});
  const ref=db().collection('cems_v2_users').doc(uid), snap=await ref.get();
  if(!snap.exists) throw Object.assign(new Error('الحساب غير موجود.'),{status:404});
  const data=snap.data();
  if(data.role==='owner'||String(data.email||'').toLowerCase()===OWNER_EMAIL) throw Object.assign(new Error('حساب المالك محمي ولا يمكن حذفه.'),{status:403});
  if(data.role!==expectedRole) throw Object.assign(new Error('نوع الحساب لا يطابق الحساب المطلوب حذفه.'),{status:409});
  try { await auth().deleteUser(uid); }
  catch(error) { if(error.code!=='auth/user-not-found') throw error; }
  let sessionsDeleted=0, recordsDeleted=0;
  if(expectedRole==='doctor') ({sessionsDeleted,recordsDeleted}=await deleteDoctorAttendance(uid));
  else recordsDeleted=await deleteRecordsForStudent(uid);
  await ref.delete();
  return json({ok:true,deleted:1,sessionsDeleted,recordsDeleted});
}
async function deleteAllOwnerUsers(user,roleName,b) {
  if(!user.owner) throw Object.assign(new Error('هذه العملية متاحة للمالك فقط.'),{status:403});
  if(b.confirm!==true) throw Object.assign(new Error('يلزم تأكيد الحذف.'),{status:400});
  const snap=await db().collection('cems_v2_users').where('role','==',roleName).get();
  let deleted=0, failed=0, sessionsDeleted=0, recordsDeleted=0;
  for(const doc of snap.docs) {
    if(doc.id===user.uid||String(doc.data().email||'').toLowerCase()===OWNER_EMAIL||doc.data().role==='owner') continue;
    try {
      try { await auth().deleteUser(doc.id); }
      catch(error) { if(error.code!=='auth/user-not-found') throw error; }
      if(roleName==='doctor') {
        const stats=await deleteDoctorAttendance(doc.id);
        sessionsDeleted+=stats.sessionsDeleted; recordsDeleted+=stats.recordsDeleted;
      } else recordsDeleted+=await deleteRecordsForStudent(doc.id);
      await doc.ref.delete(); deleted++;
    } catch(error) {
      failed++; console.error('CEMS owner account deletion failed:',doc.id,error?.code||'',error?.message||'');
    }
  }
  return json({ok:failed===0,deleted,failed,sessionsDeleted,recordsDeleted});
}
async function ownerListUsers(user) {
  if(!user.owner) throw Object.assign(new Error('هذه العملية متاحة للمالك فقط.'),{status:403});
  const snap=await db().collection('cems_v2_users').get();
  const users=snap.docs.filter(d=>['student','doctor'].includes(d.data().role)&&d.id!==user.uid&&String(d.data().email||'').toLowerCase()!==OWNER_EMAIL)
    .map(d=>({uid:d.id,name:clean(d.data().name||d.data().displayName,120)||'بدون اسم',email:clean(d.data().email,254),role:d.data().role,status:clean(d.data().status,40)}));
  users.sort((x,y)=>x.name.localeCompare(y.name,'ar'));
  return json({ok:true,users});
}
async function ownerDeleteAllSessions(user,b) {
  if(!user.owner) throw Object.assign(new Error('هذه العملية متاحة للمالك فقط.'),{status:403});
  if(b.confirm!==true) throw Object.assign(new Error('يلزم تأكيد الحذف.'),{status:400});
  const sessionsDeleted=await deleteQueryDocuments(db().collection(SESSIONS));
  const recordsDeleted=await deleteQueryDocuments(db().collection(RECORDS));
  return json({ok:true,sessionsDeleted,recordsDeleted});
}
async function ownerDeleteAllAttendance(user,b) {
  if(!user.owner) throw Object.assign(new Error('هذه العملية متاحة للمالك فقط.'),{status:403});
  if(b.confirm!==true) throw Object.assign(new Error('يلزم تأكيد الحذف.'),{status:400});
  const recordsDeleted=await deleteQueryDocuments(db().collection(RECORDS));
  return json({ok:true,recordsDeleted});
}
async function ownerStats(user) {
  if(!user.owner) throw Object.assign(new Error('هذه الإحصائيات متاحة للمالك فقط.'),{status:403});
  const [usersSnap,sessionsSnap,recordsSnap]=await Promise.all([db().collection('cems_v2_users').select('role','status','email').get(),db().collection(SESSIONS).count().get(),db().collection(RECORDS).count().get()]);
  const users=usersSnap.docs.map(d=>d.data()).filter(u=>String(u.email||'').toLowerCase()!==OWNER_EMAIL);
  return json({ok:true,totalUsers:users.length,students:users.filter(u=>u.role==='student').length,doctors:users.filter(u=>u.role==='doctor').length,disabledUsers:users.filter(u=>u.status==='disabled').length,storedSessions:sessionsSnap.data().count,storedAttendance:recordsSnap.data().count});
}
async function pendingReports(user) {
  role(user,['doctor']);
  const snap=await db().collection(SESSIONS).where('doctorUid','==',user.uid).get();
  const reports=snap.docs.filter(d=>d.data().status==='ended'&&!d.data().reportEmailSentAt).map(d=>{const s=d.data();return {sessionId:d.id,subject:s.subject,department:s.department,year:s.year,lectureTitle:s.lectureTitle,endedAt:s.endedAt?.toDate?.()?.toISOString?.()||null};}).sort((x,y)=>(y.endedAt||'').localeCompare(x.endedAt||''));
  return json({ok:true,reports});
}
async function retryReport(user,b) {
  role(user,['doctor']);
  const id=clean(b.sessionId,150);
  if(!id) return fail('معرّف الجلسة غير صالح.');
  const snap=await db().collection(SESSIONS).doc(id).get();
  if(!snap.exists) throw Object.assign(new Error('التقرير غير موجود أو تم إرساله بنجاح.'),{status:404});
  const s=snap.data();
  if(s.doctorUid!==user.uid) throw Object.assign(new Error('الجلسة لا تخصك.'),{status:403});
  if(s.status!=='ended') throw Object.assign(new Error('أنهِ الجلسة أولاً قبل إعادة إرسال التقرير.'),{status:409});
  return await endSession(user,{sessionId:id});
}
async function endSession(user,b) {
  role(user,['doctor']);
  const id=clean(b.sessionId,150), ref=db().collection(SESSIONS).doc(id), snap=await ref.get();
  if(!snap.exists) throw Object.assign(new Error('الجلسة غير موجودة أو تم إرسال تقريرها وحذفها.'),{status:404});
  const s=snap.data();
  if(s.doctorUid!==user.uid) throw Object.assign(new Error('الجلسة لا تخصك.'),{status:403});
  if(s.status==='active') await ref.update({status:'ended',endedAt:FieldValue.serverTimestamp(),tokenHash:FieldValue.delete(),tokenExpiresAt:FieldValue.delete()});
  const current=(await ref.get()).data();
  if(current.reportEmailSentAt){await purgeSession(id);return json({ok:true,reportEmailSent:true,cleaned:true});}
  const report=await getReport(id), email=clean(user.reportEmail,254);
  if(!email||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ok:true,reportEmailSent:false,mailReason:'email_not_set'});
  try {
    const mail=await sendReport(report,email);
    if(mail.sent){await ref.update({reportEmailSentAt:FieldValue.serverTimestamp()});await purgeSession(id);return json({ok:true,reportEmailSent:true,cleaned:true});}
    return json({ok:true,reportEmailSent:false,mailReason:mail.reason||'send_failed'});
  } catch(e){console.error('CEMS attendance email failed:',e.message);return json({ok:true,reportEmailSent:false,mailReason:'send_failed'});}
}
export default async request=>{
  try {
    if(request.method!=='POST')return fail('طريقة الطلب غير مدعومة.',405);
    const body=await request.json();
    if(!body||typeof body!=='object'||Array.isArray(body))return fail('بيانات الطلب غير صحيحة.');
    if(body.action==='sendVerification') return await sendVerificationRequest(request);
    if(body.action==='createProfile') return await createProfile(request,body);
    if(body.action==='verifyDoctorActivation') return await verifyDoctorActivation(request,body);
    const user=await signedIn(request);
    switch(body.action) {
      case 'start':return await startSession(user,body);
      case 'setReportEmail':return await setReportEmail(user,body);
      case 'rotate':return await rotate(user,body);
      case 'resume':return await resumeSession(user,body);
      case 'status':return await sessionStatus(user,body);
      case 'ownerStats':return await ownerStats(user);
      case 'ownerListUsers':return await ownerListUsers(user);
      case 'ownerCreateDoctorActivation':return await createDoctorActivation(user,body);
      case 'ownerDeleteUser':return await deleteOwnerUser(user,body);
      case 'ownerDeleteAllStudents':return await deleteAllOwnerUsers(user,'student',body);
      case 'ownerDeleteAllDoctors':return await deleteAllOwnerUsers(user,'doctor',body);
      case 'ownerDeleteAllSessions':return await ownerDeleteAllSessions(user,body);
      case 'ownerDeleteAllAttendance':return await ownerDeleteAllAttendance(user,body);
      case 'pendingReports':return await pendingReports(user);
      case 'retryReport':return await retryReport(user,body);
      case 'end':return await endSession(user,body);
      case 'scan':return await scan(user,body);
      default:return fail('العملية غير مدعومة.',404);
    }
  } catch(error) { console.error('CEMS attendance error:',error?.code||'',error?.message||'');return fail(error.message||'حدث خطأ غير متوقع.',error.status||500); }
};
