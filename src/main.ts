import { Chess } from 'chess.js';
import './style.css';

const GLYPH: Record<string,string> = {k:'♚',q:'♛',r:'♜',b:'♝',n:'♞',p:'♟'};
const FILES='abcdefgh';
type Line={move:string;cp:number;mate:number|null;pv:string[];depth:number};
type Cls='Brilliant'|'Great'|'Best'|'Excellent'|'Good'|'Book'|'Inaccuracy'|'Mistake'|'Blunder'|'Miss';
const CLS_ICON:Record<Cls,string>={Brilliant:'!!',Great:'!',Best:'★',Excellent:'✓',Good:'✓',Book:'📖',Inaccuracy:'?!',Mistake:'?',Blunder:'??',Miss:'✗'};

// ---------- Stockfish worker ----------
class Engine{
  w:Worker|null=null; ready=false; name='Stockfish 19 Lite'; queue:Promise<any>=Promise.resolve(); cur:((l:Line[])=>void)|null=null; lines=new Map<number,Line>(); multi=false;
  async init(){
    const multi = typeof SharedArrayBuffer!=='undefined' && (window as any).crossOriginIsolated;
    const file = multi? 'stockfish-19-lite.js':'stockfish-19-lite-single.js';
    this.name = `Stockfish 19 Lite${multi?' (multi-thread)':' (single-thread)'} · 1.8MB`;
    try{
      this.w=new Worker(`/engine/${file}`);
      this.w.onmessage=(e)=>this.onMsg(String(e.data));
      this.send('uci');
      await new Promise<void>((res)=>{const t=setInterval(()=>{if(this.ready){clearInterval(t);res()}},100);setTimeout(()=>{clearInterval(t);res()},15000)});
      this.send('setoption name Hash value 64'); this.send('isready');
    }catch{ this.w=null; }
    renderEngine();
  }
  send(s:string){this.w?.postMessage(s)}
  onMsg(s:string){
    if(s.startsWith('id name')){this.name=s.slice(8).trim()+` · Lite 1.8MB`;renderEngine()}
    if(s==='uciok')this.ready=true;
    if(s.startsWith('info ')&&s.includes(' pv ')){
      const mp=+(s.match(/multipv (\d+)/)?.[1]||1);
      const depth=+(s.match(/depth (\d+)/)?.[1]||0);
      const cpM=s.match(/score cp (-?\d+)/), mateM=s.match(/score mate (-?\d+)/);
      const pv=s.split(' pv ')[1].trim().split(/\s+/);
      const mate=mateM?+mateM[1]:null;
      const cp=mate!==null?(mate>0?100000-mate*100:-100000-mate*100):(cpM?+cpM[1]:0);
      const prev=this.lines.get(mp);
      if(!prev||depth>=prev.depth)this.lines.set(mp,{move:pv[0],cp,mate,pv,depth});
    }
    if(s.startsWith('bestmove')&&this.cur){const cb=this.cur;this.cur=null;cb([...this.lines.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v))}
  }
  analyze(fen:string,multipv:number,movetime:number):Promise<Line[]>{
    const run=()=>new Promise<Line[]>((res)=>{
      if(!this.w){res([]);return}
      this.lines.clear(); this.cur=res;
      this.send(`setoption name MultiPV value ${multipv}`);
      this.send(`position fen ${fen}`);
      this.send(`go movetime ${movetime}`);
      setTimeout(()=>{if(this.cur){this.send('stop')}},movetime+4000);
    });
    const p=this.queue.then(run,run); this.queue=p.catch(()=>{}); return p;
  }
}
const engine=new Engine();

// ---------- State ----------
let game=new Chess();
let playerColor:'w'|'b'='w', level=800, coach=false, tab:'game'|'train'='game';
let selected:string|null=null, lastMove:{from:string,to:string}|null=null, thinking=false, over=false, resultText='';
let clocks={w:600,b:600}, clockTimer:any=null, reviewFen:string|null=null, reviewIdx=-1;
let coachLines:Line[]=[];
type Reviewed={san:string;uci:string;color:string;cls:Cls;best:string;fenAfter:string;fenBefore:string};
let reviewed:Reviewed[]=[], reviewing=false, filterCls:Cls|null=null;
const $=(s:string)=>document.querySelector(s) as HTMLElement;
const store={get(k:string,d:any){try{return JSON.parse(localStorage.getItem(k)||'')??d}catch{return d}},set(k:string,v:any){localStorage.setItem(k,JSON.stringify(v))}};

