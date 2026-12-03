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
await F.click(button('处理学习队列'));check(F.requests.some(r=>r.body.task==='learning'),'Learning action is independently callable');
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
  result.fixtures.autonomy = { inbox: { pending: 5, attention: 1, counts: { sent: 28 } },
    learning: { queued: 3, completed: 11, stalled: 1, lastResult: { added: 2, merged: 1 }, lastReviewResult: { approved: 2, rejected: 1 } },
    stickerReview: { pending: 3, running: false } }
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
      await browser.until("document.title==='fixture done'",name+' autonomy',350)
      const result=await browser.driver.evaluate('JSON.parse(document.getElementById("fixture-result").textContent)')
      assert.deepEqual(result.errors,[],JSON.stringify(result));assert.equal(result.ok,true,JSON.stringify(result));results.push({name,...result})
      console.log('PASS '+name+': '+result.checks.length+' autonomy, evidence, journal, gallery and lifecycle checks')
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
