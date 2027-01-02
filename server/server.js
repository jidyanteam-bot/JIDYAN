/* JIDYAN sync server — one Node.js file, no dependencies.
 * Connects the three apps: management (admin), staff, and the trainee/researcher portal.
 *   PORT=8080 DATA_DIR=./data node server.js
 * Data is kept in DATA_DIR/db.json (+ DATA_DIR/files/), written atomically. Put it behind HTTPS (see README).
 */
"use strict";
const http=require("http"),fs=require("fs"),path=require("path"),crypto=require("crypto");
const PORT=+process.env.PORT||8080,DATA=path.resolve(process.env.DATA_DIR||path.join(__dirname,"data")),WEB=path.join(__dirname,"web");
const MAX_BODY=40*1024*1024,SES_TTL=30*24*3600e3;
/* library files (books, videos, audio) are streamed to DATA_DIR/lib, never held in memory; LIB_MAX_MB caps one file */
const LIB=path.join(DATA,"lib"),LIB_MAX=(+process.env.LIB_MAX_MB||1024)*1024*1024;
fs.mkdirSync(path.join(DATA,"files"),{recursive:true});fs.mkdirSync(LIB,{recursive:true});

/* ---------- storage ---------- */
const EMPTY=()=>({v:1,users:{},sessions:{},members:{},docs:{},pkgs:{},seq:{},audit:[],catalog:null});
let DB=EMPTY();try{DB={...EMPTY(),...JSON.parse(fs.readFileSync(path.join(DATA,"db.json"),"utf8"))}}catch(e){if(e.code!=="ENOENT"){console.error("db.json unreadable:",e.message);process.exit(1)}}
let saveT=null;
function persist(now){clearTimeout(saveT);const w=()=>{const f=path.join(DATA,"db.json"),tmp=f+".tmp";fs.writeFileSync(tmp,JSON.stringify(DB));fs.renameSync(tmp,f)};if(now)w();else saveT=setTimeout(w,300)}
process.on("SIGTERM",()=>{persist(true);process.exit(0)});process.on("SIGINT",()=>{persist(true);process.exit(0)});
const col=c=>DB.docs[c]||(DB.docs[c]={});
const fileP=k=>path.join(DATA,"files",crypto.createHash("sha256").update(k).digest("hex")+".json");

/* ---------- helpers ---------- */
const rid=(n=16)=>crypto.randomBytes(n).toString("hex");
const now=()=>Date.now();
const year=()=>new Date().getFullYear();
const norm=u=>String(u||"").trim().toLowerCase().replace(/\s+/g,"");
const UNRE=/^[\p{L}\p{N}_.-]{3,24}$/u;
function hashPw(pw,salt=rid(16)){return {s:salt,h:crypto.scryptSync(String(pw),salt,32).toString("hex")}}
function pwOk(u,pw){if(!u||!u.pw)return false;const h=crypto.scryptSync(String(pw),u.pw.s,32);return crypto.timingSafeEqual(h,Buffer.from(u.pw.h,"hex"))}
function nextNo(prefix){const k=prefix+year();DB.seq[k]=(+DB.seq[k]||0)+1;return prefix+"-"+year()+"-"+String(DB.seq[k]).padStart(4,"0")}
function audit(who,act,col,id,txt,app){DB.audit.unshift({at:now(),who,act,col:col||"",id:id||"",txt:String(txt||"").slice(0,200),app:app||""});if(DB.audit.length>5000)DB.audit.length=5000}

/* org helpers: roles come from the org document (written only by admins) */
const org=()=>col("org").jedian||{people:[]};
const P=id=>(org().people||[]).find(p=>p.id===id);
const isTop=p=>!!p&&(!p.m||!P(p.m));
const isAdminP=pid=>{const p=P(pid);return !!p&&(isTop(p)||p.role==="admin")};
function above(a,b){let x=P(P(b)?.m),g=0;while(x&&g++<80){if(x.id===a)return true;x=P(x.m)}return false}
const hasReports=pid=>(org().people||[]).some(p=>p.m===pid);
const PDEF={verify:"dir",enroll:"rg",cert:"ci",research:"pm"};
function handler(k){const pt=col("jportal").pt||{},id=(pt.cfg||{})[k]||PDEF[k];if(P(id))return id;return (org().people||[]).find(isTop)?.id||""}
/* organisational structure: positions (org.pos) inside units (org.units: top / office / dept) */
const posById=id=>(org().pos||[]).find(q=>q.id===id),unitById=id=>(org().units||[]).find(x=>x.id===id),officeOf=x=>x?(x.k==="dept"?unitById(x.up):x):null;
const lvlP=pid=>{const p=P(pid);if(!p)return "";const q=p.pos&&posById(p.pos);return q?q.lvl:(isTop(p)?"gm":"")};
const isMgmt=pid=>isAdminP(pid)||["gm","ed","head","mgr"].includes(lvlP(pid));
const unitP=pid=>{const p=P(pid),q=p&&p.pos&&posById(p.pos);return q?q.unit:""};
const canRecruitP=pid=>{if(isAdminP(pid))return true;const q=posById(P(pid)?.pos||"");if(!q)return false;const x=unitById(q.unit);return x?.key==="rec"||(q.lvl==="head"&&officeOf(x)?.fam==="hr")};
function posBossS(o,id){const L=o.pos||[];let x=L.find(q=>q.id===id),g=0;while(x&&x.up&&g++<20){x=L.find(q=>q.id===x.up);if(!x)break;const h=(o.people||[]).find(p=>p.pos===x.id);if(h)return h.id}return (o.people||[]).find(isTop)?.id||""}
const posFree=(o,q)=>Math.max(0,(+q.seats||1)-(o.people||[]).filter(p=>p.pos===q.id).length);
/* needs between departments: requester -> executive director -> general manager -> target unit */
function needOk(pid,old,nw){if(nw===null)return false;const L=lvlP(pid);
 if(!old){if(nw.from!==pid||!["ed","gm"].includes(nw.st)||(L==="ed"&&nw.st!=="gm"))return false;return nw.k==="seats"?canRecruitP(pid):isMgmt(pid)}
 if(["from","k","to","at"].some(k=>JSON.stringify(old[k])!==JSON.stringify(nw[k])))return false;
 const part=old.from===pid||isMgmt(pid);if(nw.st===old.st)return part;
 if(nw.st==="cancel")return old.from===pid&&["ed","gm"].includes(old.st);
 if(old.st==="ed")return L==="ed"&&["gm","rej"].includes(nw.st);
 if(["open","prog"].includes(old.st)&&["prog","done"].includes(nw.st)){const pu=unitP(pid),tu=unitById(nw.to);return L==="ed"||pu===nw.to||(!!tu&&tu.up===pu)}
 return false}
