/** Real React + isolated Chrome menu regression: structure, geometry and delayed previews. */
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { makeFixturePage } = require('./ui-browser-fixture.cjs')
const { openChrome } = require('./browser-cdp.cjs')
const { CLIENT, qaOutput } = require('./paths.cjs')
const SOURCE = fs.readFileSync(CLIENT, 'utf8')
const OUTPUT = qaOutput('menu')
const status = {
  ok: true, loggedIn: true, venvReady: true, petShow: true, bgBusy: false, rev: 'fixture-1',
  config: { perDay: 5, sessionModelId: 'fixture/session', sessionTokenBudget: 120000, sessionMaxRounds: 64, backgroundModelId: 'fixture/background', backgroundTokenBudget: 60000, backgroundMinutes: 45, totalTokenBudget: 0, autoComment: false, stickerAutoCollect: false, stickerAutoSend: false },
  feiyu: { active: true, tokens: { thisRun: 1234, budget: 120000 } },
  activity: [{ text: '读完字幕，挑了一条讲本地模型的片子。' }, { text: '记下一种说具体感受的口气。' }],
}
const cases = [
  { name: 'bottom-right', width: 1280, height: 800, position: { x: 'right', y: 'bottom' } },
  { name: 'top-left', width: 1280, height: 800, position: { x: 6, y: 6 } },
  { name: 'top-right', width: 1280, height: 800, position: { x: 'right', y: 6 } },
  { name: 'short-bottom', width: 1000, height: 460, position: { x: 'right', y: 'bottom' } },
  { name: 'short-top', width: 1000, height: 460, position: { x: 6, y: 6 } },
  { name: 'narrow-bottom', width: 390, height: 760, position: { x: 'right', y: 'bottom' } },
  { name: 'narrow-short', width: 390, height: 480, position: { x: 6, y: 6 } },
  { name: 'split-top', width: 320, height: 640, position: { x: 6, y: 6 } },
  { name: 'split-centre', width: 320, height: 640, position: { x: 98, y: 260 } },
]
fs.mkdirSync(OUTPUT, { recursive: true })
let browser
;(async () => {
  browser = await openChrome({ output: OUTPUT })
  const records = []
  let probeChecks = 0 /* P3-41：实测计数（探针里 check 实跑次数），替代写死的总数 */
  for (const scenario of cases) {
    const file = path.join(OUTPUT, scenario.name + '.html')
    fs.writeFileSync(file, makeFixturePage({ clientSource: SOURCE, status, target: 'root', position: scenario.position }))
    await browser.size(scenario.width, scenario.height)
    await browser.driver.send('Emulation.setEmulatedMedia', { features: [{name:'prefers-color-scheme', value:scenario.name.includes('top')?'dark':'light'}] })
    await browser.navigate(file)
    await browser.until(`window.__fixture&&document.querySelector('[data-bd-pet-fish]')`, scenario.name + ' pet')
    const metrics = await browser.driver.evaluate(`(async()=>{
      const F=window.__fixture;await F.ready;
      const issues=[];let ran=0;const check=(v,label)=>{ran++;if(!v)issues.push(label)},pet=()=>document.querySelector('[data-bd-pet]'),fish=()=>document.querySelector('[data-bd-pet-fish]'),menu=()=>document.querySelector('[data-bd-menu]'),preview=()=>document.querySelector('[data-bd-preview]');
      const context=()=>fish().dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
      check(!document.querySelector('[data-bd-pet-toast]')?.textContent.includes('称号升级'),'Initial status does not invent a title upgrade');
      context();await F.waitFor(menu,'open menu');await F.wait(320); /* >.22s 弹出动画：等它落定再量几何，否则量在过冲半路上，结果看运气 */
      check(document.querySelectorAll('[data-bd-pet]').length===1,'One pet');
      check(pet().contains(menu()),'Menu inside pet positioning box');
      check(pet().contains(document.querySelector('[data-bd-pet-toast]')),'Toast inside pet');
      check(/^\\d+px$/.test(pet().style.left)&&/^\\d+px$/.test(pet().style.top),'Position on pet');
      const keys=[...menu().querySelectorAll('[data-bd-menu-key]')].map(e=>e.dataset.bdMenuKey);
      check(JSON.stringify(keys)===JSON.stringify(['session','background','logs','status','settings','hide']),'Six ordered menu keys');
      const icons=[...menu().querySelectorAll('[data-bd-menu-key] svg')];check(icons.length===6&&icons.every(s=>s.getAttribute('fill')==='none'),'Six outline icons');
      check(menu().querySelector('[data-bd-menu-token]')?.textContent.includes('1,234'),'Current token footer');
      const mrect=F.rect(menu());check(F.inView(mrect),'Menu in viewport');
      const before=menu().scrollTop;menu().scrollTop=9999;check(menu().scrollHeight<=menu().clientHeight||menu().scrollTop>before,'Long menu scrolls');menu().scrollTop=0;
      const requests=F.requests.length,previews=[];
      for(const key of keys){
        const button=menu().querySelector('[data-bd-menu-key='+key+']');button.scrollIntoView({block:'nearest'});F.enter(button);
        await F.wait(75);check(!preview(),key+' waits before opening');await F.wait(150);
        await F.waitFor(()=>preview()?.dataset.bdPreview===key,key+' preview');await F.wait(25);
        const p=preview(),r=F.rect(p),mr=F.rect(menu()),overlap=Math.max(0,Math.min(r.right,mr.right)-Math.max(r.x,mr.x))*Math.max(0,Math.min(r.bottom,mr.bottom)-Math.max(r.y,mr.y));
        check(document.querySelectorAll('[data-bd-preview]').length===1,key+' one preview');check(F.inView(r),key+' preview in viewport');check(overlap<1,key+' preview does not cover menu');
        check(button.getAttribute('aria-describedby')===p.id&&p.getAttribute('role')==='note',key+' described preview');
        check(p.textContent.trim().length>30,key+' content present');
        F.leave(button,p);F.enter(p);await F.wait(150);check(preview()===p,key+' moving into preview keeps open');
        F.leave(p);await F.wait(55);check(Boolean(preview()),key+' close grace');await F.wait(110);check(!preview(),key+' closes after leave');
        previews.push({key,rect:r,menuRect:mr,overlap});
      }
      check(F.requests.length===requests,'Hover performs no network requests');
      const guide=menu().querySelector('[data-bd-menu-guide]'),summary=guide.querySelector('summary');
      check(!guide.open,'Guide closed initially');await F.click(summary);await F.wait(70);
      check(guide.open&&F.inView(F.rect(menu()))&&F.inView(F.rect(summary)),'Guide opens in viewport with heading visible');
      check(menu().scrollWidth<=menu().clientWidth+1&&guide.querySelector('ul').scrollHeight<=guide.querySelector('ul').clientHeight+1,'Guide has one vertical scroll area and no horizontal overflow');
      const lum=css=>css.match(/[0-9.]+/g).slice(0,3).map(v=>v/255).reduce((y,c,i)=>y+[.2126,.7152,.0722][i]*(c<=.04045?c/12.92:((c+.055)/1.055)**2.4),0);
      for(const selector of ['summary','li','li b']){
        const item=guide.querySelector(selector),fg=lum(getComputedStyle(item).color);let surface=item;
        while(surface&&getComputedStyle(surface).backgroundColor==='rgba(0, 0, 0, 0)')surface=surface.parentElement;
        const bg=lum(getComputedStyle(surface).backgroundColor),ratio=(Math.max(bg,fg)+.05)/(Math.min(bg,fg)+.05);
        check(ratio>=4.5,'Guide contrast ratio '+selector+' '+ratio.toFixed(2));
        check(parseFloat(getComputedStyle(item).fontSize)>=13,'Guide font size '+selector);
      }
      menu().scrollTop=menu().scrollHeight;check(F.inView(F.rect(guide.querySelector('li:last-child'))),'Guide can reach the last item');
      await F.click(summary);menu().scrollTop=0;check(F.requests.length===requests,'Reading the guide performs no network requests');
      await F.click(menu().querySelector('[data-bd-menu-key=status]'));await F.wait(320);
      check(F.inView(F.rect(document.querySelector('[data-bd-pet-card]'))),'Status card stays in viewport');
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await F.wait(40);
      context();await F.waitFor(menu,'menu after status');await F.wait(320);
      const settings=menu().querySelector('[data-bd-menu-key=settings]');settings.blur();settings.focus();await F.wait(230);check(preview()?.dataset.bdPreview==='settings','Keyboard focus opens preview (active='+document.activeElement?.dataset.bdMenuKey+', preview='+preview()?.dataset.bdPreview+')');settings.blur();await F.wait(165);check(!preview(),'Keyboard blur closes preview');
      F.enter(settings);await F.wait(40);context();await F.wait(230);check(!menu()&&!preview(),'Closing menu cancels pending preview timer');
      context();await F.waitFor(menu,'reopen menu');context();await F.wait(40);check(!menu(),'Right click toggles closed');
      check(F.errors.length===0,'No runtime errors');return {issues,checks:ran,viewport:[innerWidth,innerHeight],menu:mrect,previews,requests:F.requests,errors:F.errors};
    })()`)
    assert.deepEqual(metrics.issues, [], scenario.name + ': menu and previews')
    probeChecks += Number(metrics.checks) || 0
    await browser.driver.evaluate(`document.querySelector('[data-bd-pet-fish]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))`)
    await browser.until(`document.querySelector('[data-bd-menu-key=settings]')`, 'screenshot menu')
    await browser.driver.evaluate(`window.__fixture.enter(document.querySelector('[data-bd-menu-key=settings]'))`)
    await browser.until(`document.querySelector('[data-bd-preview=settings]')`, 'screenshot preview')
    await browser.driver.evaluate('new Promise(r=>setTimeout(r,240))') /* 等入场动画（160ms）落定，别拍成半透明 */
    await browser.screenshot(path.join(OUTPUT, scenario.name + '.png'))
    if (scenario.name==='narrow-bottom'||scenario.name==='bottom-right') {
      await browser.driver.evaluate(`(async()=>{const F=window.__fixture,button=document.querySelector('[data-bd-menu-key=settings]');F.leave(button);await F.wait(180);await F.click(document.querySelector('[data-bd-menu-guide] summary'));await F.wait(120)})()`)
      await browser.screenshot(path.join(OUTPUT, 'guide-' + scenario.name + '.png'))
    }
    records.push({ name: scenario.name, ...metrics })
    console.log('PASS ' + scenario.name + ': menu ' + JSON.stringify(metrics.menu) + ', six previews within viewport, no hover requests')
  }
  // Check the actual action dispatchers after the hover geometry matrix.
  const actionFile = path.join(OUTPUT, 'actions.html')
  fs.writeFileSync(actionFile, makeFixturePage({ clientSource: SOURCE, status, target: 'root' }))
  await browser.size(1280, 900); await browser.navigate(actionFile)
  await browser.until(`window.__fixture&&document.querySelector('[data-bd-pet-fish]')`, 'action pet')
  const actions = await browser.driver.evaluate(`(async()=>{
    const F=window.__fixture;await F.ready;const issues=[];let ran=0;const check=(v,label)=>{ran++;if(!v)issues.push(label)},menu=()=>document.querySelector('[data-bd-menu]'),preview=()=>document.querySelector('[data-bd-preview]'),context=()=>document.querySelector('[data-bd-pet-fish]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
    for(const [key,selector] of [['background','[data-bd-settings-page=background]'],['status','[data-bd-pet-card]'],['logs','[data-bd-settings-page=logs]'],['settings','[data-bd-settings-page=run]']]){
      context();await F.waitFor(menu,key+' menu');const button=menu().querySelector('[data-bd-menu-key='+key+']');F.enter(button);await F.wait(35);await F.click(button);await F.waitFor(()=>document.querySelector(selector),key+' action');await F.wait(240);check(!menu()&&!preview(),key+' action removes menu and cancels hover');
      if(key==='background'){check(document.querySelectorAll('[aria-label="运行模型"]').length===1,'Background menu opens the sole run-model editor');check(document.querySelector('[data-bd-run-resources] summary').textContent.includes('60,000 token'),'Background resource summary preserves the saved exact budget');check(!document.querySelector('[data-bd-pet-card][data-wide]'),'Legacy alternate background editor is removed');}
      window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await F.wait(35);
    }
    context();await F.waitFor(menu,'hide menu');await F.click(menu().querySelector('[data-bd-menu-key=hide]'));await F.waitFor(()=>document.querySelector('[data-bd-pet-dot]'),'hide dot');check(!preview(),'Hide clears preview');await F.click(document.querySelector('[data-bd-pet-dot]'));await F.waitFor(()=>document.querySelector('[data-bd-pet-fish]'),'show pet');
    context();await F.waitFor(menu,'unmount menu');F.enter(menu().querySelector('[data-bd-menu-key=session]'));F.root.unmount();await F.wait(250);check(!preview()&&!document.querySelector('[data-bd-pet]'),'Unmount cancels pending preview');check(F.errors.length===0,'No action runtime errors');return {issues,checks:ran,requests:F.requests,errors:F.errors};
  })()`)
  assert.deepEqual(actions.issues, [], 'Menu actions and cleanup')
  probeChecks += Number(actions.checks) || 0
  fs.writeFileSync(path.join(OUTPUT, 'results.json'), JSON.stringify({ fixtureOnly: true, records, actions, checks: probeChecks }, null, 2))
  /* P3-41：总数实测（两个探针 check 的实跑次数之和），不再写死 —— 加减检查项时数字不再漂移 */
  console.log('PASS ' + probeChecks + ' checks (measured): delayed previews, keyboard focus, grace period, geometry, actions, hide/restore and cleanup; isolated fixture only.')
})().catch((error) => { console.error(error.stack); process.exitCode = 1 }).finally(() => browser?.close())
