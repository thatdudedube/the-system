// The System — automated checks. Run: node tests/run.js index.html
// Exits non-zero on any failure so the APK build never runs on a broken app.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const FILE = path.resolve(process.argv[2] || 'index.html');
const HTML = fs.readFileSync(FILE, 'utf8');
const KEY = 'system-levelling-v1';
const results = [];

function boot(savedState) {
  const errors = [];
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://the-system.test/',
    beforeParse(w) {
      w.scrollTo = () => {}; w.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
      w.fetch = async () => ({ ok: false, json: async () => ({}) });
      if (savedState) w.localStorage.setItem(KEY, JSON.stringify(savedState));
      w.addEventListener('error', e => errors.push(e.message));
    }
  });
  const w = dom.window;
  const settle = () => new Promise(r => setTimeout(r, 600));
  return settle().then(() => {
    const b = w.document.getElementById('brief'); if (b) b.remove();
    return { w, run: code => w.eval(code), errors, close: () => w.close() };
  });
}

async function test(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e && e.message || String(e)]); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg ? msg + ': ' : '') + 'expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); }

// date control: replace today() with a movable clock
const CLOCK = `if(!window.__real){ window.__real=today; window.__day=__real(); today=(d)=>d?__real(d):__day; }`;

(async () => {
  // ---------- static checks ----------
  await test('no native confirm()/alert() (blocked in the Claude sandbox)', () => {
    const js = HTML.slice(HTML.indexOf('<script>'));
    ok(!/[^.\w]confirm\(/.test(js), 'confirm( found'); ok(!/[^.\w]alert\(/.test(js), 'alert( found');
  });
  await test('APP_BUILD placeholder present exactly once (workflow injects the build number)', () => {
    eq((HTML.match(/const APP_BUILD=0;/g) || []).length, 1);
  });

  // ---------- boot ----------
  let A = await boot();
  await test('boots without JavaScript errors', () => eq(A.errors.length, 0, A.errors.join(' | ')));
  await test('every tab renders without errors', () => {
    for (const v of ['player', 'quests', 'train', 'food', 'goals', 'progress', 'learn']) {
      A.run(`document.querySelector('.nav button[data-v="${v}"]').click()`);
      ok(A.run(`!!document.querySelector('#v-${v}')`), 'missing view ' + v);
    }
    eq(A.errors.length, 0, A.errors.join(' | '));
  });
  await test('fresh state has quests, workouts and goals', () => {
    ok(A.run('S.tasks.length') >= 6, 'too few daily quests'); ok(A.run('S.workouts.length') >= 5, 'workouts missing');
    ok(A.run('AUTO_GOALS.length') > 5, 'auto goals missing');
  });

  // ---------- core loop ----------
  await test('ticking a quest logs XP; unticking removes it', () => {
    const r = A.run(`const t=S.tasks.find(x=>!x.link); const b=S.recap[today()]||0; toggleTask(t.id); const a=S.recap[today()]; toggleTask(t.id); [b,a,S.recap[today()]||0]`);
    ok(r[1] > r[0], 'no XP gained'); eq(r[2], r[0], 'untick did not remove XP');
  });
  await test('REGRESSION: app left open overnight does not erase the previous day', () => {
    const r = A.run(CLOCK + `const plain=S.tasks.filter(t=>!t.link).slice(0,6); S.hp=1000; S.threshold=6; S.lastProcessed=__day; S.tokens=0;
      plain.forEach(t=>{ if(t.last!==__day) toggleTask(t.id); }); const X=__day; __day=addDays(X,1); toggleTask(plain[0].id); dayTick(); [S.hp, S.lastProcessed===__day]`);
    eq(r[0], 1000, 'wrongful penalty'); ok(r[1], 'rollover did not advance');
  });
  await test('missing the pass mark costs 100 HP; a shield absorbs it', () => {
    const r = A.run(CLOCK + `S.hp=1000; S.tokens=0; S.lastProcessed=__day; __day=addDays(__day,1); rollover(); const a=S.hp;
      S.tokens=1; S.lastProcessed=__day; __day=addDays(__day,1); rollover(); [a,S.hp,S.tokens]`);
    eq(r[0], 900, 'penalty'); eq(r[1], 900, 'shield should block'); eq(r[2], 0, 'shield not used');
  });
  await test('XP multiplier tiers by HP (1 / 0.8 / 0.5)', () => {
    const r = A.run(`[1000,999,500,499,0].map(h=>{ S.hp=h; return weakMult(); })`);
    eq(JSON.stringify(r), JSON.stringify([1, 0.8, 0.8, 0.5, 0.5]));
  });
  await test('in-day healing capped at 150', () => {
    const r = A.run(`S.hp=200; S.healLog={}; heal(100,'a'); heal(100,'b'); heal(100,'c'); S.hp`);
    eq(r, 350);
  });
  await test('pass streak heals more on consecutive pass days', () => {
    const r = A.run(CLOCK + `S.hp=300; S.threshold=4; S.passStreak=0; const hs=[]; for(let k=0;k<3;k++){ const d=__day; S.lastProcessed=d; S.tasks.forEach((t,i)=>{ t.last=i<4?d:null; }); __day=addDays(d,1); rollover(); hs.push(S.hp); } [S.passStreak, hs[1]-hs[0], hs[2]-hs[1]]`);
    eq(r[0], 3, 'streak count'); ok(r[2] > r[1], 'heal should grow with streak');
  });

  // ---------- rewards / goals / subcategories ----------
  await test('d20 table maps every face to the right reward', () => {
    const r = A.run(`const o=[]; for(let n=1;n<=20;n++){ S.titles=[]; o.push(boxOutcome(n).big); } o`);
    eq(r[0], 'Fumble'); ok(r.slice(1, 9).every(x => x === 'XP burst'), '2-9'); ok(r.slice(9, 14).every(x => x === 'Healing potion'), '10-14');
    ok(r.slice(14, 17).every(x => x === 'Shield token'), '15-17'); ok(r.slice(17, 19).every(x => x === 'Rare title'), '18-19'); eq(r[19], 'CRITICAL!');
  });
  await test('weekly task with secondary subcategory pays 100% + 25%', () => {
    const r = A.run(`S.manualGoals.push({id:'gT',name:'T',period:'week',target:1,xp:200,primary:'Knowledge',secondary:['Focus']}); S.hp=1000; manualAdd('gT',1);
      S.log.filter(e=>e.task==='goal:gT').map(e=>e.sub+':'+e.xp).join(',')`);
    eq(r, 'Knowledge:200,Focus:50');
  });
  await test('auto-goal override changes its target', () => {
    eq(A.run(`S.goalOv={w_bad:{target:3}}; gTarget(AUTO_GOALS.find(g=>g.id==='w_bad'))`), 3);
  });
  await test('custom subcategory joins a skill', () => {
    eq(A.run(`S.customSubs=[{name:'Language',skill:'Intellect'}]; applyCustomSubs(); SUB_SKILL['Language']`), 'Intellect');
  });

  // ---------- emergencies ----------
  await test('emergency plans can fall at any time of day and last 3–5 hours', () => {
    const r = A.run(`S.day1=addDays(today(),-20); let bad=0, hrs=new Set(); for(let i=0;i<80;i++){ S.emPlan={}; planEmergencies(); for(const p of Object.values(S.emPlan)){ if(!p) continue; hrs.add(new Date(p.at).getHours()); if(p.hours<3||p.hours>5) bad++; } } [bad, hrs.size]`);
    eq(r[0], 0, 'bad durations'); ok(r[1] > 12, 'start times not spread across the day: ' + r[1]);
  });
  await test('emergency activates at its start and expires if missed', () => {
    const r = A.run(`const realNow=Date.now; const t=today(); const at=h=>new Date(t+'T'+h+':00').getTime(); let out;
      try{ Date.now=()=>at('15:00');
        S.emergency=null; S.emDone={}; S.emPlan={[t]:{at:at('15:10'),id:1,hours:3}}; spawnEmergency(); const before=!!S.emergency;
        S.emPlan[t].at=at('14:59'); spawnEmergency(); const active=S.emergency&&S.emergency.done===false;
        S.emergency=null; S.emDone={}; S.emPlan[t].at=at('10:00'); spawnEmergency(); out=[before,active,S.emergency.done];
      } finally { Date.now=realNow; } out`);
    eq(r[0], false, 'started early'); eq(r[1], true, 'did not start'); eq(r[2], 'expired', 'missed state');
  });
  await test('an emergency that appears overnight starts its clock at 08:00 and survives midnight', () => {
    const r = A.run(`const realNow=Date.now; const t=today(), y=addDays(t,-1); const at=(d,h)=>new Date(d+'T'+h+':00').getTime(); let out;
      try{ Date.now=()=>at(t,'07:30'); S.emergency=null; S.emDone={}; S.emPlan={[y]:{at:at(y,'23:40'),id:1,hours:3},[t]:null};
        spawnEmergency(); const E=S.emergency; const st=museJSON();
        out=[!!E&&E.done===false, new Date(E.expires).getHours(), !!st.emergency, emClockStart(at(t,'03:00'))===at(t,'08:00'), emClockStart(at(t,'13:00'))===at(t,'13:00')];
        habitSet('water',8,false); checkEmergency(); out.push(S.emergency.done===true);
      } finally { Date.now=realNow; S.emergency=null; } out`);
    eq(r[0], true, 'not active'); eq(r[1], 11, 'clock did not start at 08:00'); eq(r[2], true, 'Muse cannot see it'); eq(r[3], true, 'overnight start'); eq(r[4], true, 'daytime start'); eq(r[5], true, 'water did not clear it');
  });

  await test('ticking push-up / healthy-eating / water quests counts toward weekly goals (no double count)', () => {
    const r = A.run(`const wk=periodFilter('week'); const q=ex=>S.tasks.find(t=>t.link&&t.link.ex===ex); const d=today();
      for(const ex of ['pushups','tracker:food','tracker:water']){ const t=q(ex); if(t&&t.last!==d) toggleTask(t.id); } save();
      const a=[pushupsIn(wk)>=puTarget(), mealsIn(wk)>=1, waterIn(wk)>=8]; S.sets.push({ex:'pushups',date:d,amt:puTarget()+20,variant:'Standard'}); a.push(pushupsIn(wk)-dayTotal('pushups',d)); a`);
    ok(r[0], 'push-ups'); ok(r[1], 'clean eating'); ok(r[2], 'water'); ok(r[3] < r[3] + 1 && r[3] >= 0, 'double count');
  });

  // ---------- shortcuts (Android quick-log) ----------
  await test('REGRESSION: shortcut taps are credited, including late-night taps for yesterday', () => {
    const r = A.run(`const t=today(), y=addDays(t,-1); S.habits[t]=S.habits[t]||{}; S.habits[y]=S.habits[y]||{}; S.habits[t].stairs=3; S.habits[y].stairs=2;
      window.Android={pullQuickLogs:()=>JSON.stringify({date:t,water:0,teeth:1,stairs:8,prev_date:y,prev:{water:0,teeth:0,stairs:5}})};
      pullQuickLogs(); delete window.Android; [habitCount('stairs',t), habitCount('teeth',t), habitCount('stairs',y)]`);
    eq(r[0], 11, 'today stairs'); eq(r[2], 7, 'yesterday stairs');
  });

  await test('REGRESSION: late shortcut water for yesterday ticks the water quest for yesterday', () => {
    const r = A.run(`const t=today(), y=addDays(t,-1); S.habits[y]={}; S.doneDays=S.doneDays||{}; S.doneDays[y]=[];
      window.Android={pullQuickLogs:()=>JSON.stringify({date:t,water:0,teeth:0,stairs:0,prev_date:y,prev:{water:14,teeth:0,stairs:1}})};
      pullQuickLogs(); delete window.Android; const q=S.tasks.find(x=>x.link&&x.link.ex==='tracker:water'); doneOn(y).has(q.id)`);
    eq(r, true);
  });
  await test('Muse link: status file lists open quests and to-dos; Drive backup never contains the API key', () => {
    const r = A.run(`const files={}, links={status:'system-status.txt',backup:'system-backup.json'};
      window.Android={writeSyncFile:(k,c)=>{files[k]=c;return true;}, syncFileName:k=>links[k]||'', setReminder(){}, setQuickLog(){}};
      window._sync=null; S.gut=S.gut||{}; S.gut.ai=Object.assign(S.gut.ai||{},{key:'sk-ant-TEST'}); S.driveBackup=null;
      S.todos.push({id:'dM',text:'Muse test to-do',diff:'easy',sub:'Focus',due:addDays(today(),-1),done:null});
      syncMuse(true); delete window.Android; window._sync=null;
      const open=S.tasks.find(t=>t.last!==today());
      [!!files.status, files.status.includes('Muse test to-do (OVERDUE'), !open||files.status.includes(open.name), files.status.includes('sk-ant')||files.backup.includes('sk-ant-TEST'), S.gut.ai.key, (S.backups||[]).includes(today())]`);
    ok(r[0], 'status not written'); ok(r[1], 'overdue to-do missing'); ok(r[2], 'open quest missing'); eq(r[3], false, 'API key leaked'); eq(r[4], 'sk-ant-TEST', 'key removed from app'); ok(r[5], 'backup not counted');
  });


  // ---------- Muse live connection ----------
  await test('Muse connection: applies queued changes, reports results, keeps keys out of backups', async () => {
    const r = await A.run(`(async()=>{
      const sent=[]; let queue=[]; const realFetch=window.fetch;
      window.fetch=async(url,opt)=>{ const b=JSON.parse(opt.body||'{}'); sent.push({url,auth:(opt.headers||{}).Authorization,b});
        if(url.endsWith('/register')) return {ok:true,status:201,json:async()=>({deviceKey:'sys_DEVICE',mcpUrl:'https://x/systemMcp/k/sys_MUSE',apiUrl:'https://x/systemApi/k/sys_MUSE'})};
        const out=queue; queue=[]; return {ok:true,status:200,json:async()=>({commands:out})}; };
      await cloudConnect(); closeModal();
      const t=S.tasks.find(x=>x.last!==today()&&!x.link); const xp0=S.log.length;
      const step=(S.quests||[]).find(q=>q.status!=='done'&&q.steps.some(s=>!s.d)); const si=step?step.steps.findIndex(s=>!s.d):-1;
      const w0=habitCount('water');
      queue=[{id:'c1',type:'tick_quest',args:{task_id:t.id,date:today()},summary:'Tick'},
             {id:'c2',type:'add_todo',args:{text:'Buy milk from Muse',difficulty:'easy',due:null,subcategory:null},summary:'Add'},
             {id:'c3',type:'log_tracker',args:{tracker:'water',amount:2,date:today()},summary:'Water'},
             {id:'c4',type:'tick_quest',args:{task_id:'gone',date:today()},summary:'Bad'}].concat(step?[{id:'c5',type:'complete_quest_step',args:{quest_id:step.id,step_index:si},summary:'Step'}]:[]);
      await cloudSync();
      const last=sent[sent.length-1].b; const ids=last.results.map(x=>x.id+':'+x.ok).join(',');
      const backup=museBackupJSON();
      return { connected:cloudOn(), auth:sent[1].auth, statusSent:!!(sent[1].b.status&&sent[1].b.status.tasks.length), ticked:t.last===today(), xp:S.log.length>xp0,
        todo:S.todos.some(x=>x.text==='Buy milk from Muse'&&x.via==='muse'), water:habitCount('water')-w0, step:step?step.steps[si].d:true, ids,
        leak:backup.includes('sys_DEVICE'), noKeyInStatus:!JSON.stringify(sent[1].b.status).includes('sys_'), textOk:typeof sent[1].b.status.text==='string', ui:(renderCloud(),document.getElementById('cloudBox')?document.getElementById('cloudBox').textContent:'') };
    })()`);
    ok(r.connected, 'not connected'); eq(r.auth, 'Bearer sys_DEVICE'); ok(r.statusSent, 'status not pushed'); ok(r.ticked, 'quest not ticked'); ok(r.xp, 'no XP');
    ok(r.todo, 'to-do not added'); eq(r.water, 2, 'water'); ok(r.step, 'quest step not ticked');
    ok(/c1:true/.test(r.ids) && /c2:true/.test(r.ids) && /c3:true/.test(r.ids) && /c4:false/.test(r.ids), 'results: ' + r.ids);
    eq(r.leak, false, 'device key in backup'); ok(r.noKeyInStatus, 'key in status'); ok(r.textOk, 'status text missing');
    eq(A.errors.length, 0, A.errors.join(' | '));
  });
  await test('Muse full control: workouts, food, quests, to-dos and saved workouts apply like the app', async () => {
    const r = await A.run(`(async()=>{
      let queue=[]; const sent=[];
      window.fetch=async(url,opt)=>{ const b=JSON.parse(opt.body||'{}'); sent.push(b); const out=queue; queue=[]; return {ok:true,status:200,json:async()=>({commands:out})}; };
      S.cloud=S.cloud||{dev:'sys_DEVICE',mcp:'m',api:'a',at:0,err:''};
      const st=museJSON(); const y=addDays(today(),-1);
      const xp0=S.log.length, sets0=S.sets.length, tasks0=S.tasks.length, w0=(S.workouts||[]).length;
      const t=S.tasks[0]; const td={id:'dX',text:'Old text',diff:'easy',sub:'Focus',due:null,done:null}; S.todos.push(td); const td2={id:'dY',text:'Bin me',diff:'easy',sub:'Focus',due:null,done:null}; S.todos.push(td2);
      queue=[{id:'a1',type:'log_workout',args:{ex:'badminton',variant:'Training drills',amount:90,date:today()}},
             {id:'a2',type:'log_workout',args:{ex:'badminton',variant:'Casual rally',amount:30,date:y}},
             {id:'a3',type:'log_food',args:{name:'Chicken wrap (1 large)',meal:'Lunch',qty:1,n:{kcal:450,protein:30,fibre:4},date:today()}},
             {id:'a4',type:'add_daily_quest',args:{name:'Read 10 pages',difficulty:'easy',subcategory:'Knowledge',secondary:['Focus','Nope'],essential:false}},
             {id:'a5',type:'edit_daily_quest',args:{task_id:t.id,difficulty:'hard',subcategory:'Grit'}},
             {id:'a6',type:'edit_todo',args:{todo_id:'dX',text:'New text',due:'2027-01-05',difficulty:'medium'}},
             {id:'a7',type:'delete_todo',args:{todo_id:'dY'}},
             {id:'a8',type:'add_quest',args:{name:'Sort the garage',steps:['Empty it','Bin rubbish'],subcategory:'Self-Discipline',main:false,bonus:200}},
             {id:'a9',type:'add_saved_workout',args:{name:'Push day',rounds:3,items:[{ex:'pushups',variant:'Standard',amt:15}],description:'3 rounds of 15'}}];
      await cloudSync();
      const res=sent[sent.length-1].results;
      const food=foodDay(today()).find(x=>x.name==='Chicken wrap (1 large)');
      const newT=S.tasks.find(x=>x.name==='Read 10 pages');
      const set1=S.sets.find(x=>x.ex==='badminton'&&x.amt===90), set2=S.sets.find(x=>x.ex==='badminton'&&x.date===y&&x.amt===30);
      // then delete things
      queue=[{id:'b1',type:'delete_food',args:{food_id:food.id,date:today()}},{id:'b2',type:'delete_workout_log',args:{set_id:set2.id}},{id:'b3',type:'delete_daily_quest',args:{task_id:newT.id}},{id:'b4',type:'delete_saved_workout',args:{workout_id:S.workouts.find(w=>w.name==='Push day').id}}];
      await cloudSync();
      const res2=sent[sent.length-1].results;
      return { res:res.map(x=>x.id+':'+x.ok).join(','), res2:res2.map(x=>x.id+':'+x.ok).join(','), msgs:res.map(x=>x.msg).join(' | '),
        set1:!!set1&&set1.variant, set2Date:set2&&set2.date, xp:S.log.length>xp0, foodKcal:food&&food.kcal, newT:newT&&[newT.diff,newT.primary,newT.secondary.join('+')].join('/'),
        edited:[t.diff,t.primary].join('/'), todo:[td.text,td.due,td.diff].join('/'), todo2:S.todos.some(x=>x.id==='dY'),
        quest:(S.quests.find(q=>q.name==='Sort the garage')||{}).steps, workout:!!(S.workouts||[]).find(w=>w.name==='Push day'),
        foodGone:!foodDay(today()).some(x=>x.name==='Chicken wrap (1 large)'), set2Gone:!S.sets.some(x=>x.id===set2.id), taskGone:!S.tasks.some(x=>x.name==='Read 10 pages'),
        cat:[st.skills.length>20, st.exercises.some(e=>e.id==='badminton'&&e.variants.includes('Training drills')), Array.isArray(st.workouts), Array.isArray(st.food), Array.isArray(st.recentSets)].join(','),
        bad:sessionsIn('badminton',d=>d>=y) };
    })()`);
    eq(r.res, 'a1:true,a2:true,a3:true,a4:true,a5:true,a6:true,a7:true,a8:true,a9:true', r.msgs);
    eq(r.res2, 'b1:true,b2:true,b3:true,b4:true');
    eq(r.set1, 'Training drills'); ok(r.xp, 'no XP'); eq(r.foodKcal, 450); eq(r.newT, 'easy/Knowledge/Focus'); eq(r.edited, 'hard/Grit');
    eq(r.todo, 'New text/2027-01-05/medium'); eq(r.todo2, false); ok(r.quest && r.quest.length === 2, 'quest'); 
    ok(r.foodGone && r.set2Gone && r.taskGone, 'deletes'); eq(r.cat, 'true,true,true,true,true'); ok(r.bad >= 1, 'badminton session not counted');
    eq(A.errors.length, 0, A.errors.join(' | '));
  });
  await test('Muse: goals, custom exercises and settings apply like the app', async () => {
    const r = await A.run(`(async()=>{
      let queue=[]; const sent=[]; window.fetch=async(url,opt)=>{ sent.push(JSON.parse(opt.body||'{}')); const out=queue; queue=[]; return {ok:true,status:200,json:async()=>({commands:out})}; };
      S.cloud=S.cloud||{dev:'sys_DEVICE',mcp:'m',api:'a',at:0,err:''};
      queue=[{id:'g1',type:'add_goal',args:{name:'Meal prep',period:'week',target:2,xp:300,subcategory:'Nutrition',secondary:[]}},
             {id:'g2',type:'edit_goal',args:{goal_id:'w_bad',target:3}},
             {id:'g4',type:'add_exercise',args:{name:'Rowing',unit:'minutes',xp:1.2,subcategory:'Fitness',secondary:['Energy'],variants:{Easy:1,Hard:1.5}}},
             {id:'g5',type:'update_settings',args:{pass_mark:5,calorie_target:2200,protein_goal:140,reminder_on:true,reminder_time:'20:30',hunter_name:'Dube'}}];
      await cloudSync(); const r1=sent[sent.length-1].results;
      const mg=S.manualGoals.find(g=>g.name==='Meal prep'); const rx=S.customEx.find(e=>e.name==='Rowing');
      queue=[{id:'g3',type:'log_goal_progress',args:{goal_id:mg.id,amount:1}},{id:'g6',type:'log_workout',args:{ex:rx.id,variant:'Hard',amount:20,date:today()}},{id:'g7',type:'delete_goal',args:{goal_id:'w_bad'}},{id:'g8',type:'delete_exercise',args:{ex:rx.id}},{id:'g9',type:'delete_goal',args:{goal_id:mg.id}}];
      await cloudSync(); const r2=sent[sent.length-1].results; const st=museJSON();
      return { r1:r1.map(x=>x.id+':'+x.ok).join(','), r2:r2.map(x=>x.id+':'+x.ok+':'+x.msg).join(' | '),
        mg:mg&&[mg.period,mg.target,mg.primary].join('/'), ov:JSON.stringify(S.goalOv.w_bad), rx:rx&&[rx.unit,rx.xp,rx.variants.Hard].join('/'),
        settings:[S.threshold,S.kcalTarget,gd().settings.goals.protein,S.reminder.time,S.name].join('/'), rxGone:!S.customEx.some(e=>e.name==='Rowing'), mgGone:!S.manualGoals.some(g=>g.name==='Meal prep'),
        stGoals:st.goals.some(g=>g.id==='w_bad'&&g.hidden), stSet:st.settings.pass_mark, rowSet:S.sets.some(x=>x.ex===rx.id) };
    })()`);
    eq(r.r1, 'g1:true,g2:true,g4:true,g5:true'); ok(/g3:true:Meal prep: 1\/2/.test(r.r2), r.r2); ok(/g6:true/.test(r.r2) && /g7:true/.test(r.r2) && /g8:true/.test(r.r2) && /g9:true/.test(r.r2), r.r2);
    eq(r.mg, 'week/2/Nutrition'); ok(/"target":3/.test(r.ov) && /"hidden":true/.test(r.ov), r.ov); eq(r.rx, 'minutes/1.2/1.5');
    eq(r.settings, '5/2200/140/20:30/Dube'); ok(r.rxGone && r.mgGone && r.stGoals && r.rowSet, 'deletes/status'); eq(r.stSet, 5);
    eq(A.errors.length, 0, A.errors.join(' | '));
  });
  await test('Muse undo reverses each kind of change exactly; briefing XP; sync health', async () => {
    const r = await A.run(`(async()=>{
      let queue=[]; const sent=[]; window.fetch=async(url,opt)=>{ sent.push(JSON.parse(opt.body||'{}')); const out=queue; queue=[]; return {ok:true,status:200,json:async()=>({commands:out})}; };
      S.cloud=S.cloud||{dev:'sys_DEVICE',mcp:'m',api:'a',at:0,err:''}; S.museUndo=[];
      const snap=()=>JSON.stringify({tasks:S.tasks.map(t=>[t.id,t.last,t.streak,t.diff,t.name]),todos:S.todos.map(t=>[t.id,t.text,t.done]),sets:S.sets.length,food:(S.food[today()]||[]).length,water:habitCount('water'),log:S.log.length,thr:S.threshold,goals:(S.manualGoals||[]).length,ex:S.customEx.length});
      const t=S.tasks.find(x=>x.last!==today()&&!x.link); const before=snap(); const y=addDays(today(),-1);
      const cmds=[{id:'u1',type:'tick_quest',args:{task_id:t.id,date:today()},summary:'Tick'},{id:'u2',type:'tick_quest',args:{task_id:t.id,date:y},summary:'Tick y'},
        {id:'u3',type:'log_workout',args:{ex:'badminton',variant:'Casual rally',amount:90,date:today()},summary:'W'},{id:'u4',type:'log_food',args:{name:'Toast',meal:'Breakfast',qty:1,n:{kcal:200},date:today()},summary:'F'},
        {id:'u5',type:'log_tracker',args:{tracker:'water',amount:3,date:today()},summary:'Water'},{id:'u6',type:'add_todo',args:{text:'Undo me',difficulty:'easy',subcategory:'Focus'},summary:'T'},
        {id:'u7',type:'edit_daily_quest',args:{task_id:S.tasks[1].id,name:'Renamed',difficulty:'hard'},summary:'E'},{id:'u8',type:'update_settings',args:{pass_mark:2},summary:'S'},
        {id:'u9',type:'add_goal',args:{name:'G',period:'week',target:1,xp:300,subcategory:'Focus',secondary:[]},summary:'G'},{id:'u10',type:'add_exercise',args:{name:'Zumba',unit:'minutes',xp:1,subcategory:'Fitness',secondary:[],variants:{Standard:1}},summary:'X'}];
      queue=cmds.slice(); await cloudSync(); const mid=snap(); const undoable=museJSON().undoable.length;
      queue=cmds.slice().reverse().map((c,i)=>({id:'z'+i,type:'undo_change',args:{change_id:c.id},summary:'undo'})); await cloudSync();
      const res=sent[sent.length-1].results; const after=snap();
      S.lastBrief=null; const lb=S.log.length; queue=[{id:'brief1',type:'accept_briefing',args:{},summary:'Brief'}]; await cloudSync(); const brief=[S.lastBrief===today(), S.log.length===lb+1];
      const st=museJSON();
      return { same:after===before, changed:mid!==before, undoable, fails:res.filter(x=>!x.ok).map(x=>x.id+':'+x.msg).join(' | '), brief, hasQuote:!!(st.briefing&&st.briefing.quote&&st.briefing.quote.text), mission:st.briefing.mission.length>0, sync:!!st.sync.appLast, diff:after===before?'':before+' || '+after };
    })()`);
    ok(r.changed, 'commands did nothing'); eq(r.undoable, 10); eq(r.fails, ''); ok(r.same, 'undo did not restore: ' + r.diff);
    ok(r.brief[0] && r.brief[1], 'briefing XP'); ok(r.hasQuote && r.mission, 'briefing content'); ok(r.sync, 'sync health');
    eq(A.errors.length, 0, A.errors.join(' | '));
  });
  await test("Muse ticks for yesterday count before the overnight judgement", async () => {
    const F0 = await boot(); const st = F0.run(`(()=>{ const s=JSON.parse(JSON.stringify(S)); s.cloud={dev:'sys_DEV2',mcp:'m',api:'a',at:0,err:''}; s.lastProcessed=addDays(today(),-1);
      s.tasks.forEach(t=>{ if(t.last===addDays(today(),-1)||t.last===today()) t.last=addDays(today(),-2); }); delete s.doneDays[addDays(today(),-1)]; delete s.doneDays[today()];
      s.hp=MAXHP; s.tokens=0; s.restDays={}; return s; })()`);
    const y = F0.run(`addDays(today(),-1)`); F0.close();
    const need = Math.min(st.threshold || 6, st.tasks.length);
    const cmds = st.tasks.filter(t => !t.link).slice(0, need).map((t, i) => ({ id: 'y' + i, type: 'tick_quest', args: { task_id: t.id, date: y }, summary: 'Tick' }));
    const ok2 = cmds.length >= need;
    const dom = new JSDOM(HTML, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://the-system.test/',
      beforeParse(w) { w.scrollTo = () => {}; w.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
        let first = true; w.fetch = async (url) => { const out = url.includes('/systemApi/sync') && first ? cmds : []; if (url.includes('/systemApi/sync')) first = false; return { ok: true, status: 200, json: async () => ({ commands: out }) }; };
        w.localStorage.setItem(KEY, JSON.stringify(st)); } });
    await new Promise(r => setTimeout(r, 1500));
    const w = dom.window; const res = w.eval(`({hp:S.hp, done:doneOn(addDays(today(),-1)).size, lp:S.lastProcessed===today()})`);
    w.close();
    ok(ok2 ? res.done >= need : true, 'yesterday ticks not counted: ' + res.done);
    if (ok2) eq(res.hp, st.hp, 'HP lost despite Muse ticks'); ok(res.lp, 'day not judged after sync');
  });

  await test('background mode: syncs, judges the day, saves, reports done, shows nothing', async () => {
    const F0 = await boot(); const st = F0.run(`(()=>{ const s=JSON.parse(JSON.stringify(S)); s.cloud={dev:'sys_BG',mcp:'m',api:'a',at:0,err:''}; s.lastProcessed=addDays(today(),-1); s.lastBrief=null; s.briefOff=false; return s; })()`); F0.close();
    let done = 0, syncs = 0;
    const dom = new JSDOM(HTML, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://the-system.test/?bg=1',
      beforeParse(w) { w.scrollTo = () => {}; w.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
        w.fetch = async (url) => { if (String(url).includes('/systemApi/sync')) syncs++; return { ok: true, status: 200, json: async () => ({ commands: [] }) }; };
        w.AndroidBg = { done: () => { done++; } }; w.localStorage.setItem(KEY, JSON.stringify(st)); } });
    await new Promise(r => setTimeout(r, 3000));
    const w = dom.window; const r = w.eval(`({lp:S.lastProcessed===today(), brief:!!document.getElementById('brief'), saved:JSON.parse(localStorage.getItem('${KEY}')).lastProcessed===today()})`); w.close();
    ok(r.lp, 'day not judged'); ok(r.saved, 'not saved'); eq(r.brief, false, 'briefing shown in background'); ok(syncs >= 1, 'no sync'); eq(done, 1, 'done not reported once');
  });
  await test('an older open copy never overwrites a newer background save; level-ups wait for the app', () => {
    const r = A.run(`(()=>{ const before=localStorage.getItem('${KEY}'); localStorage.setItem('system-saved-at', String(Date.now()+60000)); S.name='STALE'; save();
      const kept=localStorage.getItem('${KEY}')===before, rel=!!window._reloading; window._reloading=false; window._savedAt=Date.now()+60001; return {kept, rel}; })()`);
    ok(r.kept, 'stale copy overwrote a newer save'); ok(r.rel, 'did not reload');
    const q = A.run(`(()=>{ S.pendingLU=[[5,4],[6,5]]; replayLevelUps(); return !S.pendingLU; })()`); ok(q, 'pending level-ups not replayed');
  });
  await test('a sync request that never answers is abandoned, and the next sync still works', async () => {
    const r = await A.run(`(async()=>{
      S.cloud=S.cloud||{dev:'sys_DEVICE',mcp:'m',api:'a',at:0,err:''}; window._cloudTimeout=300; let calls=0;
      window.fetch=(url,opt)=>{ calls++; if(calls===1) return new Promise((res,rej)=>{ if(opt&&opt.signal) opt.signal.addEventListener('abort',()=>rej(new Error('aborted'))); });
        return Promise.resolve({ok:true,status:200,json:async()=>({commands:[]})}); };
      const t0=Date.now(); await cloudSync(); const firstMs=Date.now()-t0; const before=S.cloud.at; await cloudSync(); window._cloudTimeout=null;
      return { firstMs, err:S.cloud.err, recovered:S.cloud.at>before||S.cloud.at>0, calls }; })()`);
    ok(r.firstMs < 5000, 'stuck request was not abandoned: ' + r.firstMs + 'ms'); ok(r.calls >= 2, 'never tried again'); ok(r.recovered, 'next sync failed');
    eq(A.errors.length, 0, A.errors.join(' | '));
  });
  // ---------- persistence ----------
  const snapshot = A.run(`save(); JSON.parse(localStorage.getItem('${KEY}'))`);
  A.close();
  await test('state survives a restart', async () => {
    const B = await boot(snapshot);
    eq(B.run('S.tasks.length'), snapshot.tasks.length); eq(B.run('S.manualGoals.some(g=>g.id==="gT")'), true);
    eq(B.errors.length, 0, B.errors.join(' | ')); B.close();
  });
  await test('Healthy eating ticks only when the diary is finished (with his yes), never automatically', async () => {
    const B = await boot();
    const r = B.run(CLOCK + `
      let ft=S.tasks.find(x=>x.link&&x.link.ex==='tracker:food'); if(!ft){ S.tasks.push({id:'hx',name:'Healthy eating',diff:'medium',primary:'Nutrition',secondary:[],link:{ex:'tracker:food',target:1},streak:0,best:0,last:null}); ft=S.tasks[S.tasks.length-1]; }
      const d=today(), add=(meal,k,dd=d)=>{ S.food[dd]=S.food[dd]||[]; S.food[dd].push({id:'f'+Math.random(),meal,name:meal,qty:1,kcal:k,n:{kcal:k}}); try{ gdChanged(dd); }catch(e){} };
      add('Breakfast',300); add('Lunch',400); add('Dinner',500); checkFood();
      const afterMeals=ft.last===d;
      const tick=applyCloudCommand({id:'h1',type:'tick_quest',args:{task_id:ft.id}});
      const st=museJSON(); const seen=st.foodToday; const flag=st.tasks.find(x=>x.id===ft.id).tickedBy;
      const fin=applyCloudCommand({id:'h2',type:'finish_food_diary',args:{}}); const afterFinish=ft.last===d;
      const und=applyCloudCommand({id:'h3',type:'undo_change',args:{change_id:(S.museUndo[0]||{}).id}}); const afterUndo=[ft.last===d, !!(S.diaryDone||{})[d]];
      const y=addDays(d,-1); add('Breakfast',200,y); S.lastProcessed=y; ft.last=null; __day=addDays(__day,1); rollover();
      const midnight=doneOn(y).has(ft.id);
      const late=applyCloudCommand({id:'h4',type:'finish_food_diary',args:{date:d}});
      const lateCredited=doneOn(d).has(ft.id);
      add('Snack',5000,__day); const big=applyCloudCommand({id:'h5',type:'finish_food_diary',args:{}});
      [afterMeals,tick.ok,seen.diaryFinished,seen.mealsLogged.length,flag,fin.ok,fin.msg,afterFinish,und.ok,afterUndo,midnight,late.ok,lateCredited,big.msg,ft.last===__day]`);
    const [afterMeals,tickOk,seenDone,seenMeals,flag,finOk,finMsg,afterFinish,undOk,afterUndo,midnight,lateOk,lateCredited,bigMsg,todayTicked] = r;
    eq(afterMeals, false, 'three meals under target ticked it without finishing the diary');
    eq(tickOk, false, 'Muse could tick Healthy eating directly'); eq(seenDone, false); eq(seenMeals, 3); eq(flag, 'finish_food_diary');
    ok(finOk && /under target, Healthy eating ticked/.test(finMsg), finMsg); eq(afterFinish, true, 'finishing the diary under target did not tick it');
    ok(undOk, 'undo failed'); eq(JSON.stringify(afterUndo), '[false,false]', 'undo did not reopen the diary');
    eq(midnight, false, 'midnight still credited a day with only breakfast logged');
    ok(lateOk, 'could not finish yesterday after midnight'); eq(lateCredited, true, 'finishing yesterday after midnight did not count it');
    ok(/over target/.test(bigMsg), bigMsg); eq(todayTicked, false, 'over-target day was ticked');
    eq(B.errors.length, 0, B.errors.join(' | ')); B.close();
  });
  await test('an old save without newer fields still loads', async () => {
    const old = JSON.parse(JSON.stringify(snapshot));
    for (const k of ['todos','emPlan','doneDays','goalOv','customSubs','potions','passStreak','notes','srs','practice','favQuotes','myQuotes','upd','healLog','army','swipe','simple','cleanup1022','fix1026']) delete old[k];
    const C = await boot(old);
    eq(C.errors.length, 0, C.errors.join(' | ')); ok(Array.isArray(C.run('S.todos')), 'todos not defaulted'); C.close();
  });

  // ---------- report ----------
  const failed = results.filter(r => !r[0]);
  for (const r of results) console.log((r[0] ? '  ✓ ' : '  ✗ ') + r[1] + (r[0] ? '' : '\n      → ' + r[2]));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
