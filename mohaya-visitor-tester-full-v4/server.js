// server.js — Mohaya Visitor Pass (WhatsApp/SMS + Arabic logs + approvals)
const express = require('express');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

// ---- Config ----
const BASE_URL    = process.env.BASE_URL    || '';    // e.g. "http://192.168.1.50:3000"
const PORTAL_PIN  = process.env.PORTAL_PIN  || '';    // e.g. "2468"
const MANAGER_PIN = process.env.MANAGER_PIN || '';    // e.g. "1357"

// ---- Twilio (SMS or WhatsApp Sandbox) ----
let twilioClient = null;
const TWILIO_SID   = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN  || '';
const TWILIO_FROM  = process.env.TWILIO_FROM        || ''; // used for SMS mode
const USE_WHATSAPP = process.env.USE_WHATSAPP === '1';     // if 1 -> use WA sandbox
const WA_SANDBOX   = 'whatsapp:+14155238886';              // Twilio WA Sandbox sender

if (TWILIO_SID && TWILIO_TOKEN) {
  try { twilioClient = require('twilio')(TWILIO_SID, TWILIO_TOKEN); }
  catch { twilioClient = null; }
}

const MANAGER_PHONES  = (process.env.MANAGER_PHONES  || '').split(',').map(s=>s.trim()).filter(Boolean);
const SECURITY_PHONES = (process.env.SECURITY_PHONES || '').split(',').map(s=>s.trim()).filter(Boolean);

function smsEnabled(){ return !!twilioClient; }

// One function for both SMS and WhatsApp
async function sendSMS(toE164, body){
  if (!twilioClient) { console.log('[MSG] disabled'); return {ok:false, reason:'twilio-disabled'}; }
  const from = USE_WHATSAPP ? WA_SANDBOX : TWILIO_FROM;
  const dest = USE_WHATSAPP ? `whatsapp:${toE164}` : toE164;
  try {
    const m = await twilioClient.messages.create({ from, to: dest, body });
    console.log('[MSG] sent', m.sid, 'to', dest);
    return {ok:true, sid:m.sid};
  } catch (e) {
    console.error('[MSG] error to', dest, e.message);
    return {ok:false, error:e.message};
  }
}

// ---- App wiring ----
app.use(express.json({limit:'5mb'}));
app.use(express.urlencoded({extended:true}));

// Gate protected portals (simple query PIN)
app.get('/portal.html', (req,res,next)=>{
  if (!PORTAL_PIN || req.query.pin === PORTAL_PIN) return next();
  return res.status(403).send('<h3>Security Portal</h3><p>Access denied.</p>');
});
app.get('/manager.html', (req,res,next)=>{
  if (!MANAGER_PIN || req.query.pin === MANAGER_PIN) return next();
  return res.status(403).send('<h3>Manager</h3><p>Access denied.</p>');
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// ---- DB helpers ----
function loadDB(){
  try { return JSON.parse(fs.readFileSync(DATA_FILE,'utf8')); }
  catch(e){ return { passes: [], guests: [], seqByDay: {}, notifications: [], logs: [] }; }
}
function saveDB(db){ fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)); }
function todayKey(){ const d=new Date(); const y=d.getFullYear(), m=String(d.getMonth()+1).padStart(2,'0'), day=String(d.getDate()).padStart(2,'0'); return `${y}${m}${day}`; }
function nextDailyRef(db){ const key=todayKey(); const n=(db.seqByDay[key]||0)+1; db.seqByDay[key]=n; return `${key}-${String(n).padStart(3,'0')}`; }
function randToken(len=14){ const a='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'; let s=''; for(let i=0;i<len;i++) s+=a[Math.floor(Math.random()*a.length)]; return s; }
function needsApproval(passBody, guests){
  if (passBody.overnight || passBody.after_hours || (passBody.notes && passBody.notes.trim().length>0)) return true;
  return (guests||[]).some(g => g.request && (g.request.type || g.request.details));
}
function baseUrl(req){ return BASE_URL || (req.headers['x-forwarded-proto']||req.protocol)+'://'+req.get('host'); }

// ---- Notifications + Logs (English + Arabic) ----
function notify(db, target, message, meta={}) {
  if (!target) return;
  db.notifications.push({ id: uuidv4(), target, message, meta, created_at: new Date().toISOString(), read:false });
}

