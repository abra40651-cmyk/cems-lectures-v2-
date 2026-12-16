import { getStore } from '@netlify/blobs';
const PROJECT='cems-lectures';
const store=getStore('cems-lecture-files');
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});
function val(v){if(!v)return null;if(v.stringValue!==undefined)return v.stringValue;if(v.integerValue!==undefined)return Number(v.integerValue);if(v.booleanValue!==undefined)return v.booleanValue;return null}
function fields(d){return Object.fromEntries(Object.entries(d.fields||{}).map(([k,v])=>[k,val(v)]))}
async function firestore(path,token){const r=await fetch('https://firestore.googleapis.com/v1/projects/'+PROJECT+'/databases/(default)/documents/'+path,{headers:{authorization:'Bearer '+token}});if(!r.ok)throw new Error(r.status===404?'المحاضرة أو الحساب غير موجود.':'تعذر قراءة بيانات المحاضرة.');return r.json()}
export default async request=>{
 try{
  if(request.method!=='POST')return json({error:'طريقة الطلب غير مدعومة.'},405);
  const key=process.env.GEMINI_API_KEY;
  if(!key)return json({error:'مفتاح الذكاء الاصطناعي غير مضبوط في Netlify.'},503);
  const token=(request.headers.get('authorization')||'').replace(/^Bearer\\s+/i,'');
  if(!token)return json({error:'سجّل الدخول من جديد.'},401);
  const body=await request.json();
  const apiKey=String(body.firebaseApiKey||'');
  if(!apiKey)return json({error:'إعداد التحقق من الحساب غير مكتمل.'},503);
  const vr=await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key='+encodeURIComponent(apiKey),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({idToken:token})});
  const identity=await vr.json(),account=identity.users?.[0];
  if(!vr.ok||!account?.localId)return json({error:'جلسة الدخول غير صالحة. سجّل الدخول مجدداً.'},401);
  const lectureId=String(body.lectureId||'').replace(/[^a-zA-Z0-9_-]/g,'');
  if(!lectureId)return json({error:'معرّف المحاضرة غير صالح.'},400);
  const user=fields(await firestore('cems_v2_users/'+encodeURIComponent(account.localId),token));
  if((user.role||'student')!=='student')return json({error:'الميزة متاحة للطلاب فقط.'},403);
  const lecture=fields(await firestore('cems_v2_lectures/'+lectureId,token));
  if(!user.departmentId||String(user.departmentId)!==String(lecture.departmentId)||String(user.year)!==String(lecture.year))return json({error:'ما عندك صلاحية للمحاضرة دي.'},403);
  const path=String(lecture.storagePath||'');
  if(!path.startsWith('lectures/'))return json({error:'ملف المحاضرة غير موجود.'},404);
  const meta=await store.get('_meta/'+encodeURIComponent(path),{type:'json'});
  if(!meta)return json({error:'بيانات الملف غير موجودة.'},404);
  const filename=String(meta.fileName||lecture.fileName||'').toLowerCase();
  if(String(meta.contentType||lecture.mimeType||'').toLowerCase()!=='application/pdf'&&!filename.endsWith('.pdf'))return json({error:'حالياً التلخيص متاح لملفات PDF فقط.'},415);
  const blob=await store.get(path,{type:'blob'});
  if(!blob)return json({error:'ملف المحاضرة غير موجود.'},404);
  const bytes=Buffer.from(await blob.arrayBuffer());
  if(bytes.length>20*1024*1024)return json({error:'حجم الملف أكبر من 20MB.'},413);
  const prompt='اقرأ ملف المحاضرة المرفق، واكتب شرحاً تعليمياً منظماً بالعربية السودانية السهلة. لا تخترع معلومات غير موجودة. استخدم الأقسام: فكرة المحاضرة، ملخص النقاط، شرح مبسط، المصطلحات الإنجليزية ومعانيها، القوانين والمعادلات مع شرح الرموز، خمسة أسئلة مراجعة وإجاباتها. اذكر بوضوح أي صفحات غير مقروءة. عنوان المحاضرة: '+String(lecture.title||filename);
  const ai=await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key='+encodeURIComponent(key),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({contents:[{role:'user',parts:[{text:prompt},{inline_data:{mime_type:'application/pdf',data:bytes.toString('base64')}}]}],generationConfig:{temperature:0.3,maxOutputTokens:7000}})});
  const result=await ai.json();
  if(!ai.ok)return json({error:ai.status===429?'خدمة الذكاء الاصطناعي مشغولة. جرّب لاحقاً.':(result.error?.message||'تعذر تحليل المحاضرة.')},502);
  const answer=(result.candidates?.[0]?.content?.parts||[]).map(p=>p.text||'').join('').trim();
  if(!answer)return json({error:'ما وصلنا شرح من الذكاء الاصطناعي.'},502);
  return json({answer,title:lecture.title||filename});
 }catch(e){return json({error:e.message||'حصل خطأ أثناء التلخيص.'},500)}
};
