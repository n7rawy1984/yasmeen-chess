import { Chess } from 'chess.js';
import {
  winPct, accuracyFromLosses, classifyMove, shouldResignYasmin, evalForYasmin,
  clockShouldRun, tickClock, addIncrement, fmtClock as fmtClockPure, canMateWith,
  validateSavedGame, SAVE_VERSION, pickLineIndex, levelProfile, bookMove,
  type Cls, type EngineLine as Line,
} from './logic';
import './style.css';

const GLYPH: Record<string,string> = {k:'♚',q:'♛',r:'♜',b:'♝',n:'♞',p:'♟'};
const FILES='abcdefgh';
const CLS_META:Record<Cls,{icon:string;color:string}> = {
  Brilliant:{icon:'!!',color:'#1baca6'}, Great:{icon:'!',color:'#5c8bb0'},
  Best:{icon:'★',color:'#81b64c'}, Excellent:{icon:'✓',color:'#81b64c'},
  Good:{icon:'✓',color:'#95b776'}, Book:{icon:'▤',color:'#a88865'},
  Inaccuracy:{icon:'?!',color:'#f0c15c'}, Mistake:{icon:'?',color:'#e6912c'},
  Blunder:{icon:'??',color:'#ca3431'}, Miss:{icon:'✗',color:'#e58bb1'},
};
const CLASSES=Object.keys(CLS_META) as Cls[];

// ---------- Stockfish worker ----------
class Engine{
  w:Worker|null=null; ready=false; name='Stockfish 19 Lite'; queue:Promise<any>=Promise.resolve(); cur:((l:Line[])=>void)|null=null; curTag=''; lines=new Map<number,Line>();
  readyPromise:Promise<void>|null=null; restarts=0;
  init():Promise<void>{
    if(this.readyPromise)return this.readyPromise;
    this.readyPromise=(async()=>{
      const multi = typeof SharedArrayBuffer!=='undefined' && (window as any).crossOriginIsolated;
      const file = multi? 'stockfish-19-lite.js':'stockfish-19-lite-single.js';
      this.name = `Stockfish 19 Lite${multi?' (multi-thread)':' (single-thread)'} · 1.8MB`;
      try{
        this.w=new Worker(`/engine/${file}`);
        this.w.onmessage=(e)=>this.onMsg(String(e.data));
        this.w.onerror=()=>{this.ready=false;renderEngine();this.restart()};
        this.send('uci');
        await new Promise<void>((res)=>{const t=setInterval(()=>{if(this.ready){clearInterval(t);res()}},100);setTimeout(()=>{clearInterval(t);res()},15000)});
        if(this.ready){
          // Use the multi-thread build properly when cross-origin isolated;
          // Hash sized to the device so a phone is not starved of memory.
          const cores=(navigator as any).hardwareConcurrency||4;
          if(multi)this.send(`setoption name Threads value ${Math.max(1,Math.min(4,cores-1))}`);
          const mem=(navigator as any).deviceMemory||4;
          this.send(`setoption name Hash value ${mem>=8?128:64}`);
          this.send('isready');
        }
      }catch{ this.w=null; this.ready=false; }
      renderEngine();
    })();
    return this.readyPromise;
  }
  async restart(){
    // Worker is wedged (no bestmove after stop): kill it and start fresh so
    // the queue can never be poisoned by a late bestmove from a dead search.
    try{this.w?.terminate()}catch{}
    this.w=null;this.ready=false;this.cur=null;this.curTag='';this.readyPromise=null;
    if(this.restarts<3){this.restarts++;await this.init()}
  }
  send(s:string){this.w?.postMessage(s)}
  onMsg(s:string){
    if(s.startsWith('id name')){this.name=s.slice(8).trim()+` · Lite 1.8MB`;renderEngine()}
    if(s==='uciok'){this.ready=true;this.restarts=0}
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
    if(s.startsWith('bestmove')&&this.cur){const cb=this.cur;this.cur=null;this.curTag='';cb([...this.lines.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v))}
  }
  cancelTag(tag:string){ if(this.cur&&this.curTag===tag)this.send('stop'); }
  analyze(fen:string,multipv:number,movetime:number,tag=''):Promise<Line[]>{
    const run=async():Promise<Line[]>=>{
      // Never send a search before UCI init finished: early messages can be
      // lost by the worker, leaving the caller waiting for its deadline.
      await Promise.race([this.init(),new Promise(r=>setTimeout(r,16000))]);
      if(!this.w||!this.ready)return [];
      return new Promise<Line[]>((res)=>{
        this.lines.clear(); this.curTag=tag;
        let done=false;
        const finish=(l:Line[])=>{if(!done){done=true;this.cur=null;this.curTag='';res(l)}};
        this.cur=(l)=>finish(l);
        this.send(`setoption name MultiPV value ${multipv}`);
        this.send(`position fen ${fen}`);
        this.send(`go movetime ${movetime}`);
        setTimeout(()=>{if(!done)this.send('stop')},movetime+4000);
        // Hard deadline: stop, give the engine a grace period to answer with
        // bestmove, and only then resolve. If it still hasn't answered the
        // worker is wedged — restart it instead of starting the next search
        // on top of a live one (a late bestmove would resolve the WRONG call).
        setTimeout(async()=>{
          if(done)return;
          this.send('stop');
          await new Promise(r=>setTimeout(r,2500));
          if(done)return;
          const partial=[...this.lines.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v);
          finish(partial);
          await this.restart();
        },movetime+7000);
      });
    };
    const p=this.queue.then(run,run); this.queue=p.catch(()=>{}); return p;
  }
}
const engine=new Engine();

// ---------- State ----------
let game=new Chess();
let playerColor:'w'|'b'='w', level=800, coach=false;
let selected:string|null=null, lastMove:{from:string,to:string}|null=null, thinking=false, over=false, resultText='';
// Time controls: base seconds + increment seconds per move. base=0 = no clock.
type TC={id:string;label:string;ar:string;base:number;inc:number};
const TIME_CONTROLS:TC[]=[
 {id:'none',label:'∞',ar:'بدون وقت — للتعلم',base:0,inc:0},
 {id:'1+0',label:'1+0',ar:'دقيقة',base:60,inc:0},
 {id:'1+1',label:'1+1',ar:'دقيقة + ثانية لكل نقلة',base:60,inc:1},
 {id:'2+1',label:'2+1',ar:'دقيقتان + ثانية',base:120,inc:1},
 {id:'3+0',label:'3+0',ar:'٣ دقائق',base:180,inc:0},
 {id:'3+2',label:'3+2',ar:'٣ دقائق + ثانيتان',base:180,inc:2},
 {id:'5+0',label:'5+0',ar:'٥ دقائق',base:300,inc:0},
 {id:'5+3',label:'5+3',ar:'٥ دقائق + ٣ ثوانٍ',base:300,inc:3},
 {id:'10+0',label:'10+0',ar:'١٠ دقائق',base:600,inc:0},
 {id:'10+5',label:'10+5',ar:'١٠ دقائق + ٥ ثوانٍ',base:600,inc:5},
 {id:'15+10',label:'15+10',ar:'١٥ دقيقة + ١٠ ثوانٍ',base:900,inc:10},
 {id:'30+0',label:'30+0',ar:'٣٠ دقيقة',base:1800,inc:0},
 {id:'30+20',label:'30+20',ar:'٣٠ دقيقة + ٢٠ ثانية',base:1800,inc:20},
];
const tcById=(id:string)=>TIME_CONTROLS.find(t=>t.id===id)||TIME_CONTROLS[9]; // default 10+5
let tc:TC=tcById('10+5');
let colorChoice:'w'|'b'|'random'='w';
let started=false; // false = setup screen, no clock, no moves accepted
let orientation:'w'|'b'='w'; // board flip, independent of the color Mohamed plays
let winnerColor:'w'|'b'|null=null;
let gameSeq=0; // invalidates in-flight engine work when the game is replaced
let pendingSave:any=null; // saved game offered for resume on the setup screen
let lowTimeWarned={w:false,b:false};
let drawOfferKey='';
let clocks={w:600,b:600}, clockTimer:any=null, lastTickAt=0, lastSaveAt=0;
let resultInfo:{title:string;sub:string}|null=null;
let coachLines:Line[]=[];
type Reviewed={san:string;uci:string;color:string;cls:Cls;bestSan:string;bestUci:string;fenAfter:string;fenBefore:string;evalWhite:number;mateWhite:number|null;winLoss:number;comment:string;evalBefore:number;evalAfterMover:number;piece:string;captured:string|null;bestMate:number|null;mateAfterMover:number|null;depth:number;bestPv:string[];secondCp:number|null;secondUci:string;replyPv:string[]};
let analysisDepth=0; const ANALYSIS_MS=700;
let reviewed:Reviewed[]=[], reviewing=false, filterCls:Cls|null=null;
let reviewMode=false, reviewIdx=-1; // -1 = start position / summary
let currentTab='game', styleKey=''; // which tab is open; style page rendered for which game state
const $=(s:string)=>document.querySelector(s) as HTMLElement;
const store={get(k:string,d:any){try{return JSON.parse(localStorage.getItem(k)||'')??d}catch{return d}},set(k:string,v:any){localStorage.setItem(k,JSON.stringify(v))}};

document.querySelector('#app')!.innerHTML=`
<header><h1>♟️ شطرنج ياسمين</h1><div class="engine" id="engineName">Stockfish…</div></header>
<main id="gameTab">
 <div id="boardBlock">
 <div class="bar"><div class="avatar"><img alt="ياسمين" src="/yasmin.svg"></div><div class="who"><div class="nm">ياسمين <span class="sub" id="lvlLbl"></span></div><div class="sub" id="status">دورك يا محمد</div></div><div class="clock" id="clockTop">10:00</div></div>
 <div id="boardRow">
  <div id="evalBar" style="display:none"><div id="evalWhite"></div><div id="evalLbl">0.0</div></div>
  <div id="boardWrap"><div id="board"></div><svg id="arrows" viewBox="0 0 800 800"></svg><div id="clsBadge" style="display:none"></div></div>
 </div>
 <div id="reviewNav" style="display:none">
   <button id="rvFirst" title="Start">⏮</button><button id="rvPrev" title="Previous">◀</button>
   <span id="rvCount" dir="ltr"></span>
   <button id="rvNext" title="Next">▶</button><button id="rvLast" title="End">⏭</button>
   <button id="rvExit">خروج من التحليل</button>
 </div>
 <div id="coachComment" style="display:none"></div>
 <div class="bar"><div class="avatar me"><img alt="محمد" src="/mohamed.svg"></div><div class="who"><div class="nm">محمد</div><div class="sub" id="captured"></div></div><div class="clock on" id="clockBot">10:00</div></div>
 <div id="clockNote" style="display:none"></div>
 <div id="drawOffer" style="display:none"><span>ياسمين تعرض التعادل 🤝</span><button class="primary" id="drawAccept">قبول التعادل</button><button id="drawDecline">رفض وأكمل</button></div>
 <div id="resultBanner" style="display:none"><div id="resultTitle" dir="ltr"></div><div id="resultSub" dir="ltr"></div>
  <div class="row resultActions">
   <button class="primary" id="resultRematch">🔁 إعادة بنفس الإعدادات</button>
   <button id="resultNew">⚙️ مباراة جديدة</button>
   <button id="resultReview">📊 التحليل</button>
   <button id="resultStyle">🧭 طريقتك</button>
   <button id="resultShare">📤 مشاركة</button>
   <button id="resultGif">🎞️ GIF</button>
  </div></div>
 </div>
 <div class="card setupCard" id="setupCard">
  <h3>⚙️ إعداد المباراة</h3>
  <button class="primary resumeBtn" id="resumeBtn" style="display:none"></button>
  <div class="setupLbl">لونك</div>
  <div class="seg" id="colorSeg">
   <button data-color="w">♔ أبيض</button><button data-color="random">🎲 عشوائي</button><button data-color="b">♚ أسود</button>
  </div>
  <div class="setupLbl">مستوى ياسمين</div>
  <div class="seg" id="levelSeg">${[400,600,800,1000,1200,1400].map(l=>`<button data-level="${l}">${l}</button>`).join('')}</div>
  <div class="setupLbl">التوقيت <span class="muted">(دقائق + ثوانٍ تُضاف بعد كل نقلة)</span></div>
  <div class="tcGrid" id="tcGrid">${TIME_CONTROLS.map(t=>`<button data-tc="${t.id}" title="${t.ar}"><b dir="ltr">${t.label}</b><span>${t.ar}</span></button>`).join('')}</div>
  <div class="setupLbl">وضع التعلم <span class="muted">(أفضل ٣ نقلات — والساعة تجري دائمًا حتى أثناءه)</span></div>
  <div class="seg" id="coachSeg"><button data-coach="0">إيقاف</button><button data-coach="1">🎓 تشغيل</button></div>
  <button class="primary startBtn" id="startBtn">▶ ابدأ اللعب</button>
 </div>
 <div class="panel" id="gamePanel" style="display:none"><div class="row">
  <button class="primary" id="newBtn">⚙️ مباراة جديدة</button>
  <button id="rematchBtn">🔁 إعادة</button>
  <button id="coachBtn">🎓 وضع التعلم</button><button id="undoBtn">تراجع</button>
  <button id="drawBtn">🤝 عرض تعادل</button><button id="resignBtn">🏳️ استسلام</button>
  <button id="flipBtn">⇅ قلب اللوحة</button><button id="fsBtn">⛶ ملء الشاشة</button>
 </div><div class="row" style="margin-top:8px">
  <button id="shareBtn">📤 شارك المباراة مع ياسمين</button>
  <button class="primary" id="styleBtn">🧭 طريقتك يا محمد</button>
  <button id="gifBtn">🎞️ تحميل GIF للمباراة</button>
 </div></div>
 <div class="card" id="shareCard" style="display:none">
  <div class="row" style="justify-content:space-between"><h3 style="margin:0">📤 مشاركة المباراة</h3><button id="shareClose">إغلاق ✖</button></div>
  <p id="shareMsg" style="margin:10px 0;font-size:16px;line-height:1.7"></p>
  <textarea id="shareText" readonly dir="auto" style="display:none;width:100%;box-sizing:border-box;min-height:130px;background:#1b1a17;color:#fff;border:1px solid #555;border-radius:8px;padding:10px;font-family:inherit;font-size:14px"></textarea>
  <div class="row" style="margin-top:10px"><button class="primary" id="shareAppsBtn" style="display:none">مشاركة عبر التطبيقات</button></div>
 </div>
 <div class="card" id="gifCard" style="display:none"><div class="row" style="justify-content:space-between"><h3 style="margin:0">🎞️ خيارات الـGIF</h3><button id="gifClose">⬅ عودة</button></div>
  <div class="row">
   <select id="gifContent"><option value="board">اللوحة والنقلات بس</option><option value="names">مع الأسماء والنتيجة</option></select>
   <select id="gifSpeed"><option value="900">بطيء</option><option value="500" selected>متوسط</option><option value="250">سريع</option></select>
   <button class="primary" id="gifGo">تحميل GIF</button>
  </div><div class="muted" id="gifProg" style="margin-top:8px"></div></div>
 <div class="card" id="coachCard" style="display:none"><h3>🎓 أفضل 3 نقلات — بكامل قوة المحرك</h3><div id="coachList" class="muted">يحسب…</div></div>
 <div class="card"><h3>النقلات</h3><div class="moves" id="moveList"></div></div>
</main>
<main id="reviewTab" style="display:none">
 <div id="boardSlotReview"></div>
 <div class="card" id="reviewCard">
  <div class="row" style="justify-content:space-between"><h3 style="margin:0">📊 تحليل المباراة · Game Review</h3><button id="reviewBack">⬅ المباراة</button></div>
  <div class="row" style="margin:8px 0"><button class="primary" id="reviewBtn">بدء / تحديث التحليل</button><button class="primary" id="styleBtn2">🧭 طريقتك يا محمد</button><button id="againBtn">مباراة جديدة</button></div>
  <div id="reviewBox"><p class="muted">لسه مفيش تحليل — اضغط «بدء / تحديث التحليل» وتظهر هنا الدقة وإحصاءات التصنيفات للاعبين.</p></div>
 </div>
</main>
<main id="styleTab" style="display:none">
 <div class="card styleCard" id="styleCard"></div>
</main>
<main id="trainTab" style="display:none">
 <div class="panel"><button class="primary" id="trainBack">⬅ عودة للمباراة</button></div>
 <div class="card"><h3>🏆 طريق البطولات — ساعتين كل يوم</h3><div id="plan"></div><div class="muted" id="streak"></div></div>
 <div class="card"><h3>مراحل المستوى</h3>${[[800,'أساسيات، ما تعلّقش قطع، ماتات بسيطة'],[1000,'تكتيك: شوكة، ربط، هجوم مكشوف'],[1200,'افتتاحيات ثابتة ونهايات رخ'],[1400,'تخطيط وحساب أعمق — جاهز للنادي'],['1400+','بطولات وناس أقوياء وانت ندّ']].map(s=>`<div class="stage"><b>${s[0]}</b><span class="muted">${s[1]}</span></div>`).join('')}</div>
 <div class="card"><h3>جاهزية النادي والبطولة</h3><div id="ready"></div></div>
 <div class="card"><h3>مبارياتي المحفوظة</h3><div id="history" class="muted"></div></div>
 <div class="card"><h3>تشخيص</h3><p class="muted">لو حصل خطأ، انسخ سجل الأخطاء المحلي وابعه لياسمين في المحادثة.</p><button id="copyErrorsBtn">📋 نسخ سجل الأخطاء</button></div>
</main>
<nav class="tabs"><button id="tabGame" class="on">♟️ المباراة</button><button id="tabReview">📊 التحليل</button><button id="tabStyle">🧭 طريقتك</button><button id="tabTrain">🎓 التدريب</button></nav>`;