function ensureLogs(db){ if(!db.logs) db.logs = []; }
function logEvent(db, type, meta, lang='en'){
  ensureLogs(db);
  const msgEn = renderLogMessage(type, meta, 'en');
  const msgAr = renderLogMessage(type, meta, 'ar');
  db.logs.push({ id: uuidv4(), ts: new Date().toISOString(), type, meta, message_en: msgEn, message_ar: msgAr });
}

function renderLogMessage(type, meta, lang){
  const L = {
    en:{
      created:   m=>`Pass ${m.dailyRef} created for villa ${m.villa} (${m.start} → ${m.end}).`,
      pending:   m=>`Pass ${m.dailyRef} awaiting approval (${(m.reasons||[]).join(', ')||'no reasons'}).`,
      approved:  m=>`Pass ${m.dailyRef} approved.`,
      rejected:  m=>`Pass ${m.dailyRef} rejected${m.note?`: ${m.note}`:''}.`,
      check_in:  m=>`Guest ${m.guest} checked IN for pass ${m.dailyRef}.`,
      check_out: m=>`Guest ${m.guest} checked OUT for pass ${m.dailyRef}.`,
      denied:    m=>`Guest ${m.guest} was DENIED for pass ${m.dailyRef}${m.note?`: ${m.note}`:''}.`
    },
    ar:{
      created:   m=>`تم إنشاء تصريح ${m.dailyRef} للفيلا ${m.villa} (${m.start} → ${m.end}).`,
      pending:   m=>`تصريح ${m.dailyRef} بانتظار الموافقة (${(m.reasons||[]).join('، ')||'بدون أسباب'}).`,
      approved:  m=>`تمت الموافقة على التصريح ${m.dailyRef}.`,
      rejected:  m=>`تم رفض التصريح ${m.dailyRef}${m.note?`: ${m.note}`:''}.`,
      check_in:  m=>`تم دخول الضيف ${m.guest} لتصريح ${m.dailyRef}.`,
      check_out: m=>`تم خروج الضيف ${m.guest} لتصريح ${m.dailyRef}.`,
      denied:    m=>`تم رفض دخول الضيف ${m.guest} لتصريح ${m.dailyRef}${m.note?`: ${m.note}`:''}.`
    }
  }[lang] || {};
  const f = L[type] || (()=>`${type}`);
  return f(meta||{});
}

function reasonListFrom(pass, guestRequests){
  const reasons=[];
  if(pass.overnight) reasons.push('Overnight');
  if(pass.after_hours) reasons.push('After-hours');
  if(pass.notes) reasons.push('Special notes');
  if (guestRequests && guestRequests.length) reasons.push('Guest requests');
  return reasons;
}

// ---- Routes ----

// Root
app.get('/', (_req,res)=> res.send('Mohaya Visitor Pass running. Open /resident.html'));