function ptAllowed(pid){if(isAdminP(pid)||hasReports(pid))return true;
 for(const k of ["verify","enroll","cert","research","ilm","news"]){const h=handler(k);if(h===pid||above(pid,h))return true}
 const pt=col("jportal").pt||{};return Object.values(pt.reqs||{}).some(r=>r.rv===pid)}
const canCert=pid=>isAdminP(pid)||["issue","approve"].includes(P(pid)?.cert);

/* ---------- HTTP plumbing ---------- */
function send(res,code,obj,hdr){const b=obj===undefined?"":JSON.stringify(obj);res.writeHead(code,{"Content-Type":"application/json; charset=utf-8","Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"Authorization, Content-Type, X-App, X-Name, Range","Access-Control-Expose-Headers":"Content-Range, Accept-Ranges, Content-Length","Access-Control-Allow-Methods":"GET, POST, PUT, PATCH, DELETE, OPTIONS","Cache-Control":"no-store",...(hdr||{})});res.end(b)}
const E=(res,code,msg,extra)=>send(res,code,{error:msg,...(extra||{})});
/* placement-test & mastery-quiz answer keys (jr_bank.json) and grading (jr_grade.js), shared with the apps */
let JRB=null,jrGradeB=null;try{JRB=JSON.parse(fs.readFileSync(path.join(__dirname,"jr_bank.json"),"utf8"));jrGradeB=require("./jr_grade.js")}catch(e){JRB=null}
function body(req){return new Promise((ok,no)=>{let n=0;const ch=[];req.on("data",c=>{n+=c.length;if(n>MAX_BODY){no(Object.assign(new Error("too large"),{code:413}));req.destroy();return}ch.push(c)});req.on("end",()=>{if(!n)return ok({});try{ok(JSON.parse(Buffer.concat(ch).toString("utf8")))}catch(e){no(Object.assign(new Error("bad json"),{code:400}))}});req.on("error",no)})}
const tokOf=(req,u)=>{const h=req.headers.authorization||"";return h.startsWith("Bearer ")?h.slice(7):(u.searchParams.get("tok")||"")};
function staff(req,u){const t=tokOf(req,u),s=t&&DB.sessions[t];if(!s||s.exp<now())return null;const usr=DB.users[s.uid];if(!usr||usr.st!=="active")return null;s.exp=now()+SES_TTL;return {tok:t,u:usr,pid:usr.pid,adm:isAdminP(usr.pid),app:s.app}}
function member(req,u){const t=tokOf(req,u);if(!t)return null;const h=crypto.createHash("sha256").update(t).digest("hex");return Object.values(DB.members).find(m=>m.th===h)||null}
const pub=usr=>({id:usr.id,u:usr.u,pid:usr.pid||"",no:usr.no||"",st:usr.st,role:isAdminP(usr.pid)?"admin":"staff",created:usr.created,lastIn:usr.lastIn||0,note:usr.note||""});

/* ---------- live events (SSE) ---------- */
const CLIENTS=new Set();
function sse(req,res,who){res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store","Connection":"keep-alive","Access-Control-Allow-Origin":"*","X-Accel-Buffering":"no"});res.write("retry: 3000\n\n");
 const c={res,who};CLIENTS.add(c);const ka=setInterval(()=>res.write(": ka\n\n"),25000);req.on("close",()=>{clearInterval(ka);CLIENTS.delete(c)})}
function emit(ev,filter){const m="data: "+JSON.stringify(ev)+"\n\n";for(const c of CLIENTS){try{if(filter(c.who))c.res.write(m)}catch(e){}}}

/* access rules per collection */
function canRead(w,c,id,d){if(!w||w.kind!=="staff")return false;const pid=w.pid;if(w.adm)return true;
 switch(c){case "org":case "jcerts":return true;
  case "jtasks":return !d||d.who===pid||d.by===pid||above(pid,d.who);
  case "jportal":return ptAllowed(pid);
  case "jstaff":return id===pid;
  case "jsreq":return !d||d.from===pid||above(pid,d.from);
  case "jneed":return !d||d.from===pid||isMgmt(pid);
  case "jlsub":return !d||d.from===pid||above(pid,d.from)||ptAllowed(pid);
  case "jjoin":return false;
  default:return false}}
/* trainers' lectures and courses: the author submits or withdraws; a portal manager other than the author decides */
function lsubOk(pid,old,nw){if(nw===null)return !!old&&old.from===pid&&["new","revise"].includes(old.st);
 if(nw.from===pid&&(!old||(old.from===pid&&["new","revise"].includes(old.st))))return nw.st==="new"&&!nw.dec;
 return !!old&&old.st==="new"&&old.from!==pid&&nw.from===old.from&&ptAllowed(pid)&&["ok","revise","rejected"].includes(nw.st)}
/* a library file already published in the portal catalogue */
function libUsed(id){const pt=col("jportal").pt||{};return (pt.lib||[]).some(x=>x&&x.src&&x.src.id===id)}
function readable(w,c,id,d){return canRead(w,c,id,d)}
function canWrite(w,c,id,old,nw){const pid=w.pid;if(w.adm)return c!=="jjoin";
 switch(c){case "org":return true; /* non-admins cannot change people or identity — enforced in put() */
  case "jtasks":{const ok=d=>!d||d.who===pid||d.by===pid||above(pid,d.who);return ok(old)&&(nw===null?(!old||(old.by===pid&&old.src!=="auto")||above(pid,old.who)):ok(nw))}
  case "jcerts":return canCert(pid);
  case "jportal":return ptAllowed(pid);
  case "jstaff":return id===pid;
  case "jneed":return needOk(pid,old,nw);
  case "jlsub":return lsubOk(pid,old,nw);
  case "jsreq":if(nw===null)return false;if(old&&old.from!==pid)return false;if(nw.from!==pid)return false;if(old&&old.st!=="new")return false;return ["new","cancel"].includes(nw.st);
  default:return false}}
function put(w,c,id,nw,app){const C=col(c),old=C[id]||null;
 if(nw!==null&&(typeof nw!=="object"||Array.isArray(nw)))return [400,"bad doc"];
 if(!canWrite(w,c,id,old,nw))return [403,"forbidden"];
 if(c==="org"&&nw){nw={...nw};const o=old||{};if(!w.adm){["people","name","about","name_en","about_en","units","pos","jobs"].forEach(k=>{if(k in o)nw[k]=o[k];else delete nw[k]})}
  if(!w.adm)nw.pf=pfGuard(w,o.pf||{},nw.pf||{},o.people||[]);
  nw.people=(nw.people||[]).map(p=>{const q={...p};delete q.pw;delete q.pinh;const usr=Object.values(DB.users).find(x=>x.pid===q.id);if(usr){q.no=usr.no;q.u=usr.u}else{delete q.u}return q})}
 if(nw===null)delete C[id];else C[id]={...nw,id:nw.id||id};
 const by=P(w.pid)?.n||w.u?.u||"";
 audit(by,nw===null?"delete":old?"update":"create",c,id,summ(c,nw||old),app||w.app);
 persist();
 const d=nw===null?null:C[id];
 emit({t:"doc",c,id,d},cw=>cw.kind==="staff"&&readable(cw,c,id,d||old));
 if(c==="org"||c==="jportal")emit({t:"acl"},cw=>cw.kind==="staff");
 return [200,d]}
/* performance & governance: what a non-admin may change. Employees write their own self-appraisal,
   acknowledgement and conflict-of-interest declaration; managers appraise people who report to them (directly or not);
   a manager may propose targets and enter manual KPI values, but approval, management reviews, attestations,
   the RACI matrix and snapshots stay with the administration. */
function pfGuard(w,op,np,people){const me=w.pid,R={...op},up=id=>(people.find(p=>p.id===id)||{}).m,below=id=>{let x=up(id),g=0;while(x&&g++<80){if(x===me)return true;x=up(x)}return false},mgr=people.some(p=>p.m===me);
 R.coi={...(op.coi||{})};if(np.coi&&np.coi[me])R.coi[me]=np.coi[me];
 R.appr={...(op.appr||{})};for(const [id,a] of Object.entries(np.appr||{})){if(!a||typeof a!=="object")continue;const prev=R.appr[id];
  if(a.who===me){const b=prev?{...prev}:{id,who:me,cyc:a.cyc,st:"draft",comp:{},self:{}};b.self=a.self||{};b.sc=String(a.sc||"").slice(0,800);
   if(!prev||prev.st==="draft"||prev.st==="self")b.st="self";else if(prev.st==="mgr"&&a.st==="ack"){b.st="ack";b.ackAt=Date.now()}b.at=Date.now();R.appr[id]=b}
  else if(below(a.who)){const b={...(prev||{}),...a,by:me,self:prev?.self||{},sc:prev?.sc||""};if(prev?.st==="ack")continue;R.appr[id]=b}}
 if(mgr){R.tg={...(op.tg||{})};for(const [k,v] of Object.entries(np.tg||{})){const o=(op.tg||{})[k];if(JSON.stringify(o)===JSON.stringify(v))continue;R.tg[k]={...v,ok:0,by:me}}
  R.man={...(op.man||{}),...(np.man||{})};const ids=new Set((op.cus||[]).map(c=>c.id));R.cus=[...(op.cus||[]).map(c=>(np.cus||[]).find(x=>x.id===c.id)||c),...(np.cus||[]).filter(c=>!ids.has(c.id))].slice(0,100)}
 const seen=new Set((op.hist||[]).map(h=>h.at+"|"+h.by));R.hist=[...(np.hist||[]).filter(h=>h&&!seen.has(h.at+"|"+h.by)&&h.by===me).slice(0,20),...(op.hist||[])].slice(0,300);
 return R}
function summ(c,d){if(!d)return "";if(c==="jtasks")return (d.title||"")+(d.status?" · "+d.status:"");if(c==="jcerts")return (d.no||"")+" "+(d.trainee||"");if(c==="jlsub")return ((d.item||d.course||{}).t||"")+" · "+(d.st||"");if(c==="jsreq"||c==="jneed")return (d.title||"")+" · "+(d.st||"");if(c==="jstaff")return "profile";return ""}

/* ---------- backup ---------- */
const BK={};
function tarHead(name,size){const h=Buffer.alloc(512),o=(v,at,n)=>h.write(v.toString(8).padStart(n-1,"0")+"\0",at,"latin1");
 h.write(name,0,100,"utf8");o(0o600,100,8);o(0,108,8);o(0,116,8);o(size,124,12);o(Math.floor(now()/1000),136,12);h.write("        ",148,"latin1");h.write("0",156,"latin1");h.write("ustar\x0000",257,"latin1");
 let c=0;for(const b of h)c+=b;h.write(c.toString(8).padStart(6,"0")+"\0 ",148,"latin1");return h}
/* db.json (without login sessions) + files/ + lib/: unpack into DATA_DIR of any JIDYAN server to restore */
async function backup(res){const db=Buffer.from(JSON.stringify({...DB,sessions:{}}),"utf8"),L=[];
 for(const d of ["files","lib"])for(const n of fs.readdirSync(path.join(DATA,d)))if(!/\.(part|tmp)$/.test(n))L.push({n:d+"/"+n,f:path.join(DATA,d,n),s:fs.statSync(path.join(DATA,d,n)).size});
 const pad=n=>(512-n%512)%512,total=[db.length,...L.map(x=>x.s)].reduce((a,n)=>a+512+n+pad(n),1024);
 let gone=false,wake=null;res.on("close",()=>{gone=true;if(wake)wake()});res.on("drain",()=>{if(wake)wake()});
 const out=async b=>{if(gone)throw Error("gone");if(!res.write(b)&&!gone)await new Promise(ok=>{wake=ok});wake=null};
 res.writeHead(200,{"Content-Type":"application/x-tar","Content-Length":total,"Content-Disposition":'attachment; filename="jidyan-backup-'+new Date().toISOString().slice(0,10)+'.tar"',"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
 try{await out(tarHead("db.json",db.length));for(let i=0;i<db.length;i+=262144)await out(db.subarray(i,i+262144));if(pad(db.length))await out(Buffer.alloc(pad(db.length)));
  for(const x of L){await out(tarHead(x.n,x.s));let n=0;if(x.s)for await(const c of fs.createReadStream(x.f,{start:0,end:x.s-1})){n+=c.length;await out(c)}
   if(n!==x.s)throw Error("changed during backup: "+x.n);if(pad(n))await out(Buffer.alloc(pad(n)))}
  await out(Buffer.alloc(1024));res.end()}
 catch(e){if(!gone)console.error("backup stopped:",e.message);res.destroy()}} /* an incomplete download fails in the browser instead of looking finished */
const BK_PAGE=`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>نسخة احتياطية — جديان</title>
<style>body{font:17px/1.7 system-ui,sans-serif;margin:0;background:#f5f6f4;color:#1d2a26}main{max-width:420px;margin:0 auto;padding:32px 20px}h1{font-size:24px;margin:0 0 8px}label{display:block;margin:16px 0 4px}input{box-sizing:border-box;width:100%;padding:12px;font:inherit;border:1px solid #8b9892;border-radius:8px;background:#fff;color:inherit}button{width:100%;margin-top:22px;padding:13px;font:inherit;font-weight:600;border:0;border-radius:8px;background:#14614b;color:#fff}button:disabled{opacity:.6}#m{min-height:1.7em;margin-top:14px}</style>
<main><h1>نسخة احتياطية</h1><p>ينزّل هذا كل بيانات السيرفر في ملف واحد. للمدير فقط.</p>
<form id="f"><label for="u">اسم المستخدم</label><input id="u" autocomplete="username" autocapitalize="none" required><label for="p">كلمة المرور</label><input id="p" type="password" autocomplete="current-password" required><button id="b">تنزيل النسخة</button></form><p id="m" role="status"></p>
<p>احفظ الملف في مكان خاص ولا ترسله لأحد: فيه بيانات الموظفين والأعضاء ومرفقاتهم.</p></main>
<script>const $=i=>document.getElementById(i),ER={bad:"اسم المستخدم أو كلمة المرور غير صحيحة.",wait:"محاولات كثيرة. انتظر نصف دقيقة ثم أعد المحاولة.",notadmin:"هذا الحساب ليس حساب مدير.",pending:"الحساب لم يُعتمد بعد.",off:"الحساب موقوف."};
$("f").onsubmit=async e=>{e.preventDefault();$("b").disabled=true;$("m").textContent="جارٍ التجهيز…";
try{const q=(p,b,t)=>fetch(p,{method:"POST",headers:{"Content-Type":"application/json",...(t?{Authorization:"Bearer "+t}:{})},body:JSON.stringify(b)});
const r=await q("/api/login",{u:$("u").value,pw:$("p").value,app:"admin"}),j=await r.json();if(!r.ok)throw ER[j.code]||"تعذّر الدخول.";
const k=await q("/api/backup",{},j.tok),x=await k.json();await q("/api/logout",{},j.tok);if(!k.ok)throw "تعذّر تجهيز النسخة.";
$("p").value="";$("m").textContent="بدأ التنزيل. تأكد من اكتماله في قائمة التنزيلات.";location.href="/api/backup?k="+x.k}
catch(err){$("m").textContent=typeof err==="string"?err:"تعذّر الاتصال بالسيرفر. أعد المحاولة."}$("b").disabled=false}</script></html>`;

/* ---------- routes ---------- */
async function route(req,res){const u=new URL(req.url,"http://x"),p=u.pathname,M=req.method;
 if(M==="OPTIONS")return send(res,204);
 if(p==="/backup"&&M==="GET"){res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Frame-Options":"DENY","Referrer-Policy":"no-referrer"});return res.end(BK_PAGE)}
 if(!p.startsWith("/api/"))return statik(p,res);
 const ip=(req.headers["x-forwarded-for"]||req.socket.remoteAddress||"").split(",")[0].trim();
 if(p==="/api/health")return send(res,200,{ok:true,name:"jidyan",setup:!Object.keys(DB.users).length,t:now()});

 /* --- first run: create the first admin + the organisation --- */
 if(p==="/api/setup"&&M==="POST"){if(Object.keys(DB.users).length)return E(res,409,"already set up");const b=await body(req),un=norm(b.u);
  if(!UNRE.test(un))return E(res,400,"bad username",{code:"user"});if(String(b.pw||"").length<6)return E(res,400,"short password",{code:"pw"});
  const n=String(b.n||"").trim();if(!n)return E(res,400,"name required",{code:"n"});
  const pid="p"+rid(5),uid="u"+rid(6),no=nextNo("JDE");
  const person={id:pid,n,ne:String(b.ne||"").trim(),t:String(b.t||"").trim()||"المدير العام",te:String(b.te||"").trim(),dp:String(b.dp||"").trim()||"الإدارة العليا",m:"",cert:"approve",r:[],k:[],no,u:un};
  col("org").jedian={name:String(b.org||"مؤسسة جديان"),about:String(b.about||"للبحث العلمي والتدريب"),name_en:"Jidyan Foundation",about_en:"Scientific Research & Training",since:new Date().toISOString().slice(0,10),people:[person],tpls:[]};
  DB.users[uid]={id:uid,u:un,pw:hashPw(b.pw),pid,no,st:"active",created:now(),lastIn:now()};
  col("jstaff")[pid]={id:pid,p:{n4:n,ne:person.ne},at:now()};
  const tok=rid(24);DB.sessions[tok]={uid,exp:now()+SES_TTL,app:"admin"};audit(n,"setup","org","jedian","first admin "+un+" "+no,"admin");persist(true);
  return send(res,200,{tok,me:pub(DB.users[uid])})}

 /* --- staff accounts --- */
 if(p==="/api/login"&&M==="POST"){const b=await body(req),un=norm(b.u),k=ip+"|"+un;LIM[k]=LIM[k]||{n:0,t:0};
  if(LIM[k].n>=5&&now()-LIM[k].t<30000)return E(res,429,"wait",{code:"wait",s:Math.ceil((30000-(now()-LIM[k].t))/1000)});
  const usr=Object.values(DB.users).find(x=>x.u===un);
  if(!usr||!pwOk(usr,b.pw||"")){LIM[k].n++;LIM[k].t=now();return E(res,401,"bad credentials",{code:"bad"})}
  LIM[k].n=0;
  if(usr.st==="pending")return E(res,403,"pending",{code:"pending"});
  if(usr.st==="rejected")return E(res,403,"rejected",{code:"rejected",note:usr.note||""});
  if(usr.st!=="active")return E(res,403,"disabled",{code:"off"});
  if(b.app==="admin"&&!isAdminP(usr.pid))return E(res,403,"admins only",{code:"notadmin"});
  const tok=rid(24);DB.sessions[tok]={uid:usr.id,exp:now()+SES_TTL,app:b.app||""};usr.lastIn=now();
  for(const [t,s] of Object.entries(DB.sessions))if(s.exp<now())delete DB.sessions[t];
  audit(P(usr.pid)?.n||usr.u,"login","","",usr.u+" ("+(b.app||"?")+")",b.app);persist();return send(res,200,{tok,me:pub(usr)})}
 if(p==="/api/jobs"&&M==="GET"&&(org().pos||[]).length){const o=org(),U=id=>(o.units||[]).find(x=>x.id===id),L=(o.pos||[]).filter(q=>q.lvl!=="gm"&&posFree(o,q)>0).map(q=>{const d=U(q.unit),f=d&&(d.k==="dept"?U(d.up):d);return {id:q.id,t:q.t,te:q.te||"",dp:d?.n||"",dpe:d?.ne||"",off:f?.n||"",offe:f?.ne||"",fam:f?.fam||"top",lvl:q.lvl,free:posFree(o,q)}});
  return send(res,200,{jobs:L,depts:(o.units||[]).map(x=>x.n),st:true})}
 if(p==="/api/jobs"&&M==="GET"){const o=org(),linked=new Set(Object.values(DB.users).filter(x=>x.st!=="rejected"&&x.pid).map(x=>x.pid)),L=[],seen=new Set();
  const add=(t,te,dp)=>{t=String(t||"").trim().slice(0,120);dp=String(dp||"").trim().slice(0,120);const k=t+"|"+dp;if(!t||seen.has(k))return;seen.add(k);L.push({t,te:String(te||"").trim().slice(0,120),dp})};
  (Array.isArray(o.jobs)?o.jobs:[]).forEach(j=>add(j&&j.t,j&&j.te,j&&j.dp));(o.people||[]).filter(x=>!x.u&&!linked.has(x.id)&&!isTop(x)).forEach(x=>add(x.t,x.te,x.dp));
  return send(res,200,{jobs:L.slice(0,300),depts:[...new Set([...(o.people||[]).map(x=>x.dp),...L.map(j=>j.dp)].filter(Boolean))].slice(0,100)})}
 if(p==="/api/join"&&M==="POST"){const b=await body(req),un=norm(b.u);
  if(!UNRE.test(un))return E(res,400,"bad username",{code:"user"});if(String(b.pw||"").length<6)return E(res,400,"short password",{code:"pw"});
  if(Object.values(DB.users).some(x=>x.u===un))return E(res,409,"username taken",{code:"taken"});
  const n=String(b.n||"").trim();if(n.split(/\s+/).length<2)return E(res,400,"name",{code:"n"});
  const uid="u"+rid(6),j={id:uid,n,ne:String(b.ne||"").trim(),t:String(b.t||"").trim(),te:String(b.te||"").trim().slice(0,120),pos:typeof b.pos==="string"?b.pos.slice(0,40):"",dp:String(b.dp||"").trim(),ph:String(b.ph||"").trim(),em:String(b.em||"").trim(),note:String(b.note||"").slice(0,1000),photo:typeof b.photo==="string"&&b.photo.startsWith("data:image/")&&b.photo.length<400000?b.photo:"",at:now(),u:un,st:"new"};
  DB.users[uid]={id:uid,u:un,pw:hashPw(b.pw),pid:"",no:"",st:"pending",created:now()};col("jjoin")[uid]=j;
  audit(n,"join","jjoin",uid,un+" · "+j.t,"staff");persist();
  emit({t:"doc",c:"jjoin",id:uid,d:j},w=>w.kind==="staff"&&w.adm);return send(res,200,{ok:true})}
 if(p==="/api/me"&&M==="GET"){const w=staff(req,u);if(!w)return E(res,401,"auth");return send(res,200,{me:pub(w.u)})}
 if(p==="/api/logout"&&M==="POST"){const t=tokOf(req,u);delete DB.sessions[t];persist();return send(res,200,{ok:true})}
 if(p==="/api/password"&&M==="POST"){const w=staff(req,u);if(!w)return E(res,401,"auth");const b=await body(req);
  if(!pwOk(w.u,b.cur||""))return E(res,403,"wrong current password",{code:"cur"});if(String(b.pw||"").length<6)return E(res,400,"short",{code:"pw"});
  w.u.pw=hashPw(b.pw);for(const [t,s] of Object.entries(DB.sessions))if(s.uid===w.u.id&&t!==w.tok)delete DB.sessions[t];audit(P(w.pid)?.n,"password","","",w.u.u,w.app);persist();return send(res,200,{ok:true})}

 /* --- admin: users & join requests --- */
 if(p==="/api/users"&&M==="GET"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!w.adm)return E(res,403,"forbidden");return send(res,200,Object.values(DB.users).map(pub))}
 let m=p.match(/^\/api\/users\/([\w-]+)\/(approve|reject|set)$/);
 if(m&&M==="POST"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!w.adm)return E(res,403,"forbidden");const usr=DB.users[m[1]];if(!usr)return E(res,404,"no user");const b=await body(req),by=P(w.pid)?.n||"";
  if(m[2]==="approve"){if(usr.st!=="pending")return E(res,409,"not pending");const j=col("jjoin")[usr.id]||{};const o=org();const ps=b.person||{};
   let pid=ps.id&&P(ps.id)&&!Object.values(DB.users).some(x=>x.pid===ps.id)?ps.id:"p"+rid(5);
   {const qid=String(ps.pos||j.pos||""),q=qid&&(o.pos||[]).find(x=>x.id===qid&&x.lvl!=="gm");if(q&&P(pid)?.pos!==q.id&&posFree(o,q)<1)return E(res,409,"no free seat",{code:"seat"})}
   usr.no=usr.no||nextNo("JDE");usr.pid=pid;usr.st="active";
   const old=P(pid)||{r:[],k:[]};const person={...old,id:pid,n:String(ps.n||j.n||old.n||"").trim(),ne:String(ps.ne??j.ne??old.ne??"").trim(),t:String(ps.t||j.t||old.t||"").trim(),te:String(ps.te??old.te??""),dp:String(ps.dp||j.dp||old.dp||"").trim(),m:ps.m&&P(ps.m)?ps.m:(old.m||(o.people.find(isTop)?.id||"")),role:ps.role==="admin"?"admin":"",cert:["issue","approve"].includes(ps.cert)?ps.cert:"",no:usr.no,u:usr.u,r:old.r||[],k:old.k||[]};
   const qid=String(ps.pos||j.pos||""),q=qid&&(o.pos||[]).find(x=>x.id===qid&&x.lvl!=="gm");
   if(q){const d=(o.units||[]).find(x=>x.id===q.unit);person.pos=q.id;person.t=q.t;person.te=q.te||"";if(d)person.dp=d.n}
   o.people=old.id?o.people.map(x=>x.id===pid?person:x):[...o.people,person];col("org").jedian=o;
   if((o.pos||[]).length)o.people.forEach(x=>{const xq=x.pos&&o.pos.find(y=>y.id===x.pos);if(xq&&xq.lvl!=="gm")x.m=posBossS(o,xq.id)});
   const sp=col("jstaff")[pid]||{id:pid,p:{}};sp.p={n4:j.n,ne:j.ne,ph:j.ph,em:j.em,...sp.p};if(j.photo&&!sp.photo)sp.photo=j.photo;sp.at=now();col("jstaff")[pid]=sp;
   j.st="approved";j.by=by;j.dec=now();j.no=usr.no;j.pid=pid;
   audit(by,"approve","jjoin",usr.id,usr.u+" → "+usr.no+" · "+person.n,w.app);persist();
   emit({t:"doc",c:"org",id:"jedian",d:o},cw=>cw.kind==="staff");emit({t:"doc",c:"jjoin",id:usr.id,d:j},cw=>cw.kind==="staff"&&cw.adm);emit({t:"acl"},cw=>cw.kind==="staff");
   return send(res,200,{me:pub(usr),person})}
  if(m[2]==="reject"){if(usr.st!=="pending")return E(res,409,"not pending");usr.st="rejected";usr.note=String(b.note||"").slice(0,500);const j=col("jjoin")[usr.id];if(j){j.st="rejected";j.by=by;j.dec=now();j.fbk=usr.note}
   audit(by,"reject","jjoin",usr.id,usr.u+" · "+usr.note,w.app);persist();if(j)emit({t:"doc",c:"jjoin",id:usr.id,d:j},cw=>cw.kind==="staff"&&cw.adm);return send(res,200,{me:pub(usr)})}
  if(m[2]==="set"){if(b.pw!=null){if(String(b.pw).length<6)return E(res,400,"short",{code:"pw"});usr.pw=hashPw(b.pw);for(const [t,s] of Object.entries(DB.sessions))if(s.uid===usr.id)delete DB.sessions[t]}
   if(b.st){if(!["active","off"].includes(b.st)||usr.st==="pending"||usr.st==="rejected")return E(res,400,"bad state");if(usr.id===w.u.id&&b.st!=="active")return E(res,400,"self",{code:"self"});
    if(b.st==="off"&&isAdminP(usr.pid)&&!Object.values(DB.users).some(x=>x.id!==usr.id&&x.st==="active"&&isAdminP(x.pid)))return E(res,400,"last admin",{code:"lastadm"});
    usr.st=b.st;if(b.st==="off")for(const [t,s] of Object.entries(DB.sessions))if(s.uid===usr.id)delete DB.sessions[t]}
   audit(by,"account","users",usr.id,usr.u+(b.pw!=null?" · password reset":"")+(b.st?" · "+b.st:""),w.app);persist();return send(res,200,{me:pub(usr)})}}
 if(p==="/api/audit"&&M==="GET"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!w.adm)return E(res,403,"forbidden");const n=Math.min(2000,+u.searchParams.get("n")||300);return send(res,200,DB.audit.slice(0,n))}

 /* --- backup: an admin gets a short-lived key, then the browser downloads the whole data folder as one .tar --- */
 if(p==="/api/backup"&&M==="POST"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!w.adm)return E(res,403,"forbidden");
  for(const [k,x] of Object.entries(BK))if(x.exp<now())delete BK[k];const k=rid(24);BK[k]={exp:now()+120000,uid:w.u.id};
  audit(P(w.pid)?.n,"backup","","",w.u.u,w.app);persist();return send(res,200,{k})}
 if(p==="/api/backup"&&M==="GET"){const x=BK[u.searchParams.get("k")||""],usr=x&&DB.users[x.uid];if(!x||x.exp<now()||usr?.st!=="active"||!isAdminP(usr.pid))return E(res,403,"forbidden");return backup(res)}

 /* --- documents --- */
 if(p==="/api/events"&&M==="GET"){const w=staff(req,u);if(!w)return E(res,401,"auth");return sse(req,res,{kind:"staff",uid:w.u.id,get pid(){return DB.users[w.u.id]?.pid},get adm(){return isAdminP(DB.users[w.u.id]?.pid)},get u(){return DB.users[w.u.id]}})}
 m=p.match(/^\/api\/c\/(\w+)$/);
 if(m&&M==="GET"){const w=staff(req,u);if(!w)return E(res,401,"auth");const c=m[1],W={kind:"staff",...w};const out={};for(const [id,d] of Object.entries(col(c)))if(readable(W,c,id,d))out[id]=d;return send(res,200,out)}
 m=p.match(/^\/api\/d\/(\w+)\/([\w.-]+)$/);
 if(m){const w=staff(req,u);if(!w)return E(res,401,"auth");const W={kind:"staff",...w},[,c,id]=m;
  if(M==="GET"){const d=col(c)[id];if(!readable(W,c,id,d))return E(res,403,"forbidden");return d?send(res,200,d):E(res,404,"none")}
  if(M==="PUT"||M==="PATCH"){const b=await body(req);const nw=M==="PATCH"?{...(col(c)[id]||{}),...b}:b;const [code,d]=put(W,c,id,nw,req.headers["x-app"]);return code===200?send(res,200,d):E(res,code,d)}
  if(M==="DELETE"){const [code,d]=put(W,c,id,null,req.headers["x-app"]);return code===200?send(res,200,{ok:true}):E(res,code,d)}}

 /* --- public cover images of portal programmes and announcements --- */
 m=p.match(/^\/api\/m\/img\/([\w-]{4,40})$/);
 if(m&&M==="GET"){let o;try{o=JSON.parse(fs.readFileSync(fileP("pi/"+m[1]),"utf8"))}catch(e){return E(res,404,"none")}
  const mime=/^image\/(jpeg|png|webp|gif)$/.test(o.mime)?o.mime:"image/jpeg",buf=Buffer.from(o.b64||"","base64");
  res.writeHead(200,{"Content-Type":mime,"Content-Length":buf.length,"Cache-Control":"public, max-age=31536000, immutable","Access-Control-Allow-Origin":"*","X-Content-Type-Options":"nosniff"});return res.end(buf)}
 /* --- library: large files uploaded by portal staff, read by members and staff (?tok= works for <video>/<a>) --- */
 if(p==="/api/lib"&&M==="POST"){const w=staff(req,u);if(!w)return E(res,401,"auth");
  const len=+req.headers["content-length"]||0;if(len>LIB_MAX)return E(res,413,"too large",{max:LIB_MAX});
  let name="file";try{name=decodeURIComponent(String(req.headers["x-name"]||"file"))}catch(e){}name=name.replace(/[\u0000-\u001f\\/]/g,"_").slice(0,160)||"file";
  const mime=String(req.headers["content-type"]||"application/octet-stream").split(";")[0].trim().slice(0,100),id=rid(12),tmp=path.join(LIB,id+".part");
  return await new Promise(done=>{let n=0,bad=false;const out=fs.createWriteStream(tmp);
   const fail=(code,msg)=>{if(bad)return;bad=true;out.destroy();fs.rm(tmp,{force:true},()=>{});if(!res.headersSent)E(res,code,msg,code===413?{max:LIB_MAX}:undefined);done()};
   req.on("data",c=>{n+=c.length;if(n>LIB_MAX){req.unpipe(out);req.resume();fail(413,"too large")}});
   req.on("aborted",()=>fail(400,"aborted"));out.on("error",()=>fail(500,"disk"));
   out.on("finish",()=>{if(bad)return;if(!n){fs.rm(tmp,{force:true},()=>{});bad=true;E(res,400,"empty");return done()}
    fs.renameSync(tmp,path.join(LIB,id));const meta={id,n:name,m:mime,s:n,at:now(),by:w.u.id,pid:w.pid};fs.writeFileSync(path.join(LIB,id+".json"),JSON.stringify(meta));
    audit(w.u.u,"lib+","lib",id,name+" "+n,req.headers["x-app"]);persist();send(res,200,meta);done()});
   req.pipe(out)})}
 if(p==="/api/lib"&&M==="GET"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!ptAllowed(w.pid))return E(res,403,"forbidden");
  const L=fs.readdirSync(LIB).filter(x=>x.endsWith(".json")).map(x=>{try{return JSON.parse(fs.readFileSync(path.join(LIB,x),"utf8"))}catch(e){return null}}).filter(Boolean);
  let free=null;try{const st=fs.statfsSync(LIB);free=st.bavail*st.bsize}catch(e){}
  return send(res,200,{files:L,total:L.reduce((a,x)=>a+x.s,0),free,max:LIB_MAX})}
 m=p.match(/^\/api\/lib\/([a-f0-9]{24})$/);
 if(m){const w=staff(req,u),mb=!w&&member(req,u);if(!w&&!mb)return E(res,401,"auth");const f=path.join(LIB,m[1]);let meta;try{meta=JSON.parse(fs.readFileSync(f+".json","utf8"))}catch(e){return E(res,404,"none")}
  if(M==="DELETE"){if(!w||!(ptAllowed(w.pid)||(meta.pid&&meta.pid===w.pid&&!libUsed(m[1]))))return E(res,403,"forbidden");fs.rmSync(f,{force:true});fs.rmSync(f+".json",{force:true});audit(w.u.u,"lib-","lib",m[1],meta.n,req.headers["x-app"]);persist();return send(res,200,{ok:true})}
  if(M!=="GET"&&M!=="HEAD")return E(res,405,"method");
  const size=meta.s,safe=/^(application\/pdf|video\/[\w.+-]+|audio\/[\w.+-]+|image\/(png|jpeg|webp|gif))$/.test(meta.m)?meta.m:"application/octet-stream";
  const H={"Content-Type":safe,"Accept-Ranges":"bytes","Access-Control-Allow-Origin":"*","Access-Control-Expose-Headers":"Content-Range, Accept-Ranges, Content-Length","Cache-Control":"private, max-age=86400","X-Content-Type-Options":"nosniff",
   "Content-Disposition":(u.searchParams.get("dl")?"attachment":"inline")+"; filename*=UTF-8''"+encodeURIComponent(meta.n)};
  const rg=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range||"");let a=0,b=size-1,code=200;
  if(rg&&(rg[1]||rg[2])){if(rg[1]){a=+rg[1];if(rg[2])b=Math.min(+rg[2],size-1)}else{a=Math.max(0,size-(+rg[2]));}
   if(a>b||a>=size){res.writeHead(416,{"Content-Range":"bytes */"+size,"Access-Control-Allow-Origin":"*"});return res.end()}code=206;H["Content-Range"]="bytes "+a+"-"+b+"/"+size}
  H["Content-Length"]=b-a+1;res.writeHead(code,H);if(M==="HEAD")return res.end();
  const rs=fs.createReadStream(f,{start:a,end:b});rs.on("error",()=>res.destroy());return rs.pipe(res)}

 /* --- files (attachments, photos) --- */
 m=p.match(/^\/api\/f\/(.+)$/);
 if(m){const key=decodeURIComponent(m[1]),w=staff(req,u),mb=!w&&member(req,u);
  const allowed=()=>{if(!w)return false;if(w.adm)return true;if(key.startsWith("pi/")&&(M==="GET"||!fs.existsSync(fileP(key))))return true;if(/^(rf|ph|pi)\//.test(key))return ptAllowed(w.pid);const s=key.match(/^sr\/([\w.-]+)\//);if(s){const r=col("jsreq")[s[1]];return !r||r.from===w.pid||above(w.pid,r.from)}if(key.startsWith("sp/"))return true;return false};
  if(!w)return E(res,401,"auth");if(!allowed())return E(res,403,"forbidden");
  if(M==="GET"){try{return send(res,200,JSON.parse(fs.readFileSync(fileP(key),"utf8")))}catch(e){return E(res,404,"none")}}
  if(M==="PUT"){const b=await body(req);if(typeof b.b64!=="string")return E(res,400,"b64");fs.writeFileSync(fileP(key),JSON.stringify({name:String(b.name||"file").slice(0,160),mime:String(b.mime||""),b64:b.b64}));return send(res,200,{ok:true})}}

 /* --- portal members --- */
 if(p==="/api/m/register"&&M==="POST"){const b=await body(req),un=norm(b.user),id=String(b.id||"");
  if(!/^(TR|RS|ST)-\d\d-[0-9A-Z]{6}$/.test(id))return E(res,400,"bad id");if(!UNRE.test(un))return E(res,400,"bad username",{code:"user"});
  if(DB.members[id])return E(res,409,"exists",{code:"exists"});if(Object.values(DB.members).some(x=>x.user===un))return E(res,409,"username taken",{code:"taken"});
  const tok=rid(24);DB.members[id]={id,user:un,th:crypto.createHash("sha256").update(tok).digest("hex"),created:now()};audit("@"+un,"m_register","members",id,un,"portal");persist();return send(res,200,{tok})}
 if(p==="/api/m/user"&&M==="GET"){const un=norm(u.searchParams.get("u"));return send(res,200,{free:UNRE.test(un)&&!Object.values(DB.members).some(x=>x.user===un)})}
 if(p==="/api/m/pkg"&&M==="POST"){const mb=member(req,u);if(!mb)return E(res,401,"auth");const b=await body(req);
  if(b.kind!=="jidyan.pkg"||b.member?.id!==mb.id)return E(res,400,"bad package");
  const id="k"+now().toString(36)+rid(3);DB.pkgs[id]={id,mid:mb.id,user:mb.user,at:now(),n:(b.items||[]).length};fs.writeFileSync(fileP("pkg/"+id),JSON.stringify(b));mb.last=now(); /* body kept in its own file so db.json stays small */
  audit("@"+mb.user,"m_send","pkgs",id,(b.items||[]).map(i=>i.k).join(",")||"profile","portal");persist();
  emit({t:"pkg",id},w=>w.kind==="staff"&&ptAllowed(w.pid));return send(res,200,{ok:true,id})}
 if(p==="/api/m/catalog"&&M==="GET"){return DB.catalog?send(res,200,DB.catalog):E(res,404,"none")}
 if(p==="/api/m/live"&&M==="GET"){if([...CLIENTS].filter(c=>c.who.kind==="pub").length>=2000)return E(res,503,"busy");return sse(req,res,{kind:"pub"})}
 if(p==="/api/m/events"&&M==="GET"){const mb=member(req,u);if(!mb)return E(res,401,"auth");return sse(req,res,{kind:"member",id:mb.id})}
 /* placement test (once per 30 days unless reset) and stage mastery quizzes (24 h after a fail): instant grading.
    Only scores are returned, never which answers were right. The main app re-grades the same answers when it imports them. */
 if(p==="/api/m/jr"&&M==="POST"){const mb=member(req,u);if(!mb)return E(res,401,"auth");if(!JRB||!jrGradeB)return E(res,503,"no bank");const b=await body(req);
  const ty=String(mb.id).slice(0,2).toLowerCase(),kind=b.kind==="plc"?"plc":"sq",s=+b.s||0,t=now();if(kind==="sq"&&!(s>=1&&s<=5))return E(res,400,"stage");
  const j=mb.jr||(mb.jr={q:{}});j.q=j.q||{};
  if(kind==="plc"&&j.plc&&t-j.plc<30*864e5&&!((j.reset||0)>j.plc))return E(res,429,"wait",{code:"wait",next:j.plc+30*864e5});
  if(kind==="sq"){const x=j.q[s];if(x&&x.pass)return E(res,409,"passed",{code:"passed"});if(x&&t-x.at<864e5)return E(res,429,"wait",{code:"wait",next:x.at+864e5})}
  const r=jrGradeB(JRB,ty,kind,s,b.ans);if(!r)return E(res,400,"bad answers");
  if(kind==="plc")j.plc=t;else j.q[s]={at:t,pass:r.pass};audit("@"+mb.user,"m_jr","members",mb.id,kind+(s?" "+s:"")+" "+r.pct+"%","portal");persist();return send(res,200,{...r,at:t})}
 if(p==="/api/jr/reset"&&M==="POST"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!ptAllowed(w.pid))return E(res,403,"forbidden");const b=await body(req),mb=DB.members[String(b.mid||"")];
  if(!mb)return E(res,404,"none");const j=mb.jr||(mb.jr={q:{}});j.reset=now();audit(P(w.pid)?.n,"jr_reset","members",mb.id,"@"+mb.user,w.app);persist();return send(res,200,{ok:true})}
 /* staff side of the portal queue */
 if(p==="/api/pkgs"&&M==="GET"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!ptAllowed(w.pid))return E(res,403,"forbidden");return send(res,200,Object.values(DB.pkgs).filter(k=>!k.done).map(({body,...k})=>k))}
 m=p.match(/^\/api\/pkgs\/([\w]+)\/(claim|done)$/);
 if(m&&M==="POST"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!ptAllowed(w.pid))return E(res,403,"forbidden");const k=DB.pkgs[m[1]];if(!k||k.done)return E(res,404,"none");
  if(m[2]==="claim"){if(k.claim&&k.claim.uid!==w.u.id&&now()-k.claim.at<120000)return E(res,409,"claimed");let kb=k.body;if(!kb)try{kb=JSON.parse(fs.readFileSync(fileP("pkg/"+k.id),"utf8"))}catch(e){return E(res,404,"none")}k.claim={uid:w.u.id,at:now()};return send(res,200,kb)}
  k.done=now();k.by=w.u.id;delete k.body;fs.rm(fileP("pkg/"+k.id),{force:true},()=>{});audit(P(w.pid)?.n,"import","pkgs",k.id,"@"+k.user,w.app);persist();
  for(const [id,x] of Object.entries(DB.pkgs))if(x.done&&now()-x.done>30*864e5)delete DB.pkgs[id];return send(res,200,{ok:true})}
 if(p==="/api/catalog"&&M==="PUT"){const w=staff(req,u);if(!w)return E(res,401,"auth");if(!ptAllowed(w.pid))return E(res,403,"forbidden");const b=await body(req);
  if(b.kind!=="jidyan.catalog")return E(res,400,"bad catalog");DB.catalog=b;persist();emit({t:"cat",at:b.at},cw=>cw.kind==="member"||cw.kind==="pub");return send(res,200,{ok:true})}
 return E(res,404,"not found")}