// ---------- Sound (soft, synthesized) ----------
let audioCtx:AudioContext|null=null;
function sound(kind:'move'|'capture'|'check'|'castle'){
  try{
    audioCtx=audioCtx||new (window.AudioContext||(window as any).webkitAudioContext)();
    if(audioCtx.state==='suspended')audioCtx.resume();
    const t=audioCtx.currentTime, o=audioCtx.createOscillator(), g=audioCtx.createGain();
    o.type='sine'; o.frequency.setValueAtTime(kind==='check'?880:kind==='capture'?180:kind==='castle'?320:240,t);
    o.frequency.exponentialRampToValueAtTime(kind==='check'?660:90,t+0.07);
    g.gain.setValueAtTime(kind==='check'?0.05:0.09,t);
    g.gain.exponentialRampToValueAtTime(0.0001,t+0.09);
    o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t+0.1);
  }catch{}
}

// ---------- Persistent board DOM (pieces slide, never rebuilt) ----------
const boardEl=$('#board'), wrap=$('#boardWrap');
const sqEls=new Map<string,HTMLElement>();
type PieceEl={el:HTMLElement;sq:string;type:string;color:string};
const pieces=new Map<number,PieceEl>(); let nextPieceId=1;
function sqXY(sq:string){let f=FILES.indexOf(sq[0]),r=+sq[1]-1;if(orientation==='b'){f=7-f;r=7-r}return{x:f,y:7-r}}
function buildSquares(){
  boardEl.querySelectorAll('.sq').forEach(e=>e.remove()); sqEls.clear();
  for(let y=0;y<8;y++)for(let x=0;x<8;x++){
    const f=orientation==='w'?x:7-x, r=orientation==='w'?7-y:y;
    const sq=FILES[f]+(r+1); const d=document.createElement('div');
    d.className=`sq ${(f+r)%2?'l':'d'}`; d.style.left=x*12.5+'%'; d.style.top=y*12.5+'%'; d.dataset.sq=sq;
    const col=(f+r)%2?'#739552':'#eaeed2';
    if(x===0)d.innerHTML+=`<span class="coord r" style="color:${col}">${r+1}</span>`;
    if(y===7)d.innerHTML+=`<span class="coord f" style="color:${col}">${FILES[f]}</span>`;
    boardEl.appendChild(d); sqEls.set(sq,d);
  }
}
function placeEl(p:PieceEl,animate:boolean){
  const {x,y}=sqXY(p.sq);
  p.el.classList.toggle('noanim',!animate);
  p.el.style.left=x*12.5+'%'; p.el.style.top=y*12.5+'%';
  if(!animate)requestAnimationFrame(()=>p.el.classList.remove('noanim'));
}
function makePiece(sq:string,type:string,color:string):PieceEl{
  const el=document.createElement('div'); el.className='piece';
  el.innerHTML=`<img alt="" draggable="false" src="/pieces/${color}${type.toUpperCase()}.svg">`;
  boardEl.appendChild(el);
  const p={el,sq,type,color}; pieces.set(nextPieceId++,p); placeEl(p,false); return p;
}
function pieceAt(sq:string){for(const p of pieces.values())if(p.sq===sq)return p;return null}
function removePiece(p:PieceEl,fade:boolean){
  for(const [id,v] of pieces)if(v===p)pieces.delete(id);
  if(fade){p.el.classList.add('captured');setTimeout(()=>p.el.remove(),90)}else p.el.remove();
}
let settleInstant=false; // set when a dragged piece is dropped on its target
/** Reconcile DOM pieces with a FEN. If animUci given, that piece slides. */
function syncBoard(fen:string,animUci?:string){
  const g=new Chess(fen); const target=new Map<string,{type:string;color:string}>();
  for(const row of g.board())for(const p of row)if(p)target.set(p.square,{type:p.type,color:p.color});
  let animated:PieceEl|null=null;
  if(animUci){
    const from=animUci.slice(0,2), to=animUci.slice(2,4);
    const mover=pieceAt(from);
    if(mover){
      const victim=pieceAt(to);
      if(victim&&victim!==mover)removePiece(victim,true);
      // en passant victim
      if(mover.type==='p'&&from[0]!==to[0]&&!victim){const ep=pieceAt(to[0]+from[1]);if(ep)removePiece(ep,true)}
      mover.sq=to; animated=mover;
      const t=target.get(to);
      if(t&&(t.type!==mover.type||t.color!==mover.color)){mover.type=t.type;mover.color=t.color;mover.el.innerHTML=`<img alt="" draggable="false" src="/pieces/${t.color}${t.type.toUpperCase()}.svg">`}
      mover.el.style.zIndex='8'; placeEl(mover,!settleInstant);
      setTimeout(()=>{mover.el.style.zIndex='3'},100);
      // castling rook
      if(mover.type==='k'&&Math.abs(FILES.indexOf(to[0])-FILES.indexOf(from[0]))===2){
        const rank=from[1], rookFrom=(to[0]==='g'?'h':'a')+rank, rookTo=(to[0]==='g'?'f':'d')+rank;
        const rook=pieceAt(rookFrom); if(rook){rook.sq=rookTo;placeEl(rook,!settleInstant)}
      }
    }
  }
  // reconcile the rest: keep matching pieces, move instantly, add/remove as needed
  const used=new Set<PieceEl>(); if(animated)used.add(animated);
  for(const [sq,t] of target){
    if(animated&&animated.sq===sq)continue;
    let p=pieceAt(sq);
    if(p&&(p.type!==t.type||p.color!==t.color)){removePiece(p,false);p=null}
    if(!p){
      // reuse a spare piece of same type/color from a square no longer occupied correctly
      for(const cand of pieces.values()){
        if(used.has(cand)||cand.type!==t.type||cand.color!==t.color)continue;
        const ct=target.get(cand.sq);
        if(!ct||ct.type!==cand.type||ct.color!==cand.color){p=cand;break}
      }
      if(p){p.sq=sq;placeEl(p,false)}else p=makePiece(sq,t.type,t.color);
    }
    used.add(p);
  }
  // oxlint-disable-next-line unicorn/no-useless-spread -- removePiece mutates the map
  for(const p of [...pieces.values()])if(!used.has(p))removePiece(p,false);
  settleInstant=false;
  updateHighlights(g);
}
function legalTargets(sq:string){try{return game.moves({square:sq as any,verbose:true})}catch{return[]}}
function updateHighlights(g?:Chess){
  const cur=g||new Chess(reviewMode&&reviewIdx>=0?reviewed[reviewIdx].fenAfter:game.fen());
  const checkSq=cur.inCheck()?findKing(cur,cur.turn()):null;
  const targets=selected&&!reviewMode?legalTargets(selected):[];
  const dotSq=new Set(targets.filter(m=>!m.captured).map(m=>m.to));
  const ringSq=new Set(targets.filter(m=>m.captured).map(m=>m.to));
  const lm=reviewMode&&reviewIdx>=0?{from:reviewed[reviewIdx].uci.slice(0,2),to:reviewed[reviewIdx].uci.slice(2,4)}:lastMove;
  for(const [sq,el] of sqEls){
    el.classList.toggle('sel',selected===sq);
    el.classList.toggle('last',!!lm&&(lm.from===sq||lm.to===sq));
    el.classList.toggle('chk',checkSq===sq);
    el.classList.toggle('dot',dotSq.has(sq as any));
    el.classList.toggle('ring',ringSq.has(sq as any));
  }
}
function findKing(g:Chess,c:string){for(const row of g.board())for(const p of row)if(p&&p.type==='k'&&p.color===c)return p.square;return null}
function drawBadges(){
  boardEl.querySelectorAll('.badge').forEach(e=>e.remove());
  if(!started||!over)return;
  const winner=winnerColor;
  for(const c of ['w','b']){const k=findKing(game,c);if(!k)continue;const{x,y}=sqXY(k);const b=document.createElement('div');
    const kind=winner===null?'draw':winner===c?'win':'lose';
    b.className='badge '+kind;
    const col=kind==='win'?'#2e9e3f':kind==='lose'?'#d32f2f':'#e8b64c';
    b.innerHTML=`<svg viewBox="0 0 24 24" aria-label="${kind}"><rect x="4" y="2" width="2.4" height="20" rx="1" fill="#333"/><path d="M6.4 2.5 L21 6.5 L6.4 11 Z" fill="${col}" stroke="#fff" stroke-width="1"/></svg>`;
    // small flag, clamped fully inside the board
    b.style.left=Math.min(95,x*12.5+7.4)+'%';b.style.top=Math.max(0.4,Math.min(95,y*12.5+0.4))+'%';boardEl.appendChild(b);}
}
function arrowSvg(from:string,to:string,color:string,width:number,id:string){
  const a=sqXY(from),b=sqXY(to);
  const x1=a.x*100+50,y1=a.y*100+50,x2=b.x*100+50,y2=b.y*100+50;
  const ang=Math.atan2(y2-y1,x2-x1), shrink=34;
  const ex=x2-Math.cos(ang)*shrink, ey=y2-Math.sin(ang)*shrink;
  return `<defs><marker id="${id}" markerWidth="3.2" markerHeight="3.2" refX="1.6" refY="1.6" orient="auto"><path d="M0,0 L3.2,1.6 L0,3.2 z" fill="${color}"/></marker></defs>
  <line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="${color}" stroke-width="${width}" stroke-opacity=".8" stroke-linecap="round" marker-end="url(#${id})"/>`;
}
function drawArrows(){
  let h='';
  if(reviewMode&&reviewIdx>=0){
    const r=reviewed[reviewIdx];
    if(r.bestUci&&r.bestUci!==r.uci&&['Inaccuracy','Mistake','Blunder','Miss','Good','Excellent'].includes(r.cls))
      h+=arrowSvg(r.bestUci.slice(0,2),r.bestUci.slice(2,4),'#81b64c',17,'ahBest');
  }else if(coach&&coachLines.length&&game.turn()===playerColor&&!over){
    const colors=['#81b64c','#4c9be8','#e8b64c'];
    coachLines.slice(0,3).forEach((l,i)=>{h+=arrowSvg(l.move.slice(0,2),l.move.slice(2,4),colors[i],17-i*3,'ah'+i)});
  }
  $('#arrows').innerHTML=h;
}

// ---------- UI render (no board rebuild) ----------
function renderEngine(){const e=$('#engineName');if(e)e.textContent=engine.name+(engine.ready?' · جاهز':' · يحمّل…')}
function fmtClock(s:number){return fmtClockPure(s,tc.base)}
// Mohamed's decision: the clock ALWAYS runs in a live timed game — learning
// mode, any tab, engine thinking. Only setup / game-over / no-time stop it.
function clockRunning(){return clockShouldRun({started,over,base:tc.base})}
function sanOf(fen:string,uci:string){try{const g=new Chess(fen);const m=g.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||'q'});return m?m.san:uci}catch{return uci}}
function pvSan(fen:string,pv:string[]){const g=new Chess(fen);const out:string[]=[];for(const u of pv.slice(0,8)){try{const m=g.move({from:u.slice(0,2),to:u.slice(2,4),promotion:u[4]||'q'});if(!m)break;out.push(m.san)}catch{break}}return out.join(' ')}
function renderClocks(){
  const topColor=playerColor==='w'?'b':'w';
  $('#clockTop').textContent=fmtClock(clocks[topColor]);$('#clockBot').textContent=fmtClock(clocks[playerColor]);
  const low=(c:string)=>tc.base>0&&clocks[c as 'w'|'b']<20?' low':'';
  $('#clockTop').className='clock'+(started&&game.turn()===topColor&&!over?' on':'')+low(topColor);
  $('#clockBot').className='clock'+(started&&game.turn()===playerColor&&!over?' on':'')+low(playerColor);
  const note=$('#clockNote');
  if(started&&!over&&tc.base>0&&coach){note.style.display='block';note.textContent='🎓 وضع التعلم — والساعة تجري'}
  else note.style.display='none';
}
function render(){
  $('#lvlLbl').textContent=`(${level})`;
  renderClocks();
  const hist=game.history({verbose:true});
  $('#moveList').innerHTML=hist.map((m,i)=>{
    const r=reviewed[i];
    const style=r?` style="color:${CLS_META[r.cls].color}" title="${r.cls}"`:'';
    return `${i%2===0?`<b>${i/2+1}.</b>`:''} <span data-i="${i}" class="${reviewMode&&i===reviewIdx?'cur':''}"${style}>${m.san}${r?` ${CLS_META[r.cls].icon}`:''}</span>`;
  }).join(' ');
  document.querySelectorAll('#moveList span').forEach(el=>el.addEventListener('click',async()=>{
    const i=+(el as HTMLElement).dataset.i!;
    try{
      if(reviewed.length===game.history().length&&reviewed.length){
        showTab('review',false);
        if(!reviewMode)enterReview();
        renderReviewSummary();
        showReviewed(i);
      }else{
        // No analysis yet: run it (with visible progress) instead of doing
        // nothing, then jump straight to the tapped move.
        await runReview();
        if(reviewed.length)showReviewed(i);
      }
    }catch(e){console.error('move click failed',e)}
  }));
  const cur=document.querySelector('#moveList span.cur') as HTMLElement|null;
  if(cur){const ml=$('#moveList');ml.scrollTop=Math.max(0,cur.offsetTop-ml.clientHeight/2+cur.offsetHeight/2)}
  $('#captured').textContent=hist.filter(m=>m.captured).map(m=>GLYPH[m.captured!]).join(' ');
  if(!reviewMode)$('#status').textContent=!started?'اختر إعداداتك واضغط «ابدأ اللعب»':over?resultText:thinking?'ياسمين تفكر…':game.turn()===playerColor?'دورك يا محمد':'دور ياسمين';
  $('#coachBtn').classList.toggle('on',coach);
  updateHighlights(); drawArrows(); drawBadges();
}