// Create pass
app.post('/api/passes', async (req,res)=>{
  const db=loadDB();
  const b=req.body||{};
  if (!(b.villa>=200 && b.villa<=400)) return res.status(400).json({error:'Villa must be 200–400'});
  if (!b.date || !b.start || !b.end) return res.status(400).json({error:'Date/start/end are required'});
  const guestsIn = Array.isArray(b.guests)? b.guests.filter(g=>g && g.name && g.name.trim()) : [];
  if (guestsIn.length===0) return res.status(400).json({error:'At least one guest name is required'});

  const passId = uuidv4();
  const dailyRef = nextDailyRef(db);
  const startISO = new Date(`${b.date}T${b.start}:00`).toISOString();
  const endISO   = new Date(`${b.date}T${b.end}:00`).toISOString();
  const status = needsApproval(b, guestsIn) ? 'pending' : 'approved';

  const pass = {
    id: passId, daily_ref: dailyRef, villa: b.villa, start_at: startISO, end_at: endISO,
    overnight: !!b.overnight, after_hours: !!b.after_hours, notes: b.notes||'',
    resident_name: b.resident_name||'', resident_phone: b.resident_phone||'', resident_email: b.resident_email||'',
    lang: b.lang||'en', signature: b.signature||null, status, approval_note:'', created_at: new Date().toISOString()
  };
  db.passes.push(pass);

  const outGuests = [];
  for (const g of guestsIn){
    const gu = {
      id: uuidv4(), pass_id: passId, full_name: g.name.trim(),
      id_doc: g.id||'', phone: g.phone||'', plate: g.plate||'',
      request: { type: (g.requestType||''), details: (g.requestDetails||'') },
      token: randToken(), state:'pending', state_at:null, state_by:null, deny_note:''
    };
    db.guests.push(gu);
    outGuests.push(gu);
  }

  // Log + notify
  const guestRequests = outGuests.filter(g=>g.request && (g.request.type || g.request.details));
  const reasons = reasonListFrom(pass, guestRequests);
  logEvent(db, status==='pending'?'pending':'created', {
    dailyRef, villa: pass.villa, start: pass.start_at, end: pass.end_at, reasons
  }, pass.lang);

  const target = pass.resident_email || pass.resident_phone;
  notify(db, target, `Your visitor pass ${dailyRef} has been submitted and is ${status}.`, {passId, status});

  // WhatsApp/SMS to resident + managers
  if (smsEnabled() && pass.resident_phone){
    const body = pass.lang==='ar'
      ? `تم تقديم تصريح الزائر ${dailyRef}${status==='pending'?' وبانتظار الموافقة':''}.`
      : `Your visitor pass ${dailyRef} has been submitted${status==='pending'?' and is pending approval':''}.`;
    await sendSMS(pass.resident_phone, body);
  }
  if (smsEnabled() && MANAGER_PHONES.length){
    const body = `New pass ${dailyRef} (villa ${pass.villa}) ${status}.`;
    for (const n of MANAGER_PHONES){ await sendSMS(n, body); }
  }

  saveDB(db);
  const base = baseUrl(req);
  res.json({
    passId, dailyRef, status,
    guests: outGuests.map(x=>({ id:x.id, name:x.full_name, token:x.token, link:`${base}/v/g/${x.token}` }))
  });
});

// Security search
app.get('/api/portal/search', (req,res)=>{
  const db=loadDB();
  const q=(req.query.q||'').toLowerCase(); const date=req.query.date||'';
  let passes=db.passes; if(date) passes=passes.filter(p=>p.start_at.startsWith(date));
  const items=[];
  for(const p of passes){
    const gs = db.guests.filter(g=>g.pass_id===p.id);
    for(const g of gs){
      if(!q || g.full_name.toLowerCase().includes(q) || (p.daily_ref||'').toLowerCase().includes(q) || String(p.villa).includes(q)){
        items.push({ passId:p.id, dailyRef:p.daily_ref, villa:p.villa, start_at:p.start_at, end_at:p.end_at, status:p.status,
                     guest:{ id:g.id, name:g.full_name, state:g.state, token:g.token, request:g.request } });
      }
    }
  }
  res.json({items});
});

// Guest viewer JSON
app.get('/api/guest/:token', (req,res)=>{
  const db=loadDB(); const g=db.guests.find(x=>x.token===req.params.token);
  if(!g) return res.status(404).json({error:'guest not found'});
  const p=db.passes.find(p=>p.id===g.pass_id);
  res.json({guest:g, pass:p});
});

// Guest state change
app.post('/api/guest/:id/check', async (req,res)=>{
  const db=loadDB(); const g=db.guests.find(x=>x.id===req.params.id);
  if(!g) return res.status(404).json({error:'guest not found'});
  const a=(req.body.action||'').toLowerCase();
  if(!['in','out','deny'].includes(a)) return res.status(400).json({error:'invalid action'});
  g.state = a==='in'?'checked_in':a==='out'?'checked_out':'denied';
  g.state_at = new Date().toISOString(); g.deny_note = (a==='deny')?(req.body.note||''):''; saveDB(db);

  // logs + sms
  const p = db.passes.find(pp=>pp.id===g.pass_id);
  const dailyRef = p ? p.daily_ref : '';
  const type = a==='in'?'check_in':a==='out'?'check_out':'denied';
  logEvent(db, type, { dailyRef, guest: g.full_name, note: g.deny_note||'' }, p?.lang||'en');

  if (smsEnabled() && p && p.resident_phone){
    const body = (p.lang==='ar')
      ? (a==='in' ? `تم دخول ${g.full_name} لتصريح ${dailyRef}.`
                  : a==='out' ? `تم خروج ${g.full_name} لتصريح ${dailyRef}.`
                              : `تم رفض دخول ${g.full_name} لتصريح ${dailyRef}${g.deny_note?`: ${g.deny_note}`:''}.`)
      : (a==='in' ? `${g.full_name} checked IN (${dailyRef}).`
                  : a==='out'? `${g.full_name} checked OUT (${dailyRef}).`
                             : `${g.full_name} was DENIED (${dailyRef})${g.deny_note?`: ${g.deny_note}`:''}.`);
    await sendSMS(p.resident_phone, body);
  }
  if (smsEnabled() && SECURITY_PHONES.length){
    const body = `SECURITY: ${g.full_name} ${a.toUpperCase()} (${dailyRef}).`;
    for (const n of SECURITY_PHONES){ await sendSMS(n, body); }
  }
  res.json({ok:true, guest:g});
});

