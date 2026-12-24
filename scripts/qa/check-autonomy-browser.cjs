/** Real browser coverage for the page-scoped autonomous workbench. Synthetic data only. */
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { makeFixturePage } = require('./ui-browser-fixture.cjs')
const { demoData } = require('./demo-data.cjs')
const { openChrome } = require('./browser-cdp.cjs')
const { CLIENT, qaOutput } = require('./paths.cjs')
const output = qaOutput('autonomy')
const source = fs.readFileSync(CLIENT, 'utf8')
const probe = String.raw`
const checks=[],check=(ok,label)=>{checks.push({ok:Boolean(ok),label});if(!ok)throw Error(label)};
const modal=document.querySelector('[role=dialog]'),find=s=>modal.querySelector(s),button=t=>[...modal.querySelectorAll('button')].find(x=>x.textContent.trim()===t);
const go=async(group,sub)=>{await F.click(find('#bd-tab-'+group));if(sub)await F.click(find('[data-bd-page-target='+sub+']'));await F.wait(60)};
check(!F.requests.some(r=>/\/(autonomy|inbox|journal)$/.test(r.path)),'Inactive pages do not fetch autonomy');
await go('run');await F.waitFor(()=>find('[data-bd-inbox-item]'),'inbox');
check(find('[data-bd-inbox-panel]').textContent.includes('合成观众01'),'Inbox has recipient and concrete message');
check(find('[data-bd-inbox-panel]').textContent.includes('等待重试'),'Retry state is visible');
check(find('[data-bd-inbox-panel]').textContent.includes('需核对'),'Uncertain send remains visible');
await F.click(button('下一页收件'));check(find('[data-bd-inbox-panel]').textContent.includes('合成观众31'),'Inbox cursor loads next page');
await F.click(button('检查新消息'));check(F.requests.some(r=>r.path.endsWith('/autonomy/tick')&&r.body.task==='inbox'),'Inbox action uses the existing task endpoint');
const held=F.deferReply('GET','/inbox');
await F.click(button('上一页收件'));await go('basic');held.release(200,{ok:true,items:[{id:'late',name:'不应渲染的旧响应',content:'old'}],total:1});await F.wait(40);
check(!modal.textContent.includes('不应渲染的旧响应'),'Late inbox response cannot modify another page');
const before=F.requests.length;for(const timer of F.intervals.values())timer.callback();await F.wait(50);
check(!F.requests.slice(before).some(r=>/\/(autonomy|inbox|journal)$/.test(r.path)),'Leaving pages removes extra polling');
await go('learning');await F.waitFor(()=>find('[data-bd-autonomy-panel=learning]'),'learning');
check(find('[data-bd-autonomy-panel=learning]').textContent.includes('新增 2 条'),'Learning extraction progress is visible');
check(modal.textContent.includes('有原文依据'),'Effective memory is labeled');
check(modal.textContent.includes('历史经验'),'Legacy memory does not claim new evidence');
check(find('[data-bd-evidence] a')?.href.includes('BV1234567890'),'Evidence links to the actual video');
const picker=()=>find('[aria-label="学习模型"]');
check(picker()?.value==='fixture/bad'&&picker().closest('[data-bd-autonomy-panel]'),'Learning model is visible before opening the review subpage');
check(find('[data-bd-autonomy-panel=learning]').textContent.includes('HTTP 404'),'Learning diagnostic is visible for the failed route');
await F.change(picker(),'fixture/learning');
check(button('处理学习队列').disabled,'A draft route cannot dispatch');
await F.click(button('保存学习模型'));
await F.waitFor(()=>!button('保存学习模型')&&!picker().disabled,'learning model saved');
check(F.requests.some(r=>r.path.endsWith('/config')&&r.body.learnReviewModelId==='fixture/learning'&&Object.keys(r.body).length===1),'Only the learning model is saved');
check(!F.requests.some(r=>r.body.task==='learning'),'Selecting a model never starts a charged request');
check(!find('[data-bd-autonomy-panel=learning]').textContent.includes('HTTP 404'),'Old route errors do not follow a new selection');
const panel=()=>find('[data-bd-autonomy-panel=learning]');
const task=F.data.fixtures.autonomy.learning;
check(button('仅恢复学习')&&!button('仅恢复学习').disabled&&button('处理学习队列').disabled,'Paused queue offers independent recovery on the learning page');
check(panel().textContent.includes('队列已满')&&panel().textContent.includes('新证据')&&panel().textContent.includes('190')&&!panel().textContent.includes('拒收 0'),'A full queue describes pending work without zero refusals');
check(panel().textContent.includes('2026')&&panel().textContent.includes('16000')&&panel().textContent.includes('16 次'),'Dated history and current learning budget');
check(panel().textContent.includes('不释放')&&button('重新排队停滞项').disabled,'Requeue is distinct from freeing capacity');
check(modal.querySelectorAll('[aria-label="学习模型"]').length===1,'A single learning model picker');
let promptText='';window.confirm=message=>{promptText=message;return false};
const pauses=()=>F.requests.filter(r=>r.path.endsWith('/learning/pause'));
await F.click(button('仅恢复学习'));check(!pauses().length&&promptText.includes('费用')&&promptText.includes('fixture/learning'),'Confirm model costs before resuming');
window.confirm=()=>true;
F.handlers.set('POST /learning/pause',req=>{task.paused=req.body.paused;task.pauseReason=task.paused?'manual':'';return F.reply(200,{ok:true,paused:task.paused,learning:structuredClone(task)})});
const stale=F.deferReply('GET','/autonomy');for (const timer of F.intervals.values()) if(timer.ms===20000)timer.callback();
const old=structuredClone(F.data.fixtures.autonomy);await F.click(button('仅恢复学习'));
check(pauses().length===1&&pauses()[0].body.paused===false&&pauses()[0].body.model==='fixture/learning'&&!F.requests.some(r=>r.path.endsWith('/autonomy/pause')),'Resume only this learning route');
stale.release(200,{ok:true,...old});await F.wait(60);
check(button('暂停学习')&&!button('处理学习队列').disabled,'Old status cannot re-pause learning after confirmation');
check(find('[data-bd-pet-body]').scrollWidth<=find('[data-bd-pet-body]').clientWidth+1,'Learning controls fit the available width');
const nativeTimeout=AbortSignal.timeout,limits=[];AbortSignal.timeout=ms=>{limits.push(ms);return nativeTimeout.call(AbortSignal,ms)};
const heldLearning=F.deferReply('POST','/autonomy/tick');await F.click(button('处理学习队列'));
check(F.requests.some(r=>r.body.task==='learning'&&r.body.model==='fixture/learning'),'Learning action uses the saved model');
check(limits.includes(135000),'Synchronous extraction and review use the longer deadline');
heldLearning.reject(new DOMException('signal timed out','TimeoutError'));await F.wait(70);
check(panel().textContent.includes('超时')&&panel().textContent.includes('重复')&&!panel().textContent.includes('signal timed out'),'A timed-out request prompts verification instead of blind retry');
check(F.requests.filter(r=>r.body.task==='learning').length===1&&limits.includes(15000),'No automatic resubmission and ordinary requests retain short deadlines');
AbortSignal.timeout=nativeTimeout;
F.queueReply('GET','/autonomy',()=>{throw new DOMException('signal timed out','TimeoutError')});await F.click(button('刷新处理状态'));
check(panel().textContent.includes('超时')&&!panel().textContent.includes('signal timed out'),'Refresh timeouts use a localized explanation');
await F.click(button('刷新处理状态'));check(!panel().querySelector('[role=alert]'),'Refresh can recover without resubmission');
task.lastError='学习模型请求超时，请检查网络和模型响应速度。建议刷新状态后再处理。';
for (const timer of F.intervals.values()) if(timer.ms===20000)timer.callback();await F.wait(60);
check(panel().textContent.includes('学习模型请求超时'),'Provider diagnostic is preserved separately from browser wait timeouts');
task.lastError='';
await F.click(button('暂停学习'));check(pauses().length===2&&pauses()[1].body.paused===true&&Object.keys(pauses()[1].body).length===1&&button('处理学习队列').disabled,'Pause only learning again');
await go('learning','stickers');await F.waitFor(()=>find('[data-bd-sticker-item]'),'stickers');
const capacity=find('[aria-label="收集容量"]');check(capacity.max==='150','Gallery capacity is 150');
await F.change(capacity,'150');await F.click(button('保存收集参数'));check(F.requests.some(r=>r.path.endsWith('/config')&&r.body.stickerCapacity===150),'Capacity 150 is actually saved');
await F.change(find('[aria-label="视觉审核模型"]'),'fixture/vision');await F.click(button('保存视觉模型'));
check(F.requests.some(r=>r.body.stickerVisionModelId==='fixture/vision'),'Dedicated visual route is saved');
check(modal.textContent.includes('历史图片 · 待视觉补审'),'Legacy image is never labeled visual-approved');
check(find('[data-bd-autonomy-panel=stickers]').textContent.includes('3 张'),'Legacy review progress is visible');
await go('logs');await F.waitFor(()=>find('[data-bd-journal-paper]'),'journal');
check(find('[data-bd-journal-paper]').textContent.includes('纸片动画'),'Journal displays Markdown reading content');
await F.change(find('[aria-label="手记日期"]'),'2026-12-01');await F.wait(30);
check(F.requests.some(r=>r.path.endsWith('/journal')&&r.search.includes('2026-12-01')),'Selected date controls journal request');
await F.click(button('整理这一天'));check(F.requests.some(r=>r.path.endsWith('/journal/generate')&&r.body.day==='2026-12-01'),'Journal generation binds to the selected day');
F.queueReply('GET','/journal',F.reply(503,{ok:false,error:'合成读取失败'}));await F.click(button('刷新手记'));
check(find('[data-bd-journal-panel] [role=alert]')?.textContent.includes('合成读取失败'),'Journal error remains actionable');
await F.click(button('刷新手记'));check(!find('[data-bd-journal-panel] [role=alert]'),'Manual refresh recovers journal');
check(!F.unknownRequests.length,'All frontend endpoint requests are explicit');
check(find('[data-bd-pet-body]').scrollWidth<=find('[data-bd-pet-body]').clientWidth+1,'No horizontal overflow');
F.root.unmount();await F.wait(25);check(F.intervals.size===0,'Unmount cleans every poll');
F.finish({ok:true,checks,unknownRequests:F.unknownRequests});
`
function data() {
  const result = demoData()
  result.status.config = { ...result.status.config, inboxAutoReply: true, learningAutoCollect: true, journalEnabled: true, stickerAutoReview: true }
  result.status.models = [{ id: 'fixture/bad', label: '初始线路' }, { id: 'fixture/learning', label: '新学习模型' }]
  result.status.config.learnReviewModelId = 'fixture/bad'
  result.fixtures.autonomy = { inbox: { pending: 5, attention: 1, counts: { sent: 28 } },
    learning: { model: 'fixture/bad', blocked: true, lastError: '模型不存在（HTTP 404）', queued: 3, completed: 11, stalled: 1, lastResult: { added: 2, merged: 1 }, lastReviewResult: { approved: 2, rejected: 1 } },
    stickerReview: { pending: 3, running: false } }
  Object.assign(result.fixtures.autonomy.learning, { paused:true, pauseReason:'initial', full:true, queued:200, stalled:10, ready:190,
    dailyLimit:16000, dailyCallsLimit:16, todayBudget:{calls:1,reservedTokens:1400},lastResult:{added:2,merged:1,at:Date.parse('2026-12-23T08:00:00Z')} })
  result.fixtures.inbox = { items: Array.from({ length: 31 }, (_, i) => ({ id: 'message-'+i, source: ['dm','video','opus'][i%3], name: '合成观众'+String(i+1).padStart(2,'0'),
    content: '这段纸片动画很细腻，你怎么看？', state: i===1?'retry_wait':i===2?'needs_attention':'ready', reason: i===1?'已记录重试时间':i===2?'需要核对发送结果':'' })) }
  result.fixtures.journal = { day: '2026-12-02', exists: true, evidenceCount: 2, reflectionCount: 1, finalizedRevision: -1,
    text: '# 纸片动画的一点耐心\n\n今天读到逐格移动的办法，突然理解了小动作怎样变成一段流动。\n\n## [纸片动画](https://www.bilibili.com/video/BV1234567890)\n\n想再看看不同材质的变化。' }
  result.fixtures.learn.items[2] = { ...result.fixtures.learn.items[2], effectiveness: 'evidence-linked', when: '讨论纸片动画', evidence: [{ bvid: 'BV1234567890', quote: '每移动一次纸片就拍摄一张照片', seconds: 12 }] }
  result.fixtures.learn.items[3] = { ...result.fixtures.learn.items[3], effectiveness: 'legacy-needs-context' }
  result.fixtures.stickers.stickers[6].needsVisualReview = true
  return result
}
async function main() {
  const browser = await openChrome({ output }), results=[]
  try {
    for (const [name,width,height] of [['desktop',1280,900],['mobile',390,844]]) {
      const file=path.join(output,name+'.html')
      fs.writeFileSync(file,makeFixturePage({ clientSource:source,...data(),tab:'basic',probe }))
      await browser.size(width,height);await browser.navigate(file)
      await browser.until("document.title==='fixture done'",name+' autonomy',450)
      const result=await browser.driver.evaluate('JSON.parse(document.getElementById("fixture-result").textContent)')
      assert.deepEqual(result.errors,[],JSON.stringify(result));assert.equal(result.ok,true,JSON.stringify(result));results.push({name,...result})
      console.log('PASS '+name+': '+result.checks.length+' autonomy, evidence, journal, gallery and lifecycle checks')
    }
    for(const [name,width,height] of [['learning-paused',1280,900],['learning-mobile',390,844]]){
      const snapshot=data();const model='fixture/learning';snapshot.status.config.learnReviewModelId=model;
      snapshot.status.models=[{id:model,label:'示例学习模型'}];snapshot.status.health={paused:true,learning:{paused:true,full:true,queued:200,stalled:10},storage:{level:'ok'},platform:{read:true,write:true}};
      Object.assign(snapshot.fixtures.autonomy.learning,{model,selectedModel:model,lastError:'',blocked:false});
      const preview=path.join(output,name+'.html');fs.writeFileSync(preview,makeFixturePage({clientSource:source,...snapshot,tab:'learning'}));
      await browser.size(width,height);await browser.navigate(preview);await browser.until("document.title==='fixture done'",name+' preview');
      await browser.driver.evaluate('new Promise(resolve=>setTimeout(resolve,300))');await browser.screenshot(path.join(output,name+'.png'))
    }
    const file=path.join(output,'preview.html')
    fs.writeFileSync(file,makeFixturePage({clientSource:source,...data(),tab:'logs'}))
    await browser.size(1280,900);await browser.navigate(file);await browser.until("document.querySelector('[data-bd-journal-paper]')",'journal preview')
    await browser.driver.evaluate('new Promise(resolve=>setTimeout(resolve,600))')
    await browser.screenshot(path.join(output,'journal-preview.png'))
    fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(results,null,2))
  } finally { await browser.close() }
}
main().catch(error=>{console.error(error);process.exitCode=1})