// ---------- Settings + save / restore (simplest: one key, one JSON) ----------
function saveSettings(){try{localStorage.setItem('yc-settings',JSON.stringify({colorChoice,level,tcId:tc.id,coach}))}catch{}}
function loadSettings(){
  try{const s=JSON.parse(localStorage.getItem('yc-settings')||'null');if(!s)return;
    if(['w','b','random'].includes(s.colorChoice))colorChoice=s.colorChoice;
    if([400,600,800,1000,1200,1400].includes(s.level))level=s.level;
    tc=tcById(s.tcId); coach=!!s.coach;
  }catch{}
}
function saveGame(){
  if(!started)return; // the setup preview must never overwrite a saved game
  try{localStorage.setItem('yc-game',JSON.stringify({
    v:SAVE_VERSION,pgn:game.pgn(),fen:game.fen(),playerColor,colorChoice,level,tcId:tc.id,clocks,coach,over,resultText,resultInfo,
    winnerColor,orientation,savedAt:new Date().toISOString()}))}catch{}
}
function readSave():any{
  try{return validateSavedGame(JSON.parse(localStorage.getItem('yc-game')||'null'))}catch{return null}
}
function resumeSaved(){
  const s=pendingSave||readSave(); if(!s)return;
  try{
    const g=new Chess();
    const pgnMoves=typeof s.pgn==='string'?s.pgn.replace(/\[[^\]]*\]/g,'').trim():'';
    if(pgnMoves&&pgnMoves!=='*')g.loadPgn(s.pgn);
    else if(typeof s.fen==='string')g.load(s.fen);
    game=g; playerColor=s.playerColor==='b'?'b':'w';
    colorChoice=['w','b','random'].includes(s.colorChoice)?s.colorChoice:playerColor;
    level=[400,600,800,1000,1200,1400].includes(s.level)?s.level:800;
    tc=tcById(s.tcId||'10+0'); // old saves were a fixed 10:00 clock
    clocks={w:Math.max(0,+s.clocks?.w||tc.base),b:Math.max(0,+s.clocks?.b||tc.base)};
    coach=!!s.coach; over=!!s.over; resultText=s.resultText||''; resultInfo=s.resultInfo||null;
    winnerColor=s.winnerColor==='w'||s.winnerColor==='b'?s.winnerColor:null;
    orientation=s.orientation==='b'?'b':playerColor;
    started=true; gameSeq++; thinking=false; selected=null;
    reviewed=[];reviewMode=false;reviewIdx=-1;coachLines=[];styleKey='';drawOfferKey='';
    const h=game.history({verbose:true});
    lastMove=h.length?{from:h[h.length-1].from,to:h[h.length-1].to}:null;
    exitReviewUI(); buildSquares(); syncBoard(game.fen());
    if(over)showResultBanner(); else $('#resultBanner').style.display='none';
    renderSetup(); render(); lastTickAt=Date.now();
    // The clock does NOT run while the page is closed: saved clocks resume
    // exactly as they were, so absence never steals time from either side.
    if(!over){maybeYasmin();updateCoach()}
  }catch(e){console.error('resume failed',e);showToast('المباراة المحفوظة ما اتفتحتش 🙏 ابدأ مباراة جديدة')}
}

// ---------- Setup screen ----------
function renderSetup(){
  $('#setupCard').style.display=started?'none':'block';
  $('#gamePanel').style.display=started?'':'none';
  document.querySelectorAll('#colorSeg button').forEach(b=>b.classList.toggle('on',(b as HTMLElement).dataset.color===colorChoice));
  document.querySelectorAll('#levelSeg button').forEach(b=>b.classList.toggle('on',+((b as HTMLElement).dataset.level!)===level));
  document.querySelectorAll('#tcGrid button').forEach(b=>b.classList.toggle('on',(b as HTMLElement).dataset.tc===tc.id));
  document.querySelectorAll('#coachSeg button').forEach(b=>b.classList.toggle('on',((b as HTMLElement).dataset.coach==='1')===coach));
  const rb=$('#resumeBtn');
  if(!started&&pendingSave){
    const moves=pendingSave.pgn?pendingSave.pgn.split(/\s+/).filter((x:string)=>/^\d+\./.test(x)).length:0;
    const col=pendingSave.playerColor==='b'?'بالأسود':'بالأبيض';
    const t=tcById(pendingSave.tcId||'10+0');
    rb.style.display='block';
    rb.textContent=pendingSave.over
      ?`👁️ عرض مباراتك الأخيرة (${col} · ${t.label} · ${pendingSave.resultText||'انتهت'})`
      :`▶ استئناف المباراة المحفوظة (${col} · مستوى ${pendingSave.level||800} · ${t.label} · وصلت للنقلة ${moves})`;
  }else rb.style.display='none';
}
function showSetup(){
  // Leaving a live game for setup keeps it saved and resumable.
  if(started&&!over)saveGame();
  started=false; gameSeq++; thinking=false; selected=null; coachLines=[];
  engine.cancelTag('yasmin'); engine.cancelTag('coach');
  pendingSave=readSave();
  game=new Chess(); over=false; resultText=''; resultInfo=null; winnerColor=null; lastMove=null;
  reviewed=[]; reviewMode=false; reviewIdx=-1; styleKey='';
  playerColor=colorChoice==='b'?'b':'w'; orientation=playerColor;
  clocks={w:tc.base,b:tc.base};
  exitReviewUI(); $('#resultBanner').style.display='none'; $('#drawOffer').style.display='none';
  buildSquares(); syncBoard(game.fen()); renderSetup(); render();
  window.scrollTo({top:0});
}
function startGame(rematch=false){
  if(rematch){
    // Same settings; colors swap (random choice is re-drawn).
    if(colorChoice==='random')playerColor=Math.random()<0.5?'w':'b';
    else playerColor=playerColor==='w'?'b':'w';
  }else{
    playerColor=colorChoice==='random'?(Math.random()<0.5?'w':'b'):colorChoice;
  }
  orientation=playerColor;
  game=new Chess(); started=true; gameSeq++; thinking=false; over=false;
  resultText=''; resultInfo=null; winnerColor=null; selected=null; lastMove=null;
  reviewed=[]; reviewMode=false; reviewIdx=-1; filterCls=null; coachLines=[]; styleKey=''; drawOfferKey='';
  clocks={w:tc.base,b:tc.base}; lowTimeWarned={w:false,b:false};
  $('#resultBanner').style.display='none'; $('#drawOffer').style.display='none';
  $('#reviewBox').innerHTML='<p class="muted">لسه مفيش تحليل — اضغط «بدء / تحديث التحليل» وتظهر هنا الدقة وإحصاءات التصنيفات للاعبين.</p>';
  exitReviewUI(); buildSquares(); syncBoard(game.fen());
  saveSettings(); renderSetup(); render(); lastTickAt=Date.now(); saveGame();
  window.scrollTo({top:0});
  maybeYasmin(); updateCoach();
}