// Manager approvals
app.get('/api/approvals/pending', (req,res)=>{
  const db=loadDB();
  const items=db.passes.filter(p=>p.status==='pending').map(p=>{
    const gs=db.guests.filter(g=>g.pass_id===p.id);
    const reasons = reasonListFrom(p, gs.filter(g=>g.request && (g.request.type || g.request.details)));
    const guestRequests = gs.filter(g=>g.request && (g.request.type || g.request.details)).map(g=>({name:g.full_name, ...g.request}));
    return { id:p.id, dailyRef:p.daily_ref, villa:p.villa, start_at:p.start_at, end_at:p.end_at,
             guest_count:gs.length, notes:p.notes||'', reasons, guest_requests: guestRequests };
  });
  res.json({items});
});

app.post('/api/passes/:id/approve', async (req,res)=>{
  const db=loadDB(); const p=db.passes.find(x=>x.id===req.params.id);
  if(!p) return res.status(404).json({error:'not found'});
  const st=(req.body.status||'').toLowerCase(); if(!['approved','rejected'].includes(st)) return res.status(400).json({error:'invalid status'});
  p.status=st; p.approval_note=req.body.note||''; saveDB(db);

  const reasons = reasonListFrom(p, []);
  logEvent(db, p.status==='approved'?'approved':'rejected', { dailyRef:p.daily_ref, villa:p.villa, note:p.approval_note, reasons }, p.lang);

  const target = p.resident_email || p.resident_phone;
  notify(db, target, `Your visitor pass ${p.daily_ref} was ${st}. ${p.approval_note?('Note: '+p.approval_note):''}`, {passId:p.id, status:st});

  if (smsEnabled() && p.resident_phone){
    const body = p.lang==='ar'
      ? (p.status==='approved'
          ? `تمت الموافقة على تصريح ${p.daily_ref}.`
          : `تم رفض تصريح ${p.daily_ref}${p.approval_note?`: ${p.approval_note}`:''}.`)
      : (p.status==='approved'
          ? `Your pass ${p.daily_ref} was approved.`
          : `Your pass ${p.daily_ref} was rejected${p.approval_note?`: ${p.approval_note}`:''}.`);
    await sendSMS(p.resident_phone, body);
  }
  if (smsEnabled() && MANAGER_PHONES.length){
    const body = `Pass ${p.daily_ref} ${p.status}.`;
    for (const n of MANAGER_PHONES){ await sendSMS(n, body); }
  }
  res.json({ok:true, pass:p});
});

// Notifications API
app.get('/api/notifications', (req,res)=>{
  const db=loadDB(); const target=(req.query.to||'').trim();
  if(!target) return res.json({items:[]});
  const items=db.notifications.filter(n=>n.target===target).sort((a,b)=>a.created_at<b.created_at?1:-1);
  res.json({items});
});

// Logs API + CSV
app.get('/api/logs', (req,res)=>{
  const db = loadDB(); const limit = Math.min(1000, +(req.query.limit||200)); const out = db.logs.slice(-limit).reverse(); res.json({items: out});
});
app.get('/api/logs.csv', (req,res)=>{
  const db = loadDB(); const rows = [['ts','type','dailyRef','villa','guest','message_en','message_ar']];
  for (const l of db.logs){ const m=l.meta||{}; rows.push([l.ts, l.type, m.dailyRef||'', m.villa||'', m.guest||'', l.message_en||'', l.message_ar||'']); }
  res.setHeader('Content-Type','text/csv; charset=utf-8');
  res.send(rows.map(r=>r.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n'));
});

// Viewer route
app.get('/v/g/:token', (_req,res)=> res.sendFile(path.join(__dirname,'public','viewer.html')));

// Start
app.listen(PORT, ()=> console.log('Mohaya tester running on http://localhost:'+PORT));

