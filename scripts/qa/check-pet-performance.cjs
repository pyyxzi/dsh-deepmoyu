/** Real React performance regression checks with synthetic status and session APIs only. */
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { makeFixturePage } = require('./ui-browser-fixture.cjs')
const { openChrome } = require('./browser-cdp.cjs')
const { CLIENT, qaOutput } = require('./paths.cjs')
const output = qaOutput('pet-performance')
const clientSource = fs.readFileSync(CLIENT, 'utf8')
const status = { ok: true, rev: 'r0', loggedIn: true, petShow: true, config: {}, feiyu: { active: false },
  companion: { reducedMotion: true, silenced: false, notificationLevel: 'normal' } }
const probes = [
  { name: 'poll-lifecycle', code: String.raw`
    let checks=0;const check=(yes,label)=>{if(!yes)throw Error(label);checks++};
    const count=()=>F.requests.filter(r=>r.path.endsWith('/status')).length;
    let poll=[...F.intervals.values()].find(t=>t.ms===30000);
    check(Boolean(poll)&&![...F.intervals.values()].some(t=>t.ms===5000),'Idle pet must poll only every 30 seconds');
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    const before=count();await poll.callback();check(count()===before,'Hidden window must not poll');
    Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));
    await F.waitFor(()=>count()===before+1,'visible refresh');
    document.querySelector('[data-bd-pet-fish]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    await F.waitFor(()=>[...F.intervals.values()].some(t=>t.ms===5000),'open panel live interval');
    check(![...F.intervals.values()].some(t=>t.ms===30000),'Open panel must replace, not add a second interval');
    window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    await F.waitFor(()=>[...F.intervals.values()].some(t=>t.ms===30000),'return to idle interval');
    poll=[...F.intervals.values()].find(t=>t.ms===30000);
    let signal;const originalFetch=window.fetch;window.fetch=(url,init)=>{signal=init.signal;return originalFetch(url,init)};
    const hold=F.deferReply('GET','/status'),pending=poll.callback();await F.wait(25);
    const inFlight=count();await poll.callback();check(count()===inFlight,'Idle poll remains single-flight');
    F.root.unmount();check(signal.aborted,'Unmount must abort the request');
    check(F.intervals.size===0,'Unmount must clear the status timer');
    hold.release(200,{...F.data.status,rev:'late',petShow:false});await pending;
    document.dispatchEvent(new Event('visibilitychange'));await F.wait(30);
    check(count()===inFlight,'Unmount must remove visibility refresh and suppress old responses');
    F.finish({ok:true,checks});` },
  { name: 'slow-navigation', code: String.raw`
    let checks=0;const check=(yes,label)=>{if(!yes)throw Error(label);checks++};
    let releaseNavigation;const navigation=new Promise(resolve=>{releaseNavigation=resolve});
    const originalGet=ctx.get;ctx.get=name=>{const value=originalGet(name);return name==='uiWorkspace'?{...value,openSession:()=>navigation}:value};
    const create=F.deferReply('POST','/pet/session-new'),start=F.deferReply('POST','/pet/start');
    const launch=()=>document.querySelector('[data-bd-pet-fish]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true}));
    launch();launch();await F.wait(30);
    check(F.requests.filter(r=>r.path.endsWith('/pet/session-new')).length===1,'Rapid double click must create one session');
    check(document.querySelector('[data-bd-pet-toast]').textContent.includes('正在开会话'),'Waiting for server must show immediate progress');
    check(!F.requests.some(r=>r.path.endsWith('/pet/start')),'Start must wait for successful permission inheritance');
    create.release(200,{ok:true,sessionId:'slow-navigation-session'});
    await F.waitFor(()=>F.requests.some(r=>r.path.endsWith('/pet/start')),'start before slow navigation');
    check(F.requests.filter(r=>r.path.endsWith('/pet/start')).length===1,'Slow UI navigation cannot delay or duplicate the authorized start');
    start.release(200,{ok:true});await F.waitFor(()=>document.querySelector('[data-bd-pet-toast]').textContent.includes('会话任务已启动'),'start receipt');
    releaseNavigation();await F.wait(30);F.root.unmount();
    F.finish({ok:true,checks});` },
  { name: 'drag-frames', code: String.raw`
    let checks=0;const check=(yes,label)=>{if(!yes)throw Error(label);checks++};
    const frames=new Map();let seq=0;window.requestAnimationFrame=fn=>{const id=++seq;frames.set(id,fn);return id};window.cancelAnimationFrame=id=>frames.delete(id);
    const fish=document.querySelector('[data-bd-pet-fish]');
    fish.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'mouse',button:0,clientX:100,clientY:500}));
    for(let i=1;i<=120;i++)fish.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerType:'mouse',clientX:100+i,clientY:510}));
    check(frames.size===1&&seq===1,'120 pointer moves must coalesce to one animation frame');
    fish.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerType:'mouse',clientX:220,clientY:510}));await F.wait(30);
    check(frames.size===0,'Drag completion must cancel its pending frame');
    const saved=JSON.parse(localStorage.getItem('dafeiyu.pet.pos'));
    check(saved.x===220&&saved.y===510,'Drag completion must persist the final pointer position');
    const pet=document.querySelector('[data-bd-pet]');check(pet.style.left==='220px'&&pet.style.top==='510px','Displayed final position must match saved position');
    F.root.unmount();F.finish({ok:true,checks});` },
  { name: 'local-animation', animated: true, code: String.raw`
    let checks=0;const check=(yes,label)=>{if(!yes)throw Error(label);checks++};
    const parentRenders=()=>F.creations.filter(row=>row.type==='PetFish').length;
    const before=parentRenders();await F.waitFor(()=>document.querySelector('[data-bd-pet-bubble]'),'first local bubbles',4000);
    check(parentRenders()===before,'Bubbles must not re-render the parent pet/workbench');
    Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));await F.wait(30);
    check(!document.querySelector('[data-bd-pet-bubble]'),'Hidden window must clear animated bubbles');
    F.root.unmount();F.finish({ok:true,checks});` },
]
async function main() {
  fs.mkdirSync(output, { recursive: true })
  const browser = await openChrome({ output, width: 1280, height: 900 })
  try {
    for (const row of probes) {
      const file = path.join(output, row.name + '.html')
      const data = structuredClone(status)
      if (row.animated) data.companion.reducedMotion = false
      fs.writeFileSync(file, makeFixturePage({ clientSource, status: data, target: 'root', position: { x: 100, y: 500 }, probe: row.code }))
      await browser.navigate(file); await browser.until("document.title==='fixture done'", row.name, 400)
      const result = await browser.driver.evaluate('JSON.parse(document.getElementById("fixture-result").textContent)')
      assert.deepEqual(result.errors, [], JSON.stringify({ name: row.name, result })); assert.equal(result.ok, true)
      console.log('PASS ' + row.name + ': ' + result.checks + ' browser checks')
    }
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