// ---------- Clock ----------
function canMate(color:string):boolean{
  const mine:string[]=[], theirs:string[]=[];
  for(const row of game.board())for(const pc of row)if(pc)(pc.color===color?mine:theirs).push(pc.type);
  return canMateWith(mine,theirs);
}
function flagFall(color:'w'|'b'){
  clocks[color]=0;
  const opp=color==='w'?'b':'w';
  if(!canMate(opp)){endGame('تعادل — انتهى الوقت والخصم بلا مادة كافية للمات 🤝','time + insufficient material',null);return}
  endGame(color===playerColor?'انتهى وقتك — فازت ياسمين':'انتهى وقت ياسمين — فزت يا محمد 🎉','time',opp);
}
function startClock(){
  clearInterval(clockTimer); lastTickAt=Date.now();
  clockTimer=setInterval(()=>{
    const now=Date.now(), dt=(now-lastTickAt)/1000; lastTickAt=now;
    if(!clockRunning())return;
    const turn=game.turn() as 'w'|'b';
    const flagged=tickClock(clocks,turn,dt);
    if(clocks[turn]<=10&&!lowTimeWarned[turn]){lowTimeWarned[turn]=true;sound('check')}
    if(flagged){flagFall(flagged);render();return}
    renderClocks();
    if(now-lastSaveAt>1000){lastSaveAt=now;saveGame()}
  },100);
}
function showResultBanner(){
  if(!resultInfo)return;
  $('#resultTitle').textContent=resultInfo.title;
  $('#resultSub').textContent=resultInfo.sub;
  $('#resultBanner').style.display='block';
  $('#resultBanner').className=resultInfo.title==='You Won!'?'win':resultInfo.title==='Draw'?'draw':'lose';
}
function endGame(text:string,reason:string,winner:'w'|'b'|null){
  if(over)return; over=true; resultText=text; winnerColor=winner;
  resultInfo=winner===null
    ?{title:'Draw',sub:`Draw · ${reason}`}
    :{title:winner===playerColor?'You Won!':'Yasmin Won',
      sub:`${winner==='w'?'White':'Black'} Won · ${reason}`};
  $('#drawOffer').style.display='none';
  showResultBanner();
  if(currentTab!=='game')showToast(`انتهت المباراة: ${text}`);
  const hist=store.get('yc-history',[]);
  hist.unshift({date:new Date().toISOString(),result:text,moves:game.history().join(' '),level,tc:tc.label});
  store.set('yc-history',hist.slice(0,50)); renderHistory(); render(); saveGame();
}
function checkEnd(){
  if(game.isCheckmate()){const w=game.turn()==='w'?'b':'w';
    endGame(w===playerColor?'كش مات — فزت يا محمد 🎉':'كش مات — فازت ياسمين','checkmate',w);return true}
  if(game.isStalemate()){endGame('تعادل — جمود (لا نقلات قانونية) 🤝','stalemate',null);return true}
  if(game.isThreefoldRepetition()){endGame('تعادل — تكرار الوضع ثلاث مرات 🤝','threefold repetition',null);return true}
  if(game.isInsufficientMaterial()){endGame('تعادل — مادة غير كافية للمات 🤝','insufficient material',null);return true}
  if(game.isDraw()){endGame('تعادل — قاعدة الخمسين نقلة 🤝','fifty-move rule',null);return true}
  return false;
}
function applyMove(m:any){
  // Fischer increment: added only after the move is completed.
  addIncrement(clocks,m.color as 'w'|'b',tc.base,tc.inc);
  lastTickAt=Date.now();
  lastMove={from:m.from,to:m.to};
  syncBoard(game.fen(),m.from+m.to+(m.promotion||''));
  sound(game.inCheck()?'check':m.captured?'capture':(m.flags?.includes('k')||m.flags?.includes('q'))?'castle':'move');
  render(); saveGame();
}
function tryMove(from:string,to:string,promo='q'):boolean{
  if(!started||over||thinking||reviewMode||game.turn()!==playerColor)return false;
  if(tc.base>0&&clocks[playerColor]<=0){flagFall(playerColor);return false}
  const piece=game.get(from as any);
  if(piece?.type==='p'&&(to[1]==='8'||to[1]==='1')&&promo==='ask'){showPromo(from,to);return false}
  let m:any;try{m=game.move({from,to,promotion:promo})}catch{return false}
  if(!m)return false; selected=null;invalidateCoach();applyMove(m);
  if(!checkEnd())maybeYasmin(); return true;
}
function showPromo(from:string,to:string){
  wrap.querySelector('.promo')?.remove();
  const d=document.createElement('div');d.className='promo';
  d.innerHTML=`<div>${['q','r','b','n'].map(p=>`<button data-p="${p}"><img alt="" src="/pieces/${playerColor}${p.toUpperCase()}.svg"></button>`).join('')}<button data-p="cancel" class="promoCancel">✖</button></div>`;
  wrap.appendChild(d);
  d.querySelectorAll('button').forEach(b=>b.addEventListener('click',()=>{
    d.remove();
    const v=(b as HTMLElement).dataset.p!;
    if(v!=='cancel')tryMove(from,to,v); else{selected=from;updateHighlights()}
  }));
}
// ---------- Endgame conversion helpers ----------
const PIECE_CP:Record<string,number>={p:100,n:320,b:330,r:500,q:900,k:0};
function materialDiffCp(forColor:string){ // + = forColor is up material
  let d=0; for(const row of game.board())for(const pc of row)if(pc)
    d+=(pc.color===forColor?1:-1)*PIECE_CP[pc.type];
  return d;
}
function isEndgame(){
  let pieces=0,queens=0,nonPawn=0;
  for(const row of game.board())for(const pc of row)if(pc){pieces++;
    if(pc.type==='q')queens++;
    if(pc.type!=='p'&&pc.type!=='k')nonPawn+=PIECE_CP[pc.type];}
  return queens===0||pieces<=12||nonPawn<=2600;
}
function fallbackMove():string|null{
  // Legal move if the engine ever fails, so the game can never freeze:
  // best capture, else a check, else a central developing move.
  const moves=game.moves({verbose:true}) as any[];
  if(!moves.length)return null;
  const score=(m:any)=>(m.captured?PIECE_CP[m.captured]:0)+(m.san.includes('#')?100000:m.san.includes('+')?150:0)
    +(m.promotion?800:0)+(['d4','e4','d5','e5'].includes(m.to)?30:0)+(m.piece==='n'||m.piece==='b'?10:0);
  moves.sort((a,b)=>score(b)-score(a));
  const m=moves[0]; return m.from+m.to+(m.promotion||'');
}
function hangsCpAfter(uci:string):number{
  // Net material (cp) the opponent wins by a capture after this move,
  // counting a recapture on the same square. Guards Yasmin's human variety:
  // she may err like an 800, but never hang a minor piece or more for free.
  const g=new Chess(game.fen());
  try{if(!g.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||'q'}))return 0}catch{return 0}
  let worst=0;
  for(const m of g.moves({verbose:true}) as any[]){
    if(!m.captured)continue;
    const g2=new Chess(g.fen()); g2.move(m);
    const recap=(g2.moves({verbose:true}) as any[]).some(x=>x.to===m.to&&x.captured);
    const net=PIECE_CP[m.captured]-(recap?PIECE_CP[m.piece]:0);
    if(net>worst)worst=net;
  }
  return worst;
}
function positionKey(fen:string){return fen.split(' ').slice(0,4).join(' ')}
function seenCount(fen:string){ // how often this position already occurred in the game
  const key=positionKey(fen); let n=0;
  const hist=game.history({verbose:true}) as any[];
  if(hist.length&&positionKey(hist[0].before)===key)n++;
  for(const m of hist)if(positionKey(m.after)===key)n++;
  return n;
}
function repeatsAfter(uci:string){ // would this move create a 3rd occurrence?
  const g=new Chess(game.fen());
  try{const m=g.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||'q'});if(!m)return false}catch{return false}
  return seenCount(g.fen())>=2;
}
async function maybeYasmin(){
  if(!started||over||game.turn()===playerColor)return;
  const seq=gameSeq, fen0=game.fen();
  thinking=true; render();
  const t0=Date.now();
  const yasminColor=playerColor==='w'?'b':'w';
  try{
    const endgame=isEndgame();
    // Opening book: sound weighted repertoire for variety and teaching
    // structures; the engine takes over once out of book.
    if(!endgame&&game.history().length<16){
      const san=bookMove(game.history());
      if(san){
        const pauseTarget=tc.base>0&&tc.base<=60?260:tc.base>0&&tc.base<=180?450:650+Math.random()*700;
        await new Promise(r=>setTimeout(r,pauseTarget));
        if(seq!==gameSeq||game.fen()!==fen0||over)return;
        try{const m=game.move(san);if(m){thinking=false;applyMove(m);render();
          if(!checkEnd()){maybeOfferDraw(yasminColor);updateCoach()}return}}catch{}
      }
    }
    // Search budget respects Yasmin's own clock: fast in bullet/blitz,
    // human in rapid/classical, never enough to flag herself thinking.
    let budget=endgame?1200:(level>=1200?900:750);
    // Critical positions deserve deeper thought: in check, or many captures
    // available (tactical), think longer within the clock caps below.
    const legalNow=game.moves({verbose:true}) as any[];
    const tactical=game.inCheck()||legalNow.filter(m=>m.captured).length>=4;
    if(tactical&&!endgame)budget=Math.round(budget*1.6);
    if(legalNow.length===1)budget=Math.min(budget,250); // forced move: no theatre
    if(tc.base>0){
      const rem=clocks[yasminColor];
      const byTc=tc.base<=60?420:tc.base<=180?650:tc.base<=300?850:tc.base<=600?1100:1400;
      budget=Math.min(budget,byTc,Math.max(140,rem*220));
      if(rem<10)budget=Math.min(budget,220);
      if(rem<3)budget=Math.min(budget,110);
    }
    // Race the engine against a hard deadline: a wedged worker must never
    // freeze the game (Mohamed: «مكملتش ولا مباراة»).
    const analyzeSafe=async(ms:number):Promise<Line[]>=>{
      const raced=await Promise.race([
        engine.analyze(game.fen(),levelProfile(level).multipv,ms,'yasmin'),
        new Promise<Line[]>(r=>setTimeout(()=>r([]),ms+2500)),
      ]);
      if(!raced.length)engine.cancelTag('yasmin');
      return raced;
    };
    let lines=await analyzeSafe(budget);
    if(seq!==gameSeq||game.fen()!==fen0)return;
    if(lines.length&&!endgame&&(lines[0].cp>=300||(lines[0].mate!==null&&lines[0].mate>0))
       &&(tc.base===0||(tc.base>=300&&clocks[yasminColor]>30)))
      lines=await analyzeSafe(1100);
    if(seq!==gameSeq||game.fen()!==fen0)return;
    let uci:string|undefined=lines[0]?.move;
    if(lines.length){
      const ev=evalForYasmin(lines[0],game.turn(),yasminColor);
      const best=ev.cp, bestMate=ev.mate;
      if(shouldResignYasmin(bestMate,materialDiffCp(yasminColor))){
        thinking=false; render();
        endGame('استسلمت ياسمين — المات صار واضحًا، فزت يا محمد 🎉','resign',playerColor);
        return;
      }
      const legal=new Map(game.moves({verbose:true}).map((m:any)=>[m.from+m.to+(m.promotion||''),m]));
      const capVal=(u:string)=>{const m=legal.get(u)||legal.get(u.slice(0,4));return m?.captured?({p:1,n:3,b:3,r:5,q:9} as any)[m.captured]:0};
      const second=lines[1];
      const bestIsWinningCapture=capVal(lines[0].move)>=1&&(!second||best-second.cp>=70);
      const converting=endgame||best>=300||materialDiffCp(yasminColor)>=300
        ||(bestMate!==null&&bestMate>0);
      if(converting){
        uci=lines[0].move;
        if(best>150&&repeatsAfter(uci)){
          const alt=lines.find(l=>l.move!==uci&&l.cp>=150&&!repeatsAfter(l.move)
            &&!(l.mate!==null&&l.mate<0));
          if(alt)uci=alt.move;
        }
      }else if((bestMate!==null&&bestMate>0)||bestIsWinningCapture){
        uci=lines[0].move;
      }else{
        // Human-sized variety by softmax over a measured window, with a
        // hard guard: never hang a minor piece or more (see logic.ts).
        const hangs=lines.map(l=>hangsCpAfter(l.move));
        uci=lines[pickLineIndex(lines,level,hangs)].move;
      }
    }
    if(!uci)uci=fallbackMove()||undefined; // engine failed: still move, legally
    // Short human pause, scaled to the clock so bullet stays bullet.
    const pauseTarget=tc.base>0&&tc.base<=60?260:tc.base>0&&tc.base<=180?450:650+Math.random()*700;
    const wait=Math.max(0,pauseTarget-(Date.now()-t0));
    if(wait)await new Promise(r=>setTimeout(r,wait));
    if(seq!==gameSeq||game.fen()!==fen0||over)return;
    if(tc.base>0&&clocks[yasminColor]<=0){flagFall(yasminColor);return}
    thinking=false;
    let moved=false;
    if(uci){try{const m=game.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||'q'});
      if(m){applyMove(m);moved=true}}catch{}}
    if(!moved){ // last resort: any legal move rather than a frozen board
      const fb=fallbackMove();
      if(fb){try{const m=game.move({from:fb.slice(0,2),to:fb.slice(2,4),promotion:fb[4]||'q'});
        if(m)applyMove(m)}catch{}}
    }
    render();
    if(!checkEnd()){
      maybeOfferDraw(yasminColor);
      updateCoach();
    }
  }catch(e){
    console.error('maybeYasmin failed',e);
    if(seq===gameSeq&&!over&&game.turn()!==playerColor){
      const fb=fallbackMove();
      if(fb){try{const m=game.move({from:fb.slice(0,2),to:fb.slice(2,4),promotion:fb[4]||'q'});
        if(m)applyMove(m)}catch{}}
      if(!checkEnd())updateCoach();
    }
  }finally{
    if(seq===gameSeq){thinking=false;render()}
  }
}
function maybeOfferDraw(yasminColor:string){
  // Yasmin offers a draw only in a genuinely drawn-looking position:
  // position already repeated, material level, enough moves played.
  if(!started||over||game.history().length<30)return;
  const key=positionKey(game.fen());
  if(key===drawOfferKey)return;
  if(seenCount(game.fen())>=2&&Math.abs(materialDiffCp(yasminColor))<=100){
    drawOfferKey=key;
    $('#drawOffer').style.display='flex';
  }
}
let coachSeq=0;
function invalidateCoach(){coachSeq++;engine.cancelTag('coach');coachLines=[];drawArrows()}
async function updateCoach(){
  const card=$('#coachCard');card.style.display=coach?'block':'none';
  if(!coach){invalidateCoach();return}
  if(reviewing){ // analysis owns the engine right now; retry after it
    $('#coachList').innerHTML='<span class="muted">بحسب… التحليل شغال، هرجع لك بعده</span>';
    setTimeout(()=>{if(coach&&!reviewing)updateCoach()},2500);
    return;
  }
  if(!started){card.style.display='none';return}
  if(over){invalidateCoach();$('#coachList').innerHTML='<span class="muted">انتهت المباراة</span>';return}
  if(reviewMode||game.turn()!==playerColor){
    invalidateCoach();
    $('#coachList').innerHTML='<span class="muted">بحسب… هستنى دورك وأعرض أفضل 3 نقلات</span>';
    return; // maybeYasmin() calls updateCoach() again after her move
  }
  const seq=++coachSeq;
  coachLines=[];drawArrows(); // never show arrows from a previous position
  $('#coachList').innerHTML='<span class="muted">بحسب…</span>';
  for(let attempt=0;attempt<4;attempt++){
    const fen=game.fen();
    const lines=await engine.analyze(fen,3,1200,'coach');
    if(seq!==coachSeq||!coach)return; // superseded by a newer request/move
    if(game.fen()!==fen){ // position changed while thinking: recompute for the new one
      if(game.turn()===playerColor&&!over&&!reviewMode){updateCoach()}
      return;
    }
    if(lines.length){coachLines=lines;break}
    $('#coachList').innerHTML='<span class="muted">بحسب… بحاول تاني</span>';
    await new Promise(r=>setTimeout(r,450));
    if(seq!==coachSeq||!coach)return;
  }
  if(seq!==coachSeq||!coach)return;
  if(!coachLines.length){
    $('#coachList').innerHTML='<button class="coachMove" id="coachRetry"><b>المحرك اتأخر — دوس هنا أعيد الحساب</b></button>';
    $('#coachRetry').addEventListener('click',()=>updateCoach());
    setTimeout(()=>{if(coach&&seq===coachSeq&&game.turn()===playerColor&&!over)updateCoach()},3000);
    return;
  }
  const fen=game.fen();
  const explain=(l:Line)=>{
    const m=sanOf(fen,l.move);
    const g=new Chess(fen); let mv:any=null; try{mv=g.move({from:l.move.slice(0,2),to:l.move.slice(2,4),promotion:l.move[4]||'q'})}catch{}
    const sac=mv&&VAL[mv.piece]>VAL[mv.captured||'p']&&(g.moves({verbose:true}) as any[]).some(x=>x.to===mv.to&&x.captured);
    const reply=l.pv[1]?sanOf(g.fen(),l.pv[1]):'';
    let base:string;
    if(m.includes('#'))base='كش مات!';
    else if(l.mate!==null&&l.mate>0)base=`مات قسري في ${l.mate} — امشِ على الخط`;
    else if(m==='O-O'||m==='O-O-O')base='تبييت — أمان الملك أولًا وتفعيل القلعة';
    else if(m.includes('+')&&m.includes('x'))base='أسر مع كش — تكسب إيقاعًا ومادة/موقعًا';
    else if(m.includes('+'))base='كش يضغط على الملك ويجبره على الرد';
    else if(m.includes('x'))base='أسر مدروس من المحرك — الرد المتوقع في الخط';
    else if(mv&&(mv.piece==='n'||mv.piece==='b')&&game.history().length<14)base='تطوير قطعة نحو الوسط قبل الهجوم';
    else if(mv&&mv.piece==='p'&&['d4','e4','d5','e5','c4','c5'].includes(mv.to))base='سيطرة على الوسط وفتح خطوط للقطع';
    else if(mv&&mv.piece==='k')base='تحسين أمان الملك';
    else base=game.history().length<12?'تطوير وسيطرة على الوسط':'تحسين موقع القطعة وتنفيذ الخطة';
    if(sac)base+=' ⚠️ تضحية محسوبة: ستخسر مادة أولًا، فلا تلعبها إلا وأنت شايف التعويض في الخط';
    else if(reply)base+=` — الرد المتوقع ${reply}`;
    return base;
  };
  $('#coachList').innerHTML=coachLines.slice(0,3).map((l,i)=>`<button class="coachMove" data-u="${l.move}"><span class="rank" style="color:${['#81b64c','#4c9be8','#e8b64c'][i]}">${i+1}</span><b>${sanOf(fen,l.move)}</b><span class="ev">${l.mate!==null?(l.mate>0?'#'+l.mate:'-#'+Math.abs(l.mate)):((l.cp/100).toFixed(1))}</span><span class="pv">${pvSan(fen,l.pv)}</span><span class="muted">${explain(l)}</span></button>`).join('')+`<div class="muted" dir="ltr">${engine.name} · depth ${coachLines[0]?.depth||0}</div>`;
  document.querySelectorAll('.coachMove').forEach(el=>el.addEventListener('click',()=>{const u=(el as HTMLElement).dataset.u!;if(u)tryMove(u.slice(0,2),u.slice(2,4),u[4]||'q')}));
  drawArrows();
}

// ---------- Board input: tap + drag following the finger ----------
let dragSq:string|null=null,dragEl:HTMLElement|null=null,dragMoved=false;
function sqAt(e:PointerEvent){const r=wrap.getBoundingClientRect();const x=Math.floor((e.clientX-r.left)/r.width*8),y=Math.floor((e.clientY-r.top)/r.height*8);
  if(x<0||x>7||y<0||y>7)return null;const f=orientation==='w'?x:7-x,rr=orientation==='w'?7-y:y;return FILES[f]+(rr+1)}
wrap.addEventListener('pointerdown',e=>{
  const sq=sqAt(e); if(!sq||!started||over||thinking||reviewMode||game.turn()!==playerColor)return;
  e.preventDefault();
  if(selected&&selected!==sq){if(tryMove(selected,sq,'ask'))return}
  const p=game.get(sq as any);
  if(p&&p.color===playerColor){
    selected=sq; dragSq=sq; dragMoved=false; updateHighlights();
    const pe=pieceAt(sq); dragEl=pe?pe.el:null;
    if(dragEl){dragEl.classList.add('drag');moveDrag(e)}
  }else{selected=null;updateHighlights()}
});
function moveDrag(e:PointerEvent){
  if(!dragEl||!dragSq)return;
  const r=wrap.getBoundingClientRect(), size=r.width/8;
  const {x,y}=sqXY(dragSq);
  const dx=e.clientX-r.left-(x*size+size/2), dy=e.clientY-r.top-(y*size+size/2);
  if(Math.abs(dx)+Math.abs(dy)>6)dragMoved=true;
  dragEl.style.transform=`translate(${dx}px,${dy}px) scale(1.03)`;
}
wrap.addEventListener('pointermove',e=>{if(dragEl)moveDrag(e)});
function endDrag(e:PointerEvent){
  if(!dragSq)return;
  const sq=sqAt(e), from=dragSq, el=dragEl;
  dragEl=null; dragSq=null;
  // Keep the drag transform until the move is applied, so the piece never
  // snaps back to its origin and slides again; it settles where dropped.
  if(sq&&sq!==from){ settleInstant=dragMoved; if(!tryMove(from,sq,'ask')){settleInstant=false;selected=from;updateHighlights()} }
  else updateHighlights(); // tap: keep selection + dots
  if(el){el.classList.remove('drag');el.style.transform=''}
}
wrap.addEventListener('pointerup',endDrag);
wrap.addEventListener('pointercancel',endDrag);

