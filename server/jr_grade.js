/* placement / mastery-quiz grading — same code in the main & staff apps (re-grading on import) and the server */
function jrGradeB(B,ty,kind,s,ans){const L=(B&&B[ty])||[],Q=kind==="plc"?L.filter(q=>q.n==="a"):L.filter(q=>q.l===+s);if(!Q.length||!ans||typeof ans!=="object")return null;
 const lv=[0,0,0,0,0],lt=[0,0,0,0,0],dm={},dt={};let ok=0,seen=0;
 for(const q of Q){const v=ans[q.id],c=v!==""&&v!=null&&+v===q.a;if(v!==""&&v!=null)seen++;ok+=c;lv[q.l-1]+=c;lt[q.l-1]++;dm[q.d]=(dm[q.d]||0)+c;dt[q.d]=(dt[q.d]||0)+1}
 const pct=Math.round(ok*100/Q.length),P=(a,b)=>b?Math.round(a*100/b):0;
 if(kind!=="plc")return {kind:"sq",s:+s,pct,pass:pct>=70,n:Q.length,seen};
 let m=0;for(let i=0;i<5;i++){if(lt[i]&&lv[i]/lt[i]>=.75)m++;else break}
 return {kind:"plc",pct,lvl:Math.min(5,m+1),m,lv:lv.map((x,i)=>P(x,lt[i])),dm:Object.fromEntries(Object.keys(dt).map(k=>[k,P(dm[k],dt[k])])),n:Q.length,seen}}
if(typeof module!=="undefined")module.exports=jrGradeB;