const LIM={};

/* optional static hosting of the web builds: web/admin, web/staff, web/portal */
const MIME={".html":"text/html; charset=utf-8",".js":"text/javascript",".css":"text/css",".woff2":"font/woff2",".png":"image/png",".svg":"image/svg+xml",".json":"application/json"};
function statik(p,res){if(p==="/")p="/index.html";const f=path.join(WEB,path.normalize(p).replace(/^(\.\.[/\\])+/,""));
 if(!f.startsWith(WEB))return E(res,403,"no");fs.readFile(fs.existsSync(f)&&fs.statSync(f).isDirectory()?path.join(f,"index.html"):f,(e,b)=>{if(e){res.writeHead(404,{"Content-Type":"text/plain"});return res.end("JIDYAN server")}res.writeHead(200,{"Content-Type":MIME[path.extname(f)]||"application/octet-stream"});res.end(b)})}

const SRVR=http.createServer((req,res)=>{route(req,res).catch(e=>{if(!res.headersSent)E(res,e.code===413?413:e.code===400?400:500,e.code?e.message:"server error");if(!e.code)console.error(e)})});
/* large library uploads over slow mobile links can take a long time */
SRVR.requestTimeout=0;SRVR.headersTimeout=120e3;SRVR.listen(PORT,()=>console.log("JIDYAN server on :"+PORT+" data="+DATA));