// ---------- Game Review (Chess.com style) ----------
const BOOK_LINES:string[][]=[
  ['e4','e5','Nf3','Nc6','Bb5','a6','Ba4','Nf6','O-O','Be7','Re1','b5','Bb3'],
  ['e4','e5','Nf3','Nc6','Bc4','Bc5','c3','Nf6','d3'],
  ['e4','c5','Nf3','d6','d4','cxd4','Nxd4','Nf6','Nc3','a6'],
  ['e4','c5','Nf3','Nc6','d4','cxd4','Nxd4','Nf6','Nc3','e5'],
  ['e4','e6','d4','d5','Nc3','Nf6','e5','Nfd7'],
  ['e4','c6','d4','d5','Nc3','dxe4','Nxe4','Bf5'],
  ['d4','d5','c4','e6','Nc3','Nf6','Bg5','Be7'],
  ['d4','Nf6','c4','e6','Nc3','Bb4','e3','O-O'],
  ['d4','Nf6','c4','g6','Nc3','Bg7','e4','d6'],
  ['c4','e5','Nc3','Nf6','g3','d5','cxd5','Nxd5'],
  ['Nf3','d5','g3','Nf6','Bg2','e6','O-O','Be7'],
  ['e4','e5','Nf3','Nf6','Nxe5','d6','Nf3','Nxe4'],
  ['e4','d6','d4','Nf6','Nc3','g6','Be3','Bg7'],
  ['d4','d5','Bf4','Nf6','e3','e6','Nf3','c5'],
];
const OPENINGS:[string,string][]=[
  ['e4 e5 Nf3 Nc6 Bb5','Ruy Lopez'],['e4 e5 Nf3 Nc6 Bc4','Italian Game'],
  ['e4 c5','Sicilian Defense'],['e4 e6','French Defense'],['e4 c6','Caro-Kann Defense'],
  ['e4 d6','Pirc Defense'],['d4 d5 c4','Queen\'s Gambit'],['d4 Nf6 c4 e6 Nc3 Bb4','Nimzo-Indian Defense'],
  ['d4 Nf6 c4 g6','King\'s Indian Defense'],['d4 d5 Bf4','London System'],
  ['c4','English Opening'],['Nf3','Réti Opening'],['e4 e5','King\'s Pawn Opening'],['d4 d5','Queen\'s Pawn Game'],
];
function isBook(sans:string[],i:number){
  const clean=sans.slice(0,i+1).map(s=>s.replace(/[+#]/g,''));
  return BOOK_LINES.some(line=>clean.every((s,j)=>line[j]===s));
}
function openingName(sans:string[]){
  const seq=sans.map(s=>s.replace(/[+#]/g,'')).join(' ');
  // Track the longest matching PREFIX (not the name): the old code stored the
  // name in `best`, then searched OPENINGS for a prefix equal to that name,
  // got undefined and threw — silently killing Game Review stats and the
  // «طريقتك يا محمد» page after the progress bar hit 100%.
  let bestPrefix='',bestName='';
  for(const [prefix,name] of OPENINGS)
    if(seq.startsWith(prefix)&&prefix.length>bestPrefix.length){bestPrefix=prefix;bestName=name}
  return bestName;
}
const VAL:Record<string,number>={p:1,n:3,b:3,r:5,q:9,k:0};
function isSacrifice(fenAfter:string,m:any){
  if(VAL[m.piece]<=1)return false;
  if(VAL[m.piece]-VAL[m.captured||'p']<1&&m.captured)return false; // net material given up
  const g=new Chess(fenAfter);
  return g.moves({verbose:true}).some((x:any)=>x.to===m.to&&x.captured&&VAL[x.piece]<VAL[m.piece]);
}
function commentFor(cls:Cls,san:string,bestSan:string,isBest:boolean){
  switch(cls){
    case 'Brilliant':return `${san} is brilliant!! A sound sacrifice — the engine loves it.`;
    case 'Great':return `${san} is a great move! The only move that keeps the advantage.`;
    case 'Best':return `${san} is the best move.`;
    case 'Excellent':return `${san} is an excellent move.`;
    case 'Good':return `${san} is a good move.${isBest?'':' Best move was '+bestSan+'.'}`;
    case 'Book':return `${san} is a book move.`;
    case 'Inaccuracy':return `${san} is an inaccuracy. Best move was ${bestSan}.`;
    case 'Mistake':return `${san} is a mistake. Best move was ${bestSan}.`;
    case 'Blunder':return `${san} is a blunder. Best move was ${bestSan}.`;
    case 'Miss':return `${san} misses a winning chance. Best move was ${bestSan}.`;
  }
}
let analysisPromise:Promise<boolean>|null=null;
let analysisProgressCbs:((done:number,total:number)=>void)[]=[];
async function analyzeGame(onProgress?:(done:number,total:number)=>void):Promise<boolean>{
  // Concurrent clicks (Review + «طريقتك») share ONE analysis instead of the
  // second click silently failing while the first is still running.
  if(analysisPromise){if(onProgress)analysisProgressCbs.push(onProgress);return analysisPromise}
  analysisProgressCbs=onProgress?[onProgress]:[];
  reviewing=true;
  analysisPromise=(async()=>{
  try{
  const hist=game.history({verbose:true});const sans=hist.map(m=>m.san);
  // Analyze each POSITION once (MultiPV=2, ANALYSIS_MS each) and reuse it:
  // the eval after move i is exactly minus the best-line eval of position
  // i+1 (Stockfish scores are side-to-move relative). The old code searched
  // before (300ms) and after (220ms) separately, so the two numbers came
  // from different searches and even the engine's own best move could show
  // a phantom win% loss that poisoned accuracy.
  const g=new Chess();const fens=[g.fen()];
  for(const m of hist){g.move(m);fens.push(g.fen())}
  const posLines:(Line[]|null)[]=[];
  for(let i=0;i<fens.length;i++){
    // The clock runs during analysis now: never starve Yasmin's live move
    // behind a long analysis queue, or she could flag while "thinking".
    while(thinking&&started&&!over)await new Promise(r=>setTimeout(r,200));
    const pos=new Chess(fens[i]);
    if(pos.isCheckmate()||pos.isStalemate()||pos.isDraw()){posLines.push(null)}
    else posLines.push(await engine.analyze(fens[i],2,ANALYSIS_MS));
    for(const cb of analysisProgressCbs)try{cb(Math.min(i+1,hist.length),hist.length)}catch{}
  }
  const emptyCount=posLines.filter(l=>l!==null&&!l.length).length;
  if(hist.length&&emptyCount>Math.max(2,hist.length/2))
    throw new Error('engine returned no lines for most positions');
  const depths=posLines.filter(Boolean).map(l=>l![0]?.depth||0).filter(d=>d>0);
  analysisDepth=depths.length?Math.round(depths.reduce((a,b)=>a+b,0)/depths.length):0;
  reviewed=[];
  for(let i=0;i<hist.length;i++){
    const fenBefore=fens[i], fenAfter=fens[i+1];
    const lines=posLines[i]||[];
    const best=lines[0];
    const playedUci=hist[i].from+hist[i].to+(hist[i].promotion||'');
    const afterPos=new Chess(fenAfter);
    let evalAfter:number, mateAfterMover:number|null;
    if(afterPos.isCheckmate()){evalAfter=100000;mateAfterMover=0} // mover delivered mate
    else if(afterPos.isStalemate()||afterPos.isDraw()){evalAfter=0;mateAfterMover=null}
    else{
      const al=(posLines[i+1]||[])[0];
      evalAfter=al?-al.cp:0;
      mateAfterMover=al&&al.mate!==null?-al.mate:null;
    }
    const bestCp=best?best.cp:evalAfter;
    const bestMate=best?best.mate:null;
    const winLoss=Math.max(0,winPct(bestCp)-winPct(evalAfter));
    const isBest=!!best&&best.move===playedUci;
    const bestSan=best?sanOf(fenBefore,best.move):hist[i].san;
    const secondGap=lines[1]?winPct(bestCp)-winPct(lines[1].cp):null;
    // Miss = a forced mate / clearly winning chance was available and the
    // played move let it slip to roughly equal (not to losing — that is a
    // Blunder). The old cap (winLoss<=25) mislabeled missed mates as Blunders.
    const cls=classifyMove({winLoss,isBest,
      book:i<14&&isBook(sans,i),
      brilliant:isBest&&isSacrifice(fenAfter,hist[i])&&evalAfter>-80&&winPct(bestCp)<97&&(secondGap===null||secondGap>=5),
      great:isBest&&secondGap!==null&&secondGap>10&&winPct(bestCp)<97,
      miss:(bestMate!==null&&bestMate>0&&!(mateAfterMover!==null&&mateAfterMover>=0)&&winPct(evalAfter)<90)
        ||(winPct(bestCp)>=90&&winPct(evalAfter)>=35&&winPct(evalAfter)<65)});
    const whiteSign=hist[i].color==='w'?1:-1;
    const replyPv=(posLines[i+1]||[])[0]?.pv||[];
    reviewed.push({san:hist[i].san,uci:playedUci,color:hist[i].color,cls,bestSan,bestUci:best?best.move:'',fenAfter,fenBefore,
      evalWhite:evalAfter*whiteSign,mateWhite:mateAfterMover!==null?mateAfterMover*whiteSign:null,winLoss,
      comment:commentFor(cls,hist[i].san,bestSan,isBest),evalBefore:bestCp,evalAfterMover:evalAfter,piece:hist[i].piece,captured:hist[i].captured||null,
      bestMate,mateAfterMover,depth:best?.depth||0,bestPv:best?.pv||[],secondCp:lines[1]?lines[1].cp:null,secondUci:lines[1]?lines[1].move:'',replyPv});
  }
  filterCls=null;
  return reviewed.length===hist.length;
  }catch(e){
    console.error('analyzeGame failed',e);
    return false;
  }finally{
    reviewing=false;analysisPromise=null;
  }
  })();
  return analysisPromise;
}
async function ensureReviewed(onProgress?:(done:number,total:number)=>void):Promise<boolean>{
  if(reviewed.length===game.history().length&&reviewed.length>0)return true;
  return analyzeGame(onProgress);
}
async function runReview(){
  invalidateCoach(); // free the engine queue for the analysis
  showTab('review',false);
  $('#reviewBox').innerHTML='<p class="muted">يحلّل Stockfish كل نقلة…</p>';
  try{
    const ok=await ensureReviewed((d,t)=>{$('#reviewBox').innerHTML=`<p class="muted">يحلّل… ${d}/${t}</p><div class="rvProg"><div style="width:${d/t*100}%"></div></div>`});
    if(!ok||!reviewed.length)throw new Error('analysis incomplete');
    enterReview(); renderReviewSummary(); showReviewed(-1); render();
    window.scrollTo({top:0,behavior:'smooth'});
  }catch(e){
    console.error('runReview failed',e);
    $('#reviewBox').innerHTML='<p class="styleText">حصلت مشكلة في التحليل يا محمد، حقك عليّا 🙏</p><button class="primary" id="reviewRetry">حاول التحليل تاني</button>';
    $('#reviewRetry').addEventListener('click',()=>runReview());
  }
}
function accuracy(color:string){
  // Lichess per-move accuracy from win% loss, simple mean over ALL of the
  // player's moves (Book moves included: they carry a real winLoss, and
  // excluding them inflated the number). -1 = no moves to judge.
  return accuracyFromLosses(reviewed.filter(x=>x.color===color).map(x=>x.winLoss));
}
function enterReview(){
  reviewMode=true;
  $('#evalBar').style.display='block'; $('#reviewNav').style.display='flex';
  $('#coachComment').style.display='block';
}
function exitReviewUI(){
  reviewMode=false;
  $('#evalBar').style.display='none'; $('#reviewNav').style.display='none';
  $('#coachComment').style.display='none'; $('#clsBadge').style.display='none';
}
function renderReviewSummary(){
  const cnt=(c:Cls,col:string)=>reviewed.filter(r=>r.cls===c&&r.color===col).length;
  const opp=playerColor==='w'?'b':'w';
  const opening=openingName(game.history());
  let h=`<div class="rvSummary" dir="ltr">
    <div class="rvAcc"><div class="rvAccNum">${accuracy(playerColor)<0?'—':accuracy(playerColor)}</div><div class="rvAccLbl">محمد<br>Accuracy</div></div>
    <div class="rvMid">${opening?`<div class="rvOpening">${opening}</div>`:''}<div class="muted">Tap a classification,<br>then tap a move</div></div>
    <div class="rvAcc"><div class="rvAccNum">${accuracy(opp)<0?'—':accuracy(opp)}</div><div class="rvAccLbl">ياسمين<br>Accuracy</div></div>
  </div>
  <table class="rvTable" dir="ltr"><tr><th></th><th>محمد</th><th>ياسمين</th></tr>
  ${CLASSES.map(c=>`<tr class="click${filterCls===c?' on':''}" data-cls="${c}"><td class="rvCls"><span class="clsIcon" style="background:${CLS_META[c].color}">${CLS_META[c].icon}</span> ${c}</td><td>${cnt(c,playerColor)}</td><td>${cnt(c,opp)}</td></tr>`).join('')}
  </table><div class="muted" dir="ltr" style="text-align:center;padding:6px 0">Stockfish 19 Lite · MultiPV 2 · ${ANALYSIS_MS}ms/position · avg depth ${analysisDepth}</div><div id="filterList">`;
  if(filterCls){
    const items=reviewed.map((r,i)=>r.cls===filterCls?`<button class="coachMove" data-i="${i}"><span class="clsIcon" style="background:${CLS_META[r.cls].color}">${CLS_META[r.cls].icon}</span><b dir="ltr">${Math.floor(i/2)+1}${r.color==='b'?'…':'.'} ${r.san}</b><span class="muted" dir="ltr">${r.color===playerColor?'محمد':'ياسمين'} · Best was ${r.bestSan}</span></button>`:'').join('');
    h+=items||'<p class="muted">لا نقلات من هذا التصنيف</p>';
  }
  h+='</div>';$('#reviewBox').innerHTML=h;
  document.querySelectorAll('#reviewBox tr.click').forEach(el=>el.addEventListener('click',()=>{
    const c=(el as HTMLElement).dataset.cls as Cls;
    filterCls=filterCls===c?null:c; renderReviewSummary();
  }));
  document.querySelectorAll('#filterList button').forEach(el=>el.addEventListener('click',()=>showReviewed(+(el as HTMLElement).dataset.i!)));
}
function showReviewed(i:number){
  if(!reviewed.length)return;
  const keepY=window.scrollY; // arrows must never move the page
  i=Math.max(-1,Math.min(reviewed.length-1,i));
  const prev=reviewIdx; reviewIdx=i; selected=null;
  if(i===-1){
    syncBoard(new Chess().fen());
    $('#clsBadge').style.display='none';
    $('#coachComment').innerHTML=`<span dir="ltr">Game Review — use ▶ to step through the moves.</span>`;
    setEvalBar(30,null);
  }else{
    const r=reviewed[i];
    const anim=(i===prev+1)?r.uci:(i===prev-1&&reviewed[prev])?reviewed[prev].uci.slice(2,4)+reviewed[prev].uci.slice(0,2):undefined;
    syncBoard(r.fenAfter,anim);
    const badge=$('#clsBadge'), {x,y}=sqXY(r.uci.slice(2,4));
    badge.style.display='grid'; badge.style.background=CLS_META[r.cls].color;
    badge.textContent=CLS_META[r.cls].icon;
    badge.style.left=(x*12.5+8.2)+'%'; badge.style.top=(y*12.5-1.6)+'%';
    $('#coachComment').innerHTML=`<span class="clsIcon" style="background:${CLS_META[r.cls].color}">${CLS_META[r.cls].icon}</span> <span dir="ltr"><b>${Math.floor(i/2)+1}${r.color==='b'?'…':'.'} ${r.san}</b> — ${r.comment}</span>`;
    setEvalBar(r.evalWhite,r.mateWhite);
    $('#status').textContent=`${r.color===playerColor?'محمد':'ياسمين'} · ${r.cls}`;
  }
  $('#rvCount').textContent=`${i+1} / ${reviewed.length}`;
  render();
  if(Math.abs(window.scrollY-keepY)>1)window.scrollTo(0,keepY);
}
function setEvalBar(cpWhite:number,mateWhite:number|null){
  const pct=mateWhite!==null?(mateWhite>0?100:0):winPct(cpWhite);
  const shown=playerColor==='w'?pct:100-pct;
  ($('#evalWhite') as HTMLElement).style.height=shown+'%';
  $('#evalLbl').textContent=mateWhite!==null?('M'+Math.abs(mateWhite)):((cpWhite>=0?'+':'')+(cpWhite/100).toFixed(1));
  $('#evalLbl').style.color=pct>=50?'#222':'#fff';
  $('#evalLbl').style.bottom=pct>=50?'4px':'auto';
  $('#evalLbl').style.top=pct>=50?'auto':'4px';
}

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


// ---------- Share game with Yasmin (chat) ----------
// Honest flow: copy to clipboard FIRST, then tell Mohamed exactly what to do.
// Nothing is sent to the chat automatically.
let lastShareText='';
async function copyText(text:string):Promise<boolean>{
  try{await navigator.clipboard.writeText(text);return true}catch{}
  try{ // legacy fallback (older browsers / non-secure contexts)
    const ta=document.createElement('textarea');
    ta.value=text;ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.focus();ta.select();
    const ok=document.execCommand('copy');ta.remove();return ok;
  }catch{return false}
}
async function shareGame(){
  const hist=game.history();
  const moves=hist.map((m,i)=>i%2===0?`${i/2+1}. ${m}`:m).join(' ');
  lastShareText=`يا ياسمين، دي مباراتنا (مستوى ${level}، التوقيت ${tc.label}، أنا لعبت ${playerColor==='w'?'بالأبيض':'بالأسود'})${over?` — النتيجة: ${resultText}`:''}\n${moves||'(لسه مفيش نقلات)'}\nPGN: ${game.pgn()||'-'}`;
  const cardEl=$('#shareCard'), msg=$('#shareMsg'), box=$('#shareText') as HTMLTextAreaElement, apps=$('#shareAppsBtn');
  const copied=await copyText(lastShareText);
  if(copied){
    msg.textContent='اتنسخت المباراة ✅ روح لمحادثة ياسمين والصقها هناك، وهنتناقش فيها مع بعض.';
    box.style.display='none';
  }else{
    msg.textContent='النسخ التلقائي ما نفعش هنا — حدّد النص اللي تحت وانسخه بنفسك، وبعدين الصقه في محادثة ياسمين.';
    box.value=lastShareText;box.style.display='block';
  }
  apps.style.display=(navigator as any).share?'':'none';
  cardEl.style.display='block';
  cardEl.scrollIntoView({behavior:'smooth',block:'nearest'});
  if(!copied){box.focus();box.select()}
}

// ---------- GIF export (in-browser, Chess.com style) ----------
const pieceImgCache=new Map<string,Promise<HTMLImageElement>>();
function pieceImg(color:string,type:string){
  const k=color+type;
  if(!pieceImgCache.has(k))pieceImgCache.set(k,new Promise((res,rej)=>{
    const img=new Image();img.onload=()=>res(img);img.onerror=rej;
    img.src=`/pieces/${color}${type.toUpperCase()}.svg`;
  }));
  return pieceImgCache.get(k)!;
}
async function makeGif(){
  const prog=$('#gifProg'), go=$('#gifGo') as HTMLButtonElement;
  const withNames=($('#gifContent') as HTMLSelectElement).value==='names';
  const delay=+($('#gifSpeed') as HTMLSelectElement).value;
  const hist=game.history({verbose:true});
  if(!hist.length){prog.textContent='العب نقلة واحدة على الأقل الأول';return}
  go.disabled=true;
  try{
    const S=480, sq=S/8, head=withNames?44:0, foot=withNames?44:0;
    const canvas=document.createElement('canvas');canvas.width=S;canvas.height=S+head+foot;
    const ctx=canvas.getContext('2d')!;
    const imgs=new Map<string,HTMLImageElement>();
    for(const c of ['w','b'])for(const t of ['k','q','r','b','n','p'])imgs.set(c+t,await pieceImg(c,t));
    const {GIFEncoder,quantize,applyPalette}=await import('gifenc');
    const gif=GIFEncoder();
    const g=new Chess();
    const total=hist.length+1;
    for(let i=0;i<total;i++){
      const last=i>0?hist[i-1]:null;
      // header / footer
      ctx.fillStyle='#312e2b';ctx.fillRect(0,0,S,S+head+foot);
      if(withNames){
        ctx.fillStyle='#fff';ctx.font='bold 20px system-ui,sans-serif';ctx.textBaseline='middle';
        const top=playerColor==='w'?'ياسمين ('+level+')':'محمد', bot=playerColor==='w'?'محمد':'ياسمين ('+level+')';
        ctx.textAlign='left';ctx.fillText(top,12,head/2);
        ctx.textAlign='right';ctx.fillText(i===0?'':`${Math.ceil(i/2)}${i%2?'…':'.'} ${hist[i-1].san}`,S-12,head/2);
        ctx.textAlign='left';ctx.fillText(bot,12,head+S+foot/2);
        if(i===total-1&&over){ctx.textAlign='right';ctx.fillStyle='#b6e388';
          ctx.fillText(resultInfo?`${resultInfo.title} · ${resultInfo.sub}`:resultText,S-12,head+S+foot/2)}
      }
      // board squares + last-move highlight + coords
      for(let y=0;y<8;y++)for(let x=0;x<8;x++){
        const f=playerColor==='w'?x:7-x, r=playerColor==='w'?7-y:y;
        const name=FILES[f]+(r+1);
        ctx.fillStyle=(f+r)%2?'#eaeed2':'#739552';
        ctx.fillRect(x*sq,head+y*sq,sq,sq);
        if(last&&(last.from===name||last.to===name)){ctx.fillStyle='rgba(247,236,89,.55)';ctx.fillRect(x*sq,head+y*sq,sq,sq)}
        ctx.fillStyle=(f+r)%2?'#739552':'#eaeed2';ctx.font='bold 13px system-ui,sans-serif';
        if(x===0){ctx.textAlign='left';ctx.fillText(String(r+1),x*sq+3,head+y*sq+10)}
        if(y===7){ctx.textAlign='right';ctx.fillText(FILES[f],(x+1)*sq-3,head+(y+1)*sq-9)}
      }
      for(const row of g.board())for(const p of row){
        if(!p)continue;
        let f=FILES.indexOf(p.square[0]), r=+p.square[1]-1;
        if(playerColor==='b'){f=7-f;r=7-r}
        const img=imgs.get(p.color+p.type)!;
        ctx.drawImage(img,f*sq+sq*0.03,head+(7-r)*sq+sq*0.03,sq*0.94,sq*0.94);
      }
      const imgData=ctx.getImageData(0,0,canvas.width,canvas.height);
      const data=new Uint8Array(imgData.data), width=imgData.width, height=imgData.height;
      const palette=quantize(data,256);
      const index=applyPalette(data,palette);
      gif.writeFrame(index,width,height,{palette,delay:i===0||i===total-1?Math.max(delay,900):delay});
      prog.textContent=`بيجهّز الـGIF… ${Math.round((i+1)/total*100)}%`;
      if(i<hist.length)g.move(hist[i]);
      await new Promise(r=>requestAnimationFrame(r));
    }
    gif.finish();
    const blob=new Blob([gif.bytes()],{type:'image/gif'});
    const a=document.createElement('a');
    a.href=URL.createObjectURL(blob);a.download='yasmin-chess.gif';a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),4000);
    prog.textContent='✓ اتحمّل الـGIF';
  }catch(e){console.error('GIF error',e);
    prog.textContent='حصلت مشكلة في توليد الـGIF — جرّب تاني';
  }finally{go.disabled=false}
}

// ---------- «طريقتك يا محمد» : personal style page from real engine analysis ----------
const PIECE_AR:Record<string,string>={p:'عسكري',n:'حصان',b:'فيل',r:'قلعة',q:'وزير',k:'ملك'};
function miniBoard(fen:string,arrowUci:string,playedUci?:string){
  const g=new Chess(fen);const target=new Map<string,any>();
  for(const row of g.board())for(const pc of row)if(pc)target.set(pc.square,pc);
  let cells='';
  for(let y=0;y<8;y++)for(let x=0;x<8;x++){
    const f=playerColor==='w'?x:7-x, r=playerColor==='w'?7-y:y;
    const sq=FILES[f]+(r+1), pc=target.get(sq);
    const hl=playedUci&&(playedUci.slice(0,2)===sq||playedUci.slice(2,4)===sq)?' hl':'';
    cells+=`<div class="miniSq ${(f+r)%2?'l':'d'}${hl}">${pc?`<img alt="" src="/pieces/${pc.color}${pc.type.toUpperCase()}.svg">`:''}</div>`;
  }
  let arrow='';
  if(arrowUci){const a=sqXY(arrowUci.slice(0,2)),b=sqXY(arrowUci.slice(2,4));
    const x1=a.x*100+50,y1=a.y*100+50,x2=b.x*100+50,y2=b.y*100+50;
    const ang=Math.atan2(y2-y1,x2-x1),ex=x2-Math.cos(ang)*30,ey=y2-Math.sin(ang)*30;
    arrow=`<svg viewBox="0 0 800 800"><defs><marker id="mah${x1}${y1}${x2}${y2}" markerWidth="3" markerHeight="3" refX="1.5" refY="1.5" orient="auto"><path d="M0,0 L3,1.5 L0,3 z" fill="#2e9e3f"/></marker></defs><line x1="${x1}" y1="${y1}" x2="${ex}" y2="${ey}" stroke="#2e9e3f" stroke-width="20" stroke-opacity=".85" stroke-linecap="round" marker-end="url(#mah${x1}${y1}${x2}${y2})"/></svg>`;}
  return `<div class="miniBoard" dir="ltr">${cells}${arrow}</div>`;
}
type Pattern={key:string;label:string;think:string;fix:string;fact:string};
function classifyMistake(r:Reviewed,idx:number):Pattern{
  const before=new Chess(r.fenBefore), after=new Chess(r.fenAfter);
  const to=r.uci.slice(2,4);
  const phase=idx<20?'opening':(after.board().flat().filter(Boolean).length<=12?'endgame':'middle');
  const bestMove=(()=>{try{const g=new Chess(r.fenBefore);return g.move({from:r.bestUci.slice(0,2),to:r.bestUci.slice(2,4),promotion:r.bestUci[4]||'q'})}catch{return null}})();
  if(r.bestMate!==null&&r.bestMate>0&&!(r.mateAfterMover!==null&&r.mateAfterMover>=0))
    return{key:'missed-mate',label:'فاتك كش مات',fact:`النقلة الصحيحة ${r.bestSan} كانت كش مات في ${r.bestMate}، ونقلتك ${r.san} أنهت التهديد.`,
      think:'غالبًا لم تتحقق من الكشات المتاحة قبل اختيار النقلة.',
      fix:'قاعدة عملية: قبل أي نقلة افحص بالترتيب: كشات، أسر، تهديدات. الكش المات لا ينتظر.'};
  const oppCaps=after.moves({verbose:true}).filter((m:any)=>m.to===to&&m.captured);
  const movedVal=VAL[r.piece]||0;
  const cheapest=oppCaps.length?oppCaps.reduce((a:any,b:any)=>VAL[a.piece]<=VAL[b.piece]?a:b):null;
  const hung=oppCaps.some((m:any)=>VAL[m.piece]<movedVal)||(oppCaps.length>0&&movedVal>=3&&r.evalAfterMover<r.evalBefore-150);
  if(r.captured&&hung&&cheapest)
    return{key:'bait',label:'أسر يخسر مادة',fact:`أسرتَ ${PIECE_AR[r.captured]} (قيمتها ${VAL[r.captured]}) بال${PIECE_AR[r.piece]} (قيمته ${movedVal}) على ${to}، والخصم يستطيع أسره بال${PIECE_AR[cheapest.piece]} من ${cheapest.from}. صافي المادة ضدك.`,
      think:'غالبًا حسبتَ قيمة ما تأسره ولم تحسب قيمة القطعة التي ستقف على المربع.',
      fix:'قاعدة عملية: قبل أي أسر احسب الصافي: قيمة المأسور ناقص قيمة قطعتك إن أُسرت على نفس المربع.'};
  if(hung&&cheapest)
    return{key:'hanging',label:'قطعة بلا حماية كافية',fact:`ال${PIECE_AR[r.piece]} على ${to} (قيمته ${movedVal}) مهدد بال${PIECE_AR[cheapest.piece]} من ${cheapest.from}، وحمايته لا تعوّض قيمته.`,
      think:'غالبًا ركّزتَ على هدف النقلة ولم تتحقق من أمان القطعة بعد وصولها.',
      fix:'قاعدة عملية: بعد اختيار النقلة وقبل تنفيذها اسأل: هل تستطيع قطعة أرخص أسر قطتي على مربع الوصول؟'};
  if(bestMove?.captured&&!r.captured&&(VAL[bestMove.captured]>=3))
    return{key:'missed-free',label:'أسر مجاني فاتك',fact:`النقلة الصحيحة ${r.bestSan} تأسر ${PIECE_AR[bestMove.captured]} (قيمته ${VAL[bestMove.captured]})، ونقلتك لم تأسر شيئًا.`,
      think:'غالبًا تابعتَ خطتك دون مسح قطع الخصم غير المحمية.',
      fix:'قاعدة عملية: في بداية دورك امسح قطع الخصم: أي قطعة بلا حماية وتحت هجومك؟'};
  const kingSq=findKing(before,playerColor);
  if(r.piece==='p'&&kingSq&&Math.abs(FILES.indexOf(to[0])-FILES.indexOf(kingSq[0]))<=1&&Math.abs(+to[1]-+kingSq[1])<=2&&phase!=='endgame')
    return{key:'king-safety',label:'إضعاف غطاء الملك',fact:`حرّكتَ عسكريًا بجوار ملكك على ${kingSq} إلى ${to} قبل نهاية اللعب، فانفتح مربع/قطر قرب الملك.`,
      think:'غالبًا طلبتَ مساحة أو طردتَ قطعة دون حساب ثمن فتح غطاء الملك.',
      fix:'قاعدة عملية: عسكري غطاء الملك لا يتحرك إلا إذا كان الربح محسوبًا بالخطوط، لا بالإحساس.'};
  if(phase==='opening'&&(r.piece==='q'||idx>=10&&!game.history().some(s2=>s2.startsWith('O-O'))))
    return{key:'development',label:'نقلة قبل اكتمال التطوير',fact:`في النقلة ${Math.floor(idx/2)+1} ${r.piece==='q'?'حرّكتَ الوزير':'لم تكن قد بيّتَّ بعد'}، والتقييم انخفض ${Math.round(r.winLoss)} نقطة مئوية.`,
      think:'غالبًا بدأتَ عملية هجومية قبل إخراج القطع الصغيرة وتأمين الملك.',
      fix:'قاعدة عملية: في الافتتاح كل نقلة يجب أن تطوّر قطعة أو تبيّت أو تسيطر على الوسط، ما لم يوجد تكتيك محسوب.'};
  if(phase==='endgame')
    return{key:'endgame',label:'خطأ نهاية لعب',fact:`في نهاية اللعب انخفض تقييمك من ${fmtEval(r.evalBefore,r.bestMate)} إلى ${fmtEval(r.evalAfterMover,r.mateAfterMover)} بهذه النقلة.`,
      think:'غالبًا عاملتَ الموقف بمنطق وسط اللعب، حيث الملك مختبئ والعسكري بطيء.',
      fix:'قاعدة عملية: في النهاية الملك قطعة هجومية: قرّبه للوسط، وادفع العسكري الحر، والقلعة خلف العسكري المتقدم.'};
  if(r.san.includes('+'))
    return{key:'empty-check',label:'كش بلا مكسب محسوب',fact:`أعطيتَ كشًا بـ${r.san} وانخفض تقييمك ${Math.round(r.winLoss)} نقطة مئوية؛ الرد الأقوى للخصم يبدأ بـ${pvSan(r.fenAfter,r.replyPv.slice(0,3))||'—'}.`,
      think:'غالبًا اخترتَ الكش لأنه كش، دون حساب ما بعده.',
      fix:'قاعدة عملية: الكش مبرر فقط إذا كسب مادة أو وقتًا أو أجبر الملك على مربع أسوأ — احسب الرد قبل إعطائه.'};
  return{key:'calculation',label:'حساب لم يكتمل',fact:`الرد الأقوى للخصم بعد نقلتك: ${pvSan(r.fenAfter,r.replyPv.slice(0,4))||'—'}، وهو ما أنزل التقييم إلى ${fmtEval(r.evalAfterMover,r.mateAfterMover)}.`,
    think:'غالبًا حسبتَ نقلتك ولم تحسب أفضل رد للخصم عليها.',
    fix:'قاعدة عملية: في المواقف التكتيكية احسب ٣ طبقات: نقلتي، أفضل رد، ردي عليه — قبل التنفيذ.'};
}
function fmtEval(cp:number,mate:number|null){
  if(mate!==null)return mate>0?`مات لصالحك في ${mate}`:mate<0?`مات ضدك في ${-mate}`:'كش مات';
  return (cp>=0?'+':'')+(cp/100).toFixed(2);
}
function materialDiffFen(fen:string,color:string){
  let d=0;for(const row of new Chess(fen).board())for(const pc of row)if(pc)
    d+=(pc.color===color?1:-1)*PIECE_CP[pc.type];
  return d/100;
}
function describeMove(fen:string,uci:string){
  try{
    const g=new Chess(fen);
    const m=g.move({from:uci.slice(0,2),to:uci.slice(2,4),promotion:uci[4]||'q'});
    if(!m)return uci;
    let t:string;
    if(m.san.startsWith('O-O-O'))t='التبييت الطويل';
    else if(m.san.startsWith('O-O'))t='التبييت القصير';
    else if(m.captured)t=`ال${PIECE_AR[m.piece]} يأكل ال${PIECE_AR[m.captured]} على ${m.to}`;
    else t=`ال${PIECE_AR[m.piece]} إلى ${m.to}`;
    if(m.promotion)t+=` ويترقّى إلى ${PIECE_AR[m.promotion]}`;
    if(m.san.includes('#'))t+=' — كش مات';
    else if(m.san.includes('+'))t+=' — كش';
    return `${t} (${m.san})`;
  }catch{return uci}
}
function phaseAccuracy(moves:Reviewed[]){
  if(!moves.length)return null;
  const per=moves.map(x=>Math.max(0,Math.min(100,103.1668*Math.exp(-0.04354*x.winLoss)-3.1669)));
  return Math.round(per.reduce((a,b)=>a+b,0)/per.length);
}
const styleHead=`<div class="row" style="justify-content:space-between"><h3 style="margin:0">🧭 طريقتك يا محمد</h3><span class="row"><button data-open-review>📊 التحليل والإحصاءات</button><button data-close-style>⬅ المباراة</button></span></div>`;
function styleStateKey(){return game.pgn()+'|'+playerColor+'|'+over}
async function openStylePage(){
  styleKey=styleStateKey();
  showTab('style',false);
  const card=$('#styleCard');
  const hist=game.history({verbose:true});
  const myMovesCount=hist.filter(m=>m.color===playerColor).length;
  if(myMovesCount<4){card.innerHTML=`${styleHead}<p class="styleText">لسه بدري يا بطل 🌱 العب كام نقلة كمان (٤ على الأقل) وأنا أقرأ أسلوبك من الماتش نفسه وأقولك عقلك بيفكر إزاي وإيه التغيير الحقيقي اللي يرقّيك.</p>`;return}
  invalidateCoach(); // free the engine queue for the analysis
  card.innerHTML=`${styleHead}<p class="muted">بحلّل الماتش بالمحرك وأقرأ أسلوبك…</p><div class="rvProg"><div id="styleProg" style="width:0%"></div></div>`;
  try{
    const ok=await ensureReviewed((d,t)=>{const el=document.getElementById('styleProg');if(el)el.style.width=(d/t*100)+'%'});
    if(!ok||!reviewed.length)throw new Error('analysis incomplete');
    renderStylePage();
    window.scrollTo({top:0,behavior:'smooth'});
  }catch(e){
    console.error('openStylePage failed',e);
    card.innerHTML=`${styleHead}<p class="styleText">حصلت مشكلة وأنا بحلّل أسلوبك يا محمد، حقك عليّا 🙏</p><button class="primary" id="styleRetry">حاول تاني</button>`;
    $('#styleRetry').addEventListener('click',()=>openStylePage());
  }
}
function renderStylePage(){
  const card=$('#styleCard');
  const mine=reviewed.map((r,i)=>({...r,idx:i})).filter(r=>r.color===playerColor);
  const acc=accuracy(playerColor);
  const cnt=(c:Cls)=>mine.filter(r=>r.cls===c).length;
  const opening=openingName(game.history());
  const worst=[...mine].filter(r=>r.winLoss>=5).sort((a,b)=>b.winLoss-a.winLoss).slice(0,3);
  const bestMoves=[...mine].filter(r=>r.cls!=='Book'&&r.winLoss<=2).sort((a,b)=>
    (['Brilliant','Great','Best','Excellent'].indexOf(a.cls)-['Brilliant','Great','Best','Excellent'].indexOf(b.cls))||b.evalBefore-a.evalBefore).slice(0,3);
  const patterns=worst.map(r=>({r,p:classifyMistake(r,r.idx)}));
  const phaseOf=(r:any)=>r.idx<20?'opening':(new Chess(r.fenAfter).board().flat().filter(Boolean).length<=12?'endgame':'middle');
  const phaseStat=(k:string)=>{const ms=mine.filter(r=>phaseOf(r)===k);return{v:phaseAccuracy(ms),n:ms.length}};
  const phases={opening:phaseStat('opening'),middle:phaseStat('middle'),endgame:phaseStat('endgame')};
  const avgLoss=mine.length?mine.reduce((a,r)=>a+r.winLoss,0)/mine.length:0;
  const castleMove=mine.find(r=>r.san.startsWith('O-O'));
  const queenEarly=mine.filter(r=>r.piece==='q'&&r.idx<14).length;
  const focus=patterns.length?patterns[0].p:null;
  // Drill ALWAYS exists: from the biggest error, or — when Mohamed played
  // near-best throughout (e.g. learning mode) — from the hardest position:
  // largest winLoss, then largest gap between best and second-best move.
  const gapOf=(r:any)=>r.secondCp===null?0:winPct(r.evalBefore)-winPct(r.secondCp);
  const drillR=patterns.length?patterns[0].r
    :[...mine].filter(r=>r.bestUci).sort((a,b)=>(b.winLoss-a.winLoss)||(gapOf(b)-gapOf(a)))[0];
  const drillP=patterns.length?patterns[0].p:(drillR?classifyMistake(drillR,drillR.idx):null);
  // profile across games (dedupe by pgn) — numbers only
  const profile=store.get('yc-style-profile',{games:[]});
  const key=game.pgn()+'|'+playerColor;
  const entry={key,date:new Date().toISOString(),acc,patterns:patterns.map(x=>x.p.key),
    phases:{opening:phases.opening.v,middle:phases.middle.v,endgame:phases.endgame.v},focus:focus?.key||'none'};
  const gi=profile.games.findIndex((g:any)=>g.key===key);
  if(gi>=0)profile.games[gi]=entry;else profile.games.push(entry);
  profile.games=profile.games.slice(-50);store.set('yc-style-profile',profile);
  const patCount:Record<string,number>={};
  for(const g of profile.games)for(const k of g.patterns||[])patCount[k]=(patCount[k]||0)+1;
  const topPat=Object.entries(patCount).sort((a,b)=>b[1]-a[1])[0];
  const PAT_AR:Record<string,string>={'missed-mate':'كش مات فائت','bait':'أسر يخسر مادة','hanging':'قطعة بلا حماية','missed-free':'أسر مجاني فائت','king-safety':'إضعاف غطاء الملك','development':'قبل اكتمال التطوير','endgame':'أخطاء النهاية','empty-check':'كش بلا مكسب','calculation':'حساب لم يكتمل'};
  const accTrend=profile.games.slice(-5).map((g:any)=>g.acc).join(' ← ');
  const lbl=(r:any)=>`${Math.floor(r.idx/2)+1}${r.color==='b'?'…':'.'} ${r.san}`;
  const numbers=(r:any)=>`قبل النقلة: أفضل تقييم متاح <b dir="ltr">${fmtEval(r.evalBefore,r.bestMate)}</b> (فرصة فوز ${Math.round(winPct(r.evalBefore))}٪). بعد نقلتك: <b dir="ltr">${fmtEval(r.evalAfterMover,r.mateAfterMover)}</b> (فرصة فوز ${Math.round(winPct(r.evalAfterMover))}٪). الخسارة: <b>${r.winLoss.toFixed(1)}</b> نقطة مئوية${r.bestMate===null&&r.mateAfterMover===null?`، أي <b>${Math.abs(Math.round((r.evalBefore-r.evalAfterMover)/10)/10)}</b> عسكري تقريبًا`:''}.`;
  // 1) Summary: measurements only, no trait claims
  let h=`${styleHead}
  <p class="styleText">${over?'':'تحليل حتى النقلة الحالية. '}الدقة <b>${acc<0?'—':acc+'٪'}</b> على <b>${mine.length}</b> نقلة لك${opening?`، الافتتاح <b dir="ltr">${opening}</b>`:''}. متوسط خسارة النقلة <b>${avgLoss.toFixed(1)}</b> نقطة مئوية. التصنيفات: Best/Great/Brilliant ‏<b>${cnt('Best')+cnt('Brilliant')+cnt('Great')}</b>، Excellent ‏<b>${cnt('Excellent')}</b>، Good ‏<b>${cnt('Good')}</b>، Inaccuracy ‏<b>${cnt('Inaccuracy')}</b>، Miss ‏<b>${cnt('Miss')}</b>، Mistake ‏<b>${cnt('Mistake')}</b>، Blunder ‏<b>${cnt('Blunder')}</b>. التبييت: <b>${castleMove?'في النقلة '+lbl(castleMove):'لم يحدث'}</b>. نقلات الوزير قبل النقلة ٨: <b>${queenEarly}</b>.</p>
  <p class="muted" dir="ltr">Stockfish 19 Lite · MultiPV 2 · ${ANALYSIS_MS}ms/position · avg depth ${analysisDepth}</p>
  <div class="stylePhases">
    <div><b>${phases.opening.v===null?'—':phases.opening.v+'٪'}</b><span>الافتتاح (${phases.opening.n} نقلة)</span></div>
    <div><b>${phases.middle.v===null?'—':phases.middle.v+'٪'}</b><span>وسط اللعب (${phases.middle.n} نقلة)</span></div>
    <div><b>${phases.endgame.v===null?'—':phases.endgame.v+'٪'}</b><span>النهاية (${phases.endgame.n} نقلة)</span></div>
  </div>`;
  // 1.5) Drill FIRST and unmissable — never buried, never absent
  if(drillR&&drillP){
    h+=`<div class="drillCard" id="drillSection"><h4>🏋️ التمرين الصعب — ابدأ من هنا يا محمد</h4>
    <p class="styleText">${patterns.length
      ?`الموقف قبل أكبر خطأ في المباراة، نقلة <b dir="ltr">${lbl(drillR)}</b>، ودورك أنت (${playerColor==='w'?'الأبيض':'الأسود'}).`
      :`مفيش خطأ كبير في المباراة دي (أكبر خسارة ${drillR.winLoss.toFixed(1)} نقطة)، فالتمرين من أصعب موقف فيها: قبل نقلة <b dir="ltr">${lbl(drillR)}</b>، ودورك أنت (${playerColor==='w'?'الأبيض':'الأسود'})، والفارق بين أفضل نقلة وثاني أفضل نقلة كان ${Math.round(gapOf(drillR))} نقطة مئوية.`}
    ادرس اللوحة كما في مباراة حقيقية. الاختيارات مخفية حتى تضغط الزر، وبعدها إجابة واحدة نهائية لا يمكن تغييرها أو تجربة غيرها.</p>
    <div class="styleMove">${miniBoard(drillR.fenBefore,'')}
      <div class="drillOpts">
        <button class="primary" id="drillReady">أنا جاهز أجاوب</button>
        <div id="drillChoices" style="display:none"></div>
        <p class="styleText" id="drillMsg"></p>
      </div></div></div>`;
  }else{
    h+=`<div class="drillCard" id="drillSection"><h4>🏋️ التمرين الصعب</h4><p class="styleText">التمرين يظهر هنا بعد تحليل مباراة فيها نقلات كفاية منك.</p></div>`;
  }
  // 2) Errors FIRST, red
  if(patterns.length){
    h+=`<h4 class="errHead">🔴 أكبر الأخطاء — بالأرقام والسبب</h4>`;
    for(const {r,p} of patterns){
      h+=`<div class="styleMove err">${miniBoard(r.fenBefore,r.bestUci,r.uci)}<div>
      <b class="errHead" dir="ltr">${lbl(r)}</b> <span class="clsIcon" style="background:${CLS_META[r.cls].color}">${CLS_META[r.cls].icon}</span>
      <span class="muted">${r.cls} · الصحيحة:</span> <b dir="ltr">${r.bestSan}</b> <span class="muted">(السهم الأخضر، والمربعات الصفراء نقلتك)</span>
      <p class="styleText"><b>${p.label}.</b> ${p.fact}</p>
      <p class="styleText">${numbers(r)}</p>
      <p class="styleText">لماذا ${r.bestSan} أفضل؟ خط المحرك: <b dir="ltr">${pvSan(r.fenBefore,r.bestPv.slice(0,5))}</b> وينتهي بتقييم <b dir="ltr">${fmtEval(r.evalBefore,r.bestMate)}</b> لصالحك.</p>
      <p class="styleText">الاستنتاج المحتمل: ${p.think}</p>
      <p class="styleText fix">${p.fix}</p></div></div>`;
    }
  }else{
    h+=`<h4 class="errHead">🔴 أكبر الأخطاء</h4><p class="styleText">لا نقلة خسرت ٥ نقاط مئوية أو أكثر في هذه المباراة (أكبر خسارة: ${mine.length?Math.max(...mine.map(r=>r.winLoss)).toFixed(1):'—'}).</p>`;
  }
  // 3) Best moves, green, evidence-based
  if(bestMoves.length){
    h+=`<h4 class="bestHead">🟢 أفضل نقلاتك — لماذا كانت صحيحة</h4>`;
    for(const r of bestMoves){
      const matB=materialDiffFen(r.fenBefore,playerColor), matA=materialDiffFen(r.fenAfter,playerColor);
      const facts:string[]=[];
      if(r.san.includes('#'))facts.push('كش مات: انتهت المباراة فورًا');
      if(r.san.startsWith('O-O'))facts.push('بيّتَّ فخرج الملك من الوسط واتصلت القلعتان');
      if(r.captured)facts.push(`أسرتَ ${PIECE_AR[r.captured]} وتغيّر فارق المادة من ${matB>0?'+':''}${matB} إلى ${matA>0?'+':''}${matA}`);
      if(r.san.includes('+')&&!r.san.includes('#'))facts.push('كش أجبر الخصم على الرد بدل تنفيذ خطته');
      facts.push(`حافظتَ على التقييم عند <b dir="ltr">${fmtEval(r.evalAfterMover,r.mateAfterMover)}</b> (خسارة ${r.winLoss.toFixed(1)} نقطة فقط)`);
      if(r.secondCp!==null&&winPct(r.evalBefore)-winPct(r.secondCp)>=5)
        facts.push(`وكانت أفضل من ثاني أفضل نقلة بـ${Math.round(winPct(r.evalBefore)-winPct(r.secondCp))} نقطة مئوية، أي لم تكن بديهية`);
      h+=`<div class="styleMove good">${miniBoard(r.fenBefore,r.uci)}<div>
      <b class="bestHead" dir="ltr">${lbl(r)}</b> <span class="clsIcon" style="background:${CLS_META[r.cls].color}">${CLS_META[r.cls].icon}</span>
      <span class="muted">${r.cls}</span>
      <p class="styleText">${facts.join('؛ ')}. خط المحرك بعدها: <b dir="ltr">${pvSan(r.fenBefore,r.bestPv.slice(0,5))}</b>.</p></div></div>`;
    }
  }
  // 4) One focus, justified by the biggest error / recurring pattern
  if(focus){
    const sameCount=patterns.filter(x=>x.p.key===focus.key).length;
    h+=`<div class="styleFocus"><h4>🎯 تركيز واحد للمباراة القادمة</h4>
    <p class="styleText"><b>${focus.label}</b> — ظهرت في ${sameCount} من أكبر ${patterns.length} أخطاء هنا${topPat&&topPat[0]===focus.key?`، وهي الأكثر تكرارًا في ملفك (${topPat[1]} مرة)`:''}. ${focus.fix}</p></div>`;
  }
  h+=`<div class="styleProfile"><h4>📈 ملفك عبر المباريات</h4>
  <p class="styleText">مباريات محللة: <b>${profile.games.length}</b>. آخر دقّات: <b dir="ltr">${accTrend}</b>.${topPat?` أكثر نمط خطأ تكرارًا: <b>${PAT_AR[topPat[0]]||topPat[0]}</b> (${topPat[1]} مرة في أكبر الأخطاء).`:' لا نمط متكرر بعد.'}</p></div>`;
  if(acc>=70||cnt('Blunder')===0)
    h+=`<p class="styleText">رقم يستحق التقدير فعلًا: ${cnt('Blunder')===0?'صفر Blunder في هذه المباراة':`دقة ${acc}٪`}.</p>`;
  card.innerHTML=h;
  if(drillR&&drillP)wireDrill(drillR,drillP);
}

// Drill: best move + the played blunder + a deceptive capture/check that the
// engine proves losing. Options stay hidden until «أنا جاهز أجاوب», then one
// locked answer; correctness and numbers are revealed only after answering.
function wireDrill(r:any,p:Pattern){
  const readyBtn=document.getElementById('drillReady') as HTMLButtonElement|null;
  const box=document.getElementById('drillChoices');
  const msg=document.getElementById('drillMsg');
  if(!readyBtn||!box||!msg)return;
  type Opt={uci:string;evalCp:number;mate:number|null;ok:boolean};
  let prepared:Promise<Opt[]>|null=null;
  const prepare=():Promise<Opt[]>=>{
    if(prepared)return prepared;
    prepared=(async()=>{
      const opts:Opt[]=[{uci:r.bestUci,evalCp:r.evalBefore,mate:r.bestMate,ok:true}];
      if(r.uci!==r.bestUci)opts.push({uci:r.uci,evalCp:r.evalAfterMover,mate:r.mateAfterMover,ok:false});
      // Deceptive candidates: captures and checks first (they LOOK strong),
      // each verified by the engine; keep one that loses clearly vs best.
      const g=new Chess(r.fenBefore);
      const legal=g.moves({verbose:true})
        .filter((m:any)=>{const u=m.from+m.to+(m.promotion||'');return u!==r.bestUci&&u!==r.uci})
        .sort((a:any,b:any)=>((b.captured?VAL[b.captured]:0)+(b.san.includes('+')?2:0))-((a.captured?VAL[a.captured]:0)+(a.san.includes('+')?2:0)))
        .slice(0,8);
      const need=3-opts.length;
      const deceptive:Opt[]=[], evaluated:Opt[]=[];
      for(const m of legal){
        const uci=m.from+m.to+(m.promotion||'');
        const g2=new Chess(r.fenBefore);g2.move(m);
        let ev:number, mate:number|null;
        if(g2.isCheckmate()){ev=100000;mate=0}
        else if(g2.isStalemate()||g2.isDraw()){ev=0;mate=null}
        else{const l=await engine.analyze(g2.fen(),1,350);ev=l[0]?-l[0].cp:0;mate=l[0]&&l[0].mate!==null?-l[0].mate:null}
        const opt={uci,evalCp:ev,mate,ok:false};
        evaluated.push(opt);
        if(winPct(r.evalBefore)-winPct(ev)>=15&&(m.captured||m.san.includes('+')))deceptive.push(opt);
        if(deceptive.length>=need)break;
      }
      const pool=[...deceptive,...evaluated.filter(o=>!deceptive.includes(o)).sort((a,b)=>a.evalCp-b.evalCp)];
      for(const o of pool){if(opts.length>=3)break;if(!opts.some(x=>x.uci===o.uci))opts.push(o)}
      // deterministic shuffle so the correct answer is not always first
      opts.sort((a,b)=>((a.uci.charCodeAt(0)*7+a.uci.charCodeAt(2)+r.idx)%5)-((b.uci.charCodeAt(0)*7+b.uci.charCodeAt(2)+r.idx)%5));
      return opts;
    })();
    return prepared;
  };
  prepare(); // evaluate decoys in the background while he studies the board
  let shown=false, answered=false;
  readyBtn.addEventListener('click',async()=>{
    if(shown)return;shown=true;
    readyBtn.disabled=true;readyBtn.textContent='بحضّر الاختيارات…';
    const opts=await prepare();
    readyBtn.style.display='none';
    box.style.display='flex';box.style.flexDirection='column';box.style.gap='8px';
    box.innerHTML=opts.map((o,i)=>`<button class="drillBtn" data-i="${i}">${describeMove(r.fenBefore,o.uci)}</button>`).join('');
    box.querySelectorAll('.drillBtn').forEach(el=>el.addEventListener('click',()=>{
      if(answered)return;answered=true; // one final answer, locked
      const chosen=opts[+(el as HTMLElement).dataset.i!];
      box.querySelectorAll('.drillBtn').forEach((b,j)=>{
        (b as HTMLButtonElement).disabled=true;
        if(opts[j].ok)b.classList.add('drillOk');
        else if(b===el)b.classList.add('drillBad');
      });
      const correct=opts.find(o=>o.ok)!;
      msg.innerHTML=chosen.ok
        ?`✅ صح. ${describeMove(r.fenBefore,correct.uci)} تقييمها <b dir="ltr">${fmtEval(correct.evalCp,correct.mate)}</b> (فرصة فوز ${Math.round(winPct(correct.evalCp))}٪). خط المحرك: <b dir="ltr">${pvSan(r.fenBefore,r.bestPv.slice(0,5))}</b>. ${p.fix}`
        :`❌ خطأ، والإجابة مقفلة. اختيارك تقييمه <b dir="ltr">${fmtEval(chosen.evalCp,chosen.mate)}</b> (فرصة فوز ${Math.round(winPct(chosen.evalCp))}٪)، والصحيحة ${describeMove(r.fenBefore,correct.uci)} بتقييم <b dir="ltr">${fmtEval(correct.evalCp,correct.mate)}</b> (فرصة فوز ${Math.round(winPct(correct.evalCp))}٪) — فرق ${Math.round(winPct(correct.evalCp)-winPct(chosen.evalCp))} نقطة مئوية. ${p.fact} ${p.fix}`;
    }));
  });
}


// ---------- Tabs: المباراة | التحليل | طريقتك | التدريب ----------
function showTab(name:string,trigger=true){
  currentTab=name;
  const mains:Record<string,string>={game:'#gameTab',review:'#reviewTab',style:'#styleTab',train:'#trainTab'};
  for(const [k,sel] of Object.entries(mains))$(sel).style.display=k===name?'':'none';
  const navs:Record<string,string>={game:'#tabGame',review:'#tabReview',style:'#tabStyle',train:'#tabTrain'};
  for(const [k,sel] of Object.entries(navs))$(sel).classList.toggle('on',k===name);
  // The one real board lives in the game tab and moves, whole, into the
  // review tab — pieces/state are never rebuilt or lost by switching.
  if(name==='game')$('#gameTab').prepend($('#boardBlock'));
  if(name==='review')$('#boardSlotReview').appendChild($('#boardBlock'));
  window.scrollTo({top:0});
  if(name==='game'&&reviewMode){exitReviewUI();syncBoard(game.fen())}
  if(!trigger)return;
  if(name==='review')enterReviewTab();
  else if(name==='style'){if(styleKey!==styleStateKey())openStylePage()}
  else if(name==='train'){renderPlan();renderHistory()}
  else render();
}
function enterReviewTab(){
  // Stats are ALWAYS here, whatever door Mohamed came through: if analysis
  // exists, render summary immediately; if not, run it now with progress.
  if(reviewed.length===game.history().length&&reviewed.length){
    enterReview();renderReviewSummary();
    showReviewed(reviewIdx>=-1&&reviewIdx<reviewed.length?reviewIdx:-1);
    render();
  }else if(game.history().length&&!reviewing){
    runReview();
  }else if(!game.history().length){
    $('#reviewBox').innerHTML='<p class="muted">العب مباراة الأول يا محمد، وبعدها التحليل والإحصاءات يظهروا هنا.</p>';
  }
}

// ---------- Wire ----------
// Setup screen choices (preview orientation/clock update immediately,
// but nothing starts until «ابدأ اللعب»)
document.querySelectorAll('#colorSeg button').forEach(b=>b.addEventListener('click',()=>{
  colorChoice=(b as HTMLElement).dataset.color as any;
  playerColor=colorChoice==='b'?'b':'w'; orientation=playerColor;
  buildSquares(); syncBoard(game.fen()); saveSettings(); renderSetup(); render();
}));
document.querySelectorAll('#levelSeg button').forEach(b=>b.addEventListener('click',()=>{
  level=+(b as HTMLElement).dataset.level!; saveSettings(); renderSetup(); render();
}));
document.querySelectorAll('#tcGrid button').forEach(b=>b.addEventListener('click',()=>{
  tc=tcById((b as HTMLElement).dataset.tc!);
  if(!started)clocks={w:tc.base,b:tc.base};
  saveSettings(); renderSetup(); render();
}));
document.querySelectorAll('#coachSeg button').forEach(b=>b.addEventListener('click',()=>{
  coach=(b as HTMLElement).dataset.coach==='1'; saveSettings(); renderSetup(); render();
}));
$('#startBtn').addEventListener('click',()=>startGame(false));
$('#resumeBtn').addEventListener('click',()=>resumeSaved());
$('#newBtn').addEventListener('click',()=>{
  if(started&&!over&&game.history().length&&!confirm('تسيب المباراة الحالية وترجع للإعداد؟ هتفضل محفوظة وتقدر تستأنفها.'))return;
  showSetup();
});
$('#againBtn').addEventListener('click',()=>{showTab('game',false);showSetup()});
$('#rematchBtn').addEventListener('click',()=>startGame(true));
$('#resultRematch').addEventListener('click',()=>startGame(true));
$('#resultNew').addEventListener('click',()=>showSetup());
$('#resultReview').addEventListener('click',()=>runReview());
$('#resultStyle').addEventListener('click',()=>openStylePage());
$('#resultShare').addEventListener('click',()=>shareGame());
$('#resultGif').addEventListener('click',()=>{
  const c=$('#gifCard');c.style.display='block';c.scrollIntoView({behavior:'smooth',block:'nearest'});
});
$('#coachBtn').addEventListener('click',()=>{
  coach=!coach; saveSettings(); renderSetup();
  if(started&&!over)saveGame();
  render(); updateCoach();
});
$('#undoBtn').addEventListener('click',()=>{
  if(!started||reviewMode)return;
  gameSeq++; engine.cancelTag('yasmin'); thinking=false;
  // Undo back to Mohamed's turn (one ply if he just moved as Black, etc.)
  let undone=0;
  while(game.history().length&&undone<2){
    if(!game.undo())break; undone++;
    if(game.turn()===playerColor)break;
  }
  if(!undone)return;
  over=false; resultInfo=null; winnerColor=null; resultText='';
  $('#resultBanner').style.display='none'; $('#drawOffer').style.display='none';
  reviewed=[]; styleKey=''; selected=null;
  const h=game.history({verbose:true});
  lastMove=h.length?{from:h[h.length-1].from,to:h[h.length-1].to}:null;
  syncBoard(game.fen()); render(); saveGame();
  if(game.turn()!==playerColor)maybeYasmin(); else updateCoach();
});
$('#drawBtn').addEventListener('click',()=>{
  if(!started||over)return;
  const yasminColor=playerColor==='w'?'b':'w';
  const matY=materialDiffCp(yasminColor);
  const repeated=seenCount(game.fen())>=2;
  // Yasmin accepts when the position is genuinely drawish or worse for her;
  // she declines while clearly winning, like a real opponent.
  if(game.history().length>=20&&(repeated||matY<=-100||(Math.abs(matY)<=100&&(isEndgame()||game.history().length>=30)))){
    endGame('تعادل باتفاق الطرفين 🤝','draw agreement',null);
  }else{
    showToast(game.history().length<20
      ?'ياسمين: لسه بدري على التعادل يا محمد، كمّل لعب 💪'
      :'ياسمين رفضت التعادل — شايفة إن موقفها أحسن، ورّيها العكس 💪');
  }
});
$('#drawAccept').addEventListener('click',()=>{
  if(started&&!over)endGame('تعادل باتفاق الطرفين 🤝','draw agreement',null);
});
$('#drawDecline').addEventListener('click',()=>{$('#drawOffer').style.display='none'});
$('#resignBtn').addEventListener('click',()=>{
  if(!started||over)return;
  if(game.history().length&&!confirm('تستسلم فعلًا يا محمد؟'))return;
  gameSeq++; engine.cancelTag('yasmin'); thinking=false;
  endGame('استسلمت — فازت ياسمين','resign',playerColor==='w'?'b':'w');
});
$('#flipBtn').addEventListener('click',()=>{
  orientation=orientation==='w'?'b':'w';
  buildSquares(); syncBoard(reviewMode&&reviewIdx>=0?reviewed[reviewIdx].fenAfter:game.fen());
  render();
});
$('#fsBtn').addEventListener('click',()=>{const el=document.documentElement;if(document.fullscreenElement)document.exitFullscreen();else el.requestFullscreen?.()});
$('#shareBtn').addEventListener('click',()=>shareGame());
$('#shareClose').addEventListener('click',()=>{$('#shareCard').style.display='none'});
$('#shareAppsBtn').addEventListener('click',async()=>{
  try{await (navigator as any).share({title:'مباراة شطرنج ياسمين',text:lastShareText})}
  catch(e:any){if(e&&e.name!=='AbortError')$('#shareMsg').textContent='المشاركة عبر التطبيقات ما كملتش — بس المباراة لسه منسوخة ✅ الصقها في محادثة ياسمين.'}
});
$('#styleBtn').addEventListener('click',openStylePage);
$('#styleBtn2')?.addEventListener('click',openStylePage);
$('#gifBtn').addEventListener('click',()=>{const c=$('#gifCard');c.style.display=c.style.display==='none'?'block':'none'});
$('#gifGo').addEventListener('click',makeGif);
$('#reviewBtn').addEventListener('click',()=>runReview());
$('#rvFirst').addEventListener('click',()=>showReviewed(-1));
$('#rvPrev').addEventListener('click',()=>showReviewed(reviewIdx-1));
$('#rvNext').addEventListener('click',()=>showReviewed(reviewIdx+1));
$('#rvLast').addEventListener('click',()=>showReviewed(reviewed.length-1));
$('#rvExit').addEventListener('click',()=>{exitReviewUI();syncBoard(game.fen());showTab('game');render()});
$('#reviewBack').addEventListener('click',()=>{exitReviewUI();syncBoard(game.fen());showTab('game');render()});
$('#tabGame').addEventListener('click',()=>showTab('game'));
$('#tabReview').addEventListener('click',()=>showTab('review'));
$('#tabStyle').addEventListener('click',()=>showTab('style'));
$('#tabTrain').addEventListener('click',()=>showTab('train'));
$('#trainBack').addEventListener('click',()=>showTab('game'));
$('#copyErrorsBtn').addEventListener('click',async()=>{
  const log=localStorage.getItem('yc-errors')||'[]';
  showToast(await copyText(log)?'اتنسخ سجل الأخطاء ✅ الصقه في محادثة ياسمين':'النسخ ما نفعش هنا 🙏');
});
$('#gifClose').addEventListener('click',()=>{$('#gifCard').style.display='none'});
$('#styleCard').addEventListener('click',e=>{
  const t=e.target as HTMLElement;
  if(t.closest('[data-open-review]'))showTab('review');
  else if(t.closest('[data-close-style]'))showTab('game');
});

// Last-resort visible error surface: a silent JS error must never again
// leave Mohamed staring at a finished progress bar with nothing happening.
let toastTimer:any=null;
function showToast(msg:string){
  let t=document.getElementById('toast');
  if(!t){t=document.createElement('div');t.id='toast';document.body.appendChild(t)}
  t.textContent=msg;t.style.display='block';
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>{t!.style.display='none'},6000);
}
function logError(kind:string,msg:string){
  try{const log=JSON.parse(localStorage.getItem('yc-errors')||'[]');
    log.unshift({at:new Date().toISOString(),kind,msg:String(msg).slice(0,300)});
    localStorage.setItem('yc-errors',JSON.stringify(log.slice(0,20)))}catch{}
}
window.addEventListener('error',e=>{console.error('window error',e.message);logError('error',e.message);showToast('حصل خطأ صغير يا محمد 🙏 جرّب تدوس الزر تاني، ولو اتكرر اعمل ريفريش')});
window.addEventListener('unhandledrejection',e=>{console.error('unhandled rejection',e.reason);logError('rejection',String(e.reason));showToast('حصل خطأ صغير يا محمد 🙏 جرّب تدوس الزر تاني، ولو اتكرر اعمل ريفريش')});

loadSettings();
pendingSave=readSave();
playerColor=(colorChoice as string)==='b'?'b':'w'; orientation=playerColor;
clocks={w:tc.base,b:tc.base};
buildSquares(); syncBoard(game.fen());
renderPlan(); renderHistory(); renderSetup(); render(); startClock();
engine.init().then(()=>render());
window.addEventListener('beforeunload',()=>{if(started&&!over)saveGame()});
document.addEventListener('visibilitychange',()=>{if(document.hidden&&started&&!over)saveGame()});