document.querySelector('#app')!.innerHTML=`
<header><h1>♟️ شطرنج ياسمين</h1><div class="engine" id="engineName">Stockfish…</div></header>
<main id="gameTab">
 <div class="bar"><div class="avatar">🌸</div><div><div class="nm">ياسمين <span class="sub" id="lvlLbl"></span></div><div class="sub" id="status">دورك يا محمد</div></div><div class="clock" id="clockTop">10:00</div></div>
 <div id="boardWrap"><svg id="arrows" viewBox="0 0 800 800"></svg><div id="board"></div></div>
 <div class="bar"><div class="avatar me">م</div><div><div class="nm">محمد</div><div class="sub" id="captured"></div></div><div class="clock on" id="clockBot">10:00</div></div>
 <div class="panel"><div class="row">
  <button class="primary" id="newBtn">مباراة جديدة</button>
  <select id="levelSel">${[400,600,800,1000,1200,1400].map(l=>`<option ${l===800?'selected':''} value="${l}">مستوى ${l}</option>`).join('')}</select>
  <select id="colorSel"><option value="w">ألعب بالأبيض</option><option value="b">ألعب بالأسود</option></select>
  <button id="coachBtn">وضع التعلم</button><button id="undoBtn">تراجع</button><button id="resignBtn">استسلام</button><button id="fsBtn">⛶ ملء الشاشة</button>
 </div></div>
 <div class="card" id="coachCard" style="display:none"><h3>🎓 أفضل 3 نقلات — بكامل قوة المحرك</h3><div id="coachList" class="muted">يحسب…</div></div>
 <div class="card" id="endCard" style="display:none"><h3 id="endTitle"></h3><div class="row"><button class="primary" id="reviewBtn">Game Review · تحليل المباراة</button><button id="againBtn">مباراة جديدة</button></div><div id="reviewBox"></div></div>
 <div class="card"><h3>النقلات</h3><div class="moves" id="moveList"></div></div>
</main>
<main id="trainTab" style="display:none">
 <div class="card"><h3>🏆 طريق البطولات — ساعتين كل يوم</h3><div id="plan"></div><div class="muted" id="streak"></div></div>
 <div class="card"><h3>مراحل المستوى</h3>${[[800,'أساسيات، ما تعلّقش قطع، ماتات بسيطة'],[1000,'تكتيك: شوكة، ربط، هجوم مكشوف'],[1200,'افتتاحيات ثابتة ونهايات رخ'],[1400,'تخطيط وحساب أعمق — جاهز للنادي'],['1400+','بطولات وناس أقوياء وانت ندّ']].map(s=>`<div class="stage"><b>${s[0]}</b><span class="muted">${s[1]}</span></div>`).join('')}</div>
 <div class="card"><h3>جاهزية النادي والبطولة</h3><div id="ready"></div></div>
 <div class="card"><h3>مبارياتي المحفوظة</h3><div id="history" class="muted"></div></div>
</main>
<nav class="tabs"><button id="tabGame" class="on">♟️ المباراة</button><button id="tabTrain">🎓 التدريب</button></nav>`;

function renderEngine(){const e=$('#engineName');if(e)e.textContent=engine.name+(engine.ready?' · جاهز':' · يحمّل…')}
function sqXY(sq:string){let f=FILES.indexOf(sq[0]),r=+sq[1]-1;if(playerColor==='b'){f=7-f;r=7-r}return{x:f,y:7-r}}
function fmtClock(s:number){s=Math.max(0,Math.ceil(s));return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`}
function sanOf(fen:string,uci:string){try{const g=new Chess(fen);const m=g.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||'q'});return m?m.san:uci}catch{return uci}}
function pvSan(fen:string,pv:string[]){const g=new Chess(fen);const out:string[]=[];for(const u of pv.slice(0,8)){try{const m=g.move({from:u.slice(0,2),to:u.slice(2,4),promotion:u[4]||'q'});if(!m)break;out.push(m.san)}catch{break}}return out.join(' ')}

function render(){
  const fen=reviewFen||game.fen(); const g=new Chess(fen); const board=g.board();
  const wrap=$('#board'); wrap.innerHTML='';
  const checkSq=g.inCheck()?findKing(g,g.turn()):null;
  for(let y=0;y<8;y++)for(let x=0;x<8;x++){
    const f=playerColor==='w'?x:7-x, r=playerColor==='w'?7-y:y;
    const sq=FILES[f]+(r+1); const d=document.createElement('div');
    d.className=`sq ${(f+r)%2?'l':'d'}${selected===sq?' sel':''}${lastMove&&(lastMove.from===sq||lastMove.to===sq)?' last':''}${checkSq===sq?' chk':''}`;
    d.style.left=x*12.5+'%';d.style.top=y*12.5+'%';d.dataset.sq=sq;
    const col=(f+r)%2?'#739552':'#eaeed2';
    if(x===0)d.innerHTML+=`<span class="coord r" style="color:${col}">${r+1}</span>`;
    if(y===7)d.innerHTML+=`<span class="coord f" style="color:${col}">${FILES[f]}</span>`;
    wrap.appendChild(d);
  }
  for(const row of board)for(const p of row){if(!p)continue;const {x,y}=sqXY(p.square);const el=document.createElement('div');
    el.className=`piece ${p.color}`;el.innerHTML=`<img alt="" draggable="false" src="/pieces/${p.color}${p.type.toUpperCase()}.svg">`;el.style.left=x*12.5+'%';el.style.top=y*12.5+'%';el.dataset.sq=p.square;wrap.appendChild(el);}
  if(over||reviewFen&&game.isGameOver())drawBadges(g);
  drawArrows();
  $('#lvlLbl').textContent=`(${level})`;
  const topColor=playerColor==='w'?'b':'w';
  $('#clockTop').textContent=fmtClock(clocks[topColor]);$('#clockBot').textContent=fmtClock(clocks[playerColor]);
  $('#clockTop').className='clock'+(game.turn()===topColor&&!over?' on':'')+(clocks[topColor]<30?' low':'');
  $('#clockBot').className='clock'+(game.turn()===playerColor&&!over?' on':'')+(clocks[playerColor]<30?' low':'');
  const hist=game.history({verbose:true});
  $('#moveList').innerHTML=hist.map((m,i)=>`${i%2===0?`<b>${i/2+1}.</b>`:''} <span data-i="${i}" class="${i===reviewIdx?'cur':''}">${m.san}${reviewed[i]?` ${CLS_ICON[reviewed[i].cls]}`:''}</span>`).join(' ');
  document.querySelectorAll('#moveList span').forEach(el=>el.addEventListener('click',()=>showReviewed(+(el as HTMLElement).dataset.i!)));
  const cap=hist.filter(m=>m.captured).map(m=>GLYPH[m.captured!]).join(' ');
  $('#captured').textContent=cap;
  $('#status').textContent=over?resultText:thinking?'ياسمين تفكر…':game.turn()===playerColor?'دورك يا محمد':'دور ياسمين';
}
function findKing(g:Chess,c:string){for(const row of g.board())for(const p of row)if(p&&p.type==='k'&&p.color===c)return p.square;return null}
function drawBadges(g:Chess){
  let winner:string|null=null;
  if(game.isCheckmate())winner=game.turn()==='w'?'b':'w';
  else if(resultText.includes('فزت'))winner=playerColor; else if(resultText.includes('فازت ياسمين'))winner=playerColor==='w'?'b':'w';
  for(const c of ['w','b']){const k=findKing(g,c);if(!k)continue;const{x,y}=sqXY(k);const b=document.createElement('div');b.className='badge';
    b.textContent=winner===null?'=':winner===c?'👑':'✖️';b.style.left=(x*12.5+7)+'%';b.style.top=(y*12.5-2)+'%';$('#board').appendChild(b);}
}
function drawArrows(){
  const svg=$('#arrows');const colors=['#81b64c','#4c9be8','#e8b64c'];let h='';
  if(coach&&coachLines.length&&game.turn()===playerColor&&!over){
    coachLines.slice(0,3).forEach((l,i)=>{const a=sqXY(l.move.slice(0,2)),b=sqXY(l.move.slice(2,4));
      h+=`<defs><marker id="ah${i}" markerWidth="4" markerHeight="4" refX="2.4" refY="2" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="${colors[i]}"/></marker></defs>
      <line x1="${a.x*100+50}" y1="${a.y*100+50}" x2="${b.x*100+50}" y2="${b.y*100+50}" stroke="${colors[i]}" stroke-width="${16-i*3}" stroke-opacity=".75" marker-end="url(#ah${i})"/>`;});
  }
  svg.innerHTML=h;
}

// ---------- Game flow ----------
function startClock(){clearInterval(clockTimer);clockTimer=setInterval(()=>{if(over)return;clocks[game.turn()]-=0.25;if(clocks[game.turn()]<=0){endGame(game.turn()===playerColor?'انتهى وقتك — فازت ياسمين':'انتهى وقت ياسمين — فزت يا محمد 🎉')}render()},250)}
function newGame(){game=new Chess();over=false;resultText='';selected=null;lastMove=null;reviewFen=null;reviewed=[];reviewIdx=-1;filterCls=null;clocks={w:600,b:600};
  $('#endCard').style.display='none';$('#reviewBox').innerHTML='';startClock();render();maybeYasmin();updateCoach();}
function endGame(text:string){if(over)return;over=true;resultText=text;$('#endTitle').textContent=text;$('#endCard').style.display='block';
  const hist=store.get('yc-history',[]);hist.unshift({date:new Date().toISOString(),result:text,moves:game.history().join(' '),level});store.set('yc-history',hist.slice(0,50));renderHistory();render();}
function checkEnd(){if(game.isCheckmate()){endGame(game.turn()===playerColor?'كش مات — فازت ياسمين':'كش مات — فزت يا محمد 🎉');return true}
  if(game.isDraw()||game.isStalemate()){endGame('تعادل 🤝');return true}return false}
function tryMove(from:string,to:string,promo='q'):boolean{
  if(over||thinking||game.turn()!==playerColor)return false;
  const piece=game.get(from as any);
  if(piece?.type==='p'&&(to[1]==='8'||to[1]==='1')&&promo==='ask'){showPromo(from,to);return false}
  let m:any;try{m=game.move({from,to,promotion:promo})}catch{return false}
  if(!m)return false; lastMove={from,to};selected=null;reviewFen=null;coachLines=[];render();
  if(!checkEnd()){maybeYasmin()} return true;
}
function showPromo(from:string,to:string){const w=$('#boardWrap');const d=document.createElement('div');d.className='promo';
  d.innerHTML=`<div>${['q','r','b','n'].map(p=>`<button data-p="${p}">${GLYPH[p]}</button>`).join('')}</div>`;w.appendChild(d);
  d.querySelectorAll('button').forEach(b=>b.addEventListener('click',()=>{d.remove();tryMove(from,to,(b as HTMLElement).dataset.p)}));}
async function maybeYasmin(){
  if(over||game.turn()===playerColor)return; thinking=true;render();
  const t0=Date.now();
  const lines=await engine.analyze(game.fen(),6,level>=1200?900:650);
  let uci=lines[0]?.move;
  if(lines.length){
    const best=lines[0].cp;
    const windowCp:Record<number,number>={400:220,600:140,800:60,1000:40,1200:25,1400:12};
    const cap:Record<number,number>={400:350,600:220,800:120,1000:90,1200:60,1400:35};
    const cands=lines.filter(l=>best-l.cp<=Math.min(windowCp[level]??60,cap[level]??120)&&l.mate===null||l===lines[0]);
    const pool=cands.length?cands:[lines[0]];
    // weighted toward best
    const pick=pool[Math.min(pool.length-1,Math.floor(Math.pow(Math.random(),1.6)*pool.length))];
    uci=pick.move;
  }
  const wait=Math.max(0,650+Math.random()*700-(Date.now()-t0));
  await new Promise(r=>setTimeout(r,wait));
  thinking=false;
  if(uci){try{const m=game.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||'q'});if(m)lastMove={from:m.from,to:m.to}}catch{}}
  render(); if(!checkEnd())updateCoach();
}
async function updateCoach(){
  const card=$('#coachCard');card.style.display=coach?'block':'none';
  if(!coach||over||game.turn()!==playerColor){coachLines=[];drawArrows();return}
  $('#coachList').innerHTML='<span class="muted">يحسب بأقوى محرك…</span>';
  const fen=game.fen();
  coachLines=await engine.analyze(fen,3,1100);
  if(game.fen()!==fen)return;
  const explain=(l:Line)=>{const m=sanOf(fen,l.move);if(m.includes('#'))return'كش مات!';if(m.includes('+'))return'كش يضغط على الملك';if(m.includes('x'))return'أسر يكسب مادة أو موقعًا';if(m==='O-O'||m==='O-O-O')return'تبييت — أمان الملك أولًا';const n=game.history().length;return n<12?'تطوير وسيطرة على الوسط':'تحسين موقع وتنفيذ الخطة'};
  $('#coachList').innerHTML=coachLines.slice(0,3).map((l,i)=>`<button class="coachMove" data-u="${l.move}"><span class="rank" style="color:${['#81b64c','#4c9be8','#e8b64c'][i]}">${i+1}</span><b>${sanOf(fen,l.move)}</b><span class="ev">${l.mate!==null?('#'+l.mate):((l.cp/100).toFixed(1))}</span><span class="pv">${pvSan(fen,l.pv)}</span><span class="muted">${explain(l)}</span></button>`).join('')+`<div class="muted" dir="ltr">${engine.name} · depth ${coachLines[0]?.depth||0}</div>`;
  document.querySelectorAll('.coachMove').forEach(el=>el.addEventListener('click',()=>{const u=(el as HTMLElement).dataset.u!;tryMove(u.slice(0,2),u.slice(2,4),u[4]||'q')}));
  drawArrows();
}

// ---------- Board input (click + drag) ----------
const wrap=$('#boardWrap');let dragSq:string|null=null,dragEl:HTMLElement|null=null;
function sqAt(e:PointerEvent){const r=wrap.getBoundingClientRect();const x=Math.floor((e.clientX-r.left)/r.width*8),y=Math.floor((e.clientY-r.top)/r.height*8);
  if(x<0||x>7||y<0||y>7)return null;const f=playerColor==='w'?x:7-x,rr=playerColor==='w'?7-y:y;return FILES[f]+(rr+1)}
wrap.addEventListener('pointerdown',e=>{const sq=sqAt(e);if(!sq||over||thinking||game.turn()!==playerColor)return;
  if(selected&&selected!==sq){if(tryMove(selected,sq,'ask'))return}
  const p=game.get(sq as any);if(p&&p.color===playerColor){selected=sq;dragSq=sq;render();
    dragEl=document.querySelector(`.piece[data-sq="${sq}"]`);dragEl?.classList.add('drag');}});
wrap.addEventListener('pointermove',e=>{if(!dragEl)return;const r=wrap.getBoundingClientRect();
  dragEl.style.left=((e.clientX-r.left)/r.width*100-6.25)+'%';dragEl.style.top=((e.clientY-r.top)/r.height*100-6.25)+'%'});
wrap.addEventListener('pointerup',e=>{const sq=sqAt(e);dragEl?.classList.remove('drag');dragEl=null;
  if(dragSq&&sq&&sq!==dragSq){tryMove(dragSq,sq,'ask')}dragSq=null;render()});

// ---------- Review ----------
const BOOK=new Set(['e4','d4','Nf3','c4','e5','c5','e6','c6','d5','Nf6','Nc3','Bb5','Bc4','O-O','d6','a6','Nf3','Be7','Re1','b5','Ba4']);
async function runReview(){
  if(reviewing)return;reviewing=true;$('#reviewBox').innerHTML='<p class="muted">يحلّل المحرك كل نقلة…</p>';
  const hist=game.history({verbose:true});const g=new Chess();reviewed=[];
  for(let i=0;i<hist.length;i++){
    const fenBefore=g.fen();
    const lines=await engine.analyze(fenBefore,2,260);
    const best=lines[0];const playedUci=hist[i].from+hist[i].to+(hist[i].promotion||'');
    g.move(hist[i]);const fenAfter=g.fen();
    const after=await engine.analyze(fenAfter,1,200);
    const evalAfter=after[0]?-after[0].cp:0;
    const loss=best?Math.max(0,best.cp-evalAfter):0;
    let cls:Cls;
    const isBest=best&&best.move===playedUci;
    const sac=!!hist[i].captured&&['q','r'].includes(hist[i].piece);
    if(i<10&&BOOK.has(hist[i].san.replace(/[+#]/g,'')))cls='Book';
    else if(isBest&&sac&&loss<30)cls='Brilliant';
    else if(isBest&&best&&best.cp-(lines[1]?.cp??best.cp)>120)cls='Great';
    else if(isBest||loss<=10)cls='Best';
    else if(loss<=30)cls='Excellent';else if(loss<=60)cls='Good';
    else if(best&&best.mate!==null&&best.mate>0&&loss>200)cls='Miss';
    else if(loss<=120)cls='Inaccuracy';else if(loss<=250)cls='Mistake';else cls='Blunder';
    reviewed.push({san:hist[i].san,uci:playedUci,color:hist[i].color,cls,best:best?sanOf(fenBefore,best.move):'',fenAfter,fenBefore});
    $('#reviewBox').innerHTML=`<p class="muted">يحلّل… ${i+1}/${hist.length}</p>`;
  }
  reviewing=false;renderReview();render();
}
function accuracy(color:string){const r=reviewed.filter(x=>x.color===color);if(!r.length)return 0;
  const w:Record<Cls,number>={Brilliant:100,Great:100,Best:100,Excellent:95,Good:88,Book:100,Inaccuracy:65,Mistake:40,Blunder:10,Miss:25};
  return Math.round(r.reduce((a,x)=>a+w[x.cls],0)/r.length*10)/10}
function renderReview(){
  const classes:Cls[]=['Brilliant','Great','Best','Excellent','Good','Book','Inaccuracy','Mistake','Blunder','Miss'];
  const cnt=(c:Cls,col:string)=>reviewed.filter(r=>r.cls===c&&r.color===col).length;
  let h=`<p><b>Accuracy — محمد ${accuracy(playerColor)}% · ياسمين ${accuracy(playerColor==='w'?'b':'w')}%</b></p>
  <table><tr><th>Classification</th><th>محمد</th><th>ياسمين</th></tr>
  ${classes.map(c=>`<tr class="click" data-cls="${c}"><td>${CLS_ICON[c]} ${c}</td><td>${cnt(c,playerColor)}</td><td>${cnt(c,playerColor==='w'?'b':'w')}</td></tr>`).join('')}</table><div id="filterList">`;
  if(filterCls)h+=reviewed.map((r,i)=>r.cls===filterCls?`<button class="coachMove" data-i="${i}"><b>${Math.floor(i/2)+1}${r.color==='b'?'…':'.'} ${r.san}</b><span>${CLS_ICON[r.cls]} ${r.cls}</span><span class="muted">Best was ${r.best}</span></button>`:'').join('')||'<p class="muted">لا نقلات</p>';
  h+='</div>';$('#reviewBox').innerHTML=h;
  document.querySelectorAll('#reviewBox tr.click').forEach(el=>el.addEventListener('click',()=>{filterCls=(el as HTMLElement).dataset.cls as Cls;renderReview()}));
  document.querySelectorAll('#filterList button').forEach(el=>el.addEventListener('click',()=>showReviewed(+(el as HTMLElement).dataset.i!)));
}
function showReviewed(i:number){if(!reviewed[i])return;reviewIdx=i;reviewFen=reviewed[i].fenAfter;render();
  $('#status').textContent=`${reviewed[i].san} — ${CLS_ICON[reviewed[i].cls]} ${reviewed[i].cls} · Best was ${reviewed[i].best}`}

// ---------- Training ----------
const PLAN=[['تكتيك وألغاز',30],['مباراة جدية ضد ياسمين',45],['تحليل أخطاء المباراة بالمحرك',25],['افتتاحيات / نهايات بالتناوب',20]];
function renderPlan(){
  const today=new Date().toISOString().slice(0,10);const done=store.get('yc-plan-'+today,[false,false,false,false]);
  $('#plan').innerHTML=PLAN.map((p,i)=>`<label class="chk"><input type="checkbox" data-i="${i}" ${done[i]?'checked':''}> ${p[0]} <span class="muted">${p[1]} دقيقة</span></label>`).join('');
  document.querySelectorAll('#plan input').forEach(el=>el.addEventListener('change',()=>{const d=store.get('yc-plan-'+today,[false,false,false,false]);d[+(el as HTMLElement).dataset.i!]=(el as HTMLInputElement).checked;store.set('yc-plan-'+today,d);renderPlan()}));
  let streak=0;for(let k=0;k<365;k++){const d=new Date(Date.now()-k*864e5).toISOString().slice(0,10);const v=store.get('yc-plan-'+d,null);if(v&&v.every(Boolean))streak++;else if(k>0)break}
  $('#streak').textContent=`سلسلة أيام مكتملة: ${streak} 🔥`;
  const ready=store.get('yc-ready',[false,false,false,false,false]);
  const items=['ألعب بالساعة دون توتر','أسجّل النقلات','أعرف قانون لمس القطعة','أدير وقتي في آخر المباراة','راجعت آخر 5 مباريات بالمحرك'];
  $('#ready').innerHTML=items.map((t,i)=>`<label class="chk"><input type="checkbox" data-i="${i}" ${ready[i]?'checked':''}> ${t}</label>`).join('');
  document.querySelectorAll('#ready input').forEach(el=>el.addEventListener('change',()=>{const d=store.get('yc-ready',[false,false,false,false,false]);d[+(el as HTMLElement).dataset.i!]=(el as HTMLInputElement).checked;store.set('yc-ready',d)}));
}
function renderHistory(){const h=store.get('yc-history',[]);$('#history').innerHTML=h.length?h.slice(0,10).map((x:any)=>`<div class="stage"><span>${x.result}</span><span class="muted">${new Date(x.date).toLocaleDateString('ar-EG')}</span></div>`).join(''):'لا مباريات بعد — العب أول مباراة يا بطل'}

// ---------- Wire ----------
$('#newBtn').addEventListener('click',newGame);$('#againBtn').addEventListener('click',newGame);
$('#levelSel').addEventListener('change',e=>{level=+(e.target as HTMLSelectElement).value;render()});
$('#colorSel').addEventListener('change',e=>{playerColor=(e.target as HTMLSelectElement).value as any;newGame()});
$('#coachBtn').addEventListener('click',()=>{coach=!coach;$('#coachBtn').classList.toggle('on',coach);updateCoach()});
$('#undoBtn').addEventListener('click',()=>{if(thinking)return;game.undo();game.undo();over=false;$('#endCard').style.display='none';render();updateCoach()});
$('#resignBtn').addEventListener('click',()=>endGame('استسلمت — فازت ياسمين'));
$('#fsBtn').addEventListener('click',()=>{const el=document.documentElement;document.fullscreenElement?document.exitFullscreen():el.requestFullscreen?.()});
$('#reviewBtn').addEventListener('click',runReview);
$('#tabGame').addEventListener('click',()=>{tab='game';$('#gameTab').style.display='';$('#trainTab').style.display='none';$('#tabGame').classList.add('on');$('#tabTrain').classList.remove('on');render()});
$('#tabTrain').addEventListener('click',()=>{tab='train';$('#gameTab').style.display='none';$('#trainTab').style.display='';$('#tabTrain').classList.add('on');$('#tabGame').classList.remove('on');renderPlan();renderHistory()});

renderPlan();renderHistory();newGame();
engine.init().then(()=>{render();maybeYasmin();updateCoach()});
