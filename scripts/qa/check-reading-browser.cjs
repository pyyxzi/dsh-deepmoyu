/** Isolated React/Chrome test of local reading, permissions and worker controls. */
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { makeFixturePage } = require('./ui-browser-fixture.cjs')
const { demoData } = require('./demo-data.cjs')
const { openChrome } = require('./browser-cdp.cjs')
const { CLIENT, qaOutput } = require('./paths.cjs')
const output = qaOutput('reading')
const source = fs.readFileSync(CLIENT, 'utf8')
const probe = String.raw`
const checks=[],check=(ok,label)=>{checks.push({ok:Boolean(ok),label});if(!ok)throw Error(label)}
const find=s=>document.querySelector(s), desk=find('[data-bd-health]'), body=find('[data-bd-pet-body]')
const btn=(t,base=document)=>[...base.querySelectorAll('button')].find(x=>x.textContent.trim()===t)
const field=t=>find('[aria-label="'+t+'"]')
const noOverflow=()=>body.scrollWidth<=body.clientWidth+1
const input=(label,value)=>F.change(field(label),value)
check(desk && noOverflow(),'Health summary fits')
const openReader=async()=>{
  await F.click(find('#bd-tab-learning'));await F.click(find('[data-bd-page-target=reading]'))
  check(find('[data-bd-reader]')&&noOverflow()&&!find('[data-bd-health]'),'Local reading available as a secondary view')
}
check(!find('[data-bd-reader]')&&!find('[data-bd-local-feedback]')&&!find('[data-bd-sea]'),'Run view keeps the original launch layout')
check(!find('[data-bd-task-details]').open&&!find('[data-bd-inbox-panel]'),'Independent jobs start collapsed')
if(DATA.status.health.platform.read){
  const starts=[...document.querySelectorAll('[data-bd-launch-action]')]
  check(starts.length===2&&starts.every(node=>F.inView(F.rect(node))),'Both authorized launch actions are above the fold')
  check(starts.every(node=>F.rect(node).bottom<=F.rect(desk).y),'Launch actions precede independent work')
  check(!find('[data-bd-task-alert]')||DATA.status.health.storage.level==='critical'||DATA.statusFailures>=3,'Healthy status stays compact')
} else check(!find('[data-bd-launch-action]'),'Unused platform launches are hidden on local builds')
check(!F.requests.some(row=>/\/(autonomy|inbox)$/.test(row.path)),'Idle desk does not fetch inbox')
if (DATA.status.health.storage.level==='critical') {
  check(desk.textContent.includes('磁盘空间不足'),'Disk protection takes precedence')
  check(find('[data-bd-launch-action]').disabled,'Disk protection blocks starting jobs')
  await openReader()
  await input('我的想法','只读');check(btn('保存留题').disabled&&btn('预览分享卡').disabled,'Read-only mode blocks new storage')
} else if (DATA.statusFailures>=3) {
  check(desk.textContent.includes('连接中断')&&find('[data-bd-pause-workers]').disabled,'Stale state cannot change jobs')
} else if (DATA.status.sendReview.unknown) {
  check(desk.textContent.includes('待核对'),'Unknown submission precedes other notices')
  await F.click(btn('核对记录',desk));const panel=find('[data-bd-send-review]')
  check(btn('结果待核对',panel).getAttribute('aria-pressed')==='true','Directly filters unknown outcomes')
  check(panel.textContent.includes('待核对样例')&&!panel.textContent.includes('待审核样例'),'Unknown filter excludes pending items')
  await F.click(btn('待审核',panel));check(btn('批准并发送',panel).disabled,'No unauthorized resubmission')
} else {
  await openReader()
  const reader=find('[data-bd-reader]'),quote=()=>find('[data-bd-quote] blockquote').textContent
  const before=F.requests.length, stored=()=>Object.keys(localStorage).filter(k=>k.startsWith('deepmoyu:reading:v1:'))
  check(quote().includes('石尖'),'Original local sample')
  await F.click(btn('换材料',reader));await input('共读材料','不应保存的段落。\n仅此一句 <img src=x>。接下来是第三句。')
  await F.click(btn('开始摘录',reader));await F.click(btn('下一句',reader))
  check(quote()==='仅此一句 <img src=x>。'&&!find('[data-bd-quote] img'),'Selected line is text and no HTML is injected')
  window.confirm=()=>false;await F.click(btn('听听鲸鱼怎么想'));check(F.requests.length===before,'No model call without consent')
  await input('我的想法','我的分享文字');await input('想追问的问题','不应导出的问题')
  await F.click(btn('保存留题',reader));check(stored().length===1&&!localStorage.getItem(stored()[0]).includes('不应保存的段落'),'Only chosen excerpt saved')
  await F.click(btn('撤销留题',reader));check(!stored().length,'Undo removes chosen note')
  await F.click(btn('保存留题',reader));await F.click(btn('回看',reader));check(reader.textContent.includes('不应导出的问题'),'Review includes question')
  const printed=[],paint=CanvasRenderingContext2D.prototype.fillText
  CanvasRenderingContext2D.prototype.fillText=function(...args){printed.push(args[0]);return paint.apply(this,args)}
  await F.click(btn('预览分享卡',reader));check(printed.includes('我的分享文字')&&!printed.join('').includes('仅此一句')&&!printed.join('').includes('不应导出'),'Share preview excludes source and questions')
  check(find('[data-bd-reading-card] a').href.startsWith('data:image/png;')&&noOverflow(),'Local PNG fits')
  window.confirm=()=>true;await F.click(btn('移除留题',reader));check(stored().length===0&&!find('[data-bd-reading-card]'),'Explicit deletion')
  check(F.requests.length===before,'No requests caused by reader actions')
  await F.click(btn('摘录',reader)||btn('共读',reader)||reader.querySelector('[data-bd-segments] button'))
  F.queueReply('POST','/reading/ask',F.reply(200,{ok:true,answer:'合成鲸鱼回答',tokens:12}))
  await F.click(btn('听听鲸鱼怎么想'));check(reader.textContent.includes('合成鲸鱼回答') && reader.textContent.includes('12 token'),'Opt-in model reply and usage')
  check(!JSON.stringify(F.requests.at(-1).body).includes('我的分享文字'),'Personal note not shared with model')
  await F.click(btn('下一句',reader));check(!reader.textContent.includes('合成鲸鱼回答'),'Reply clears on source change')
  const localBefore = F.requests.length
  await F.click(btn('固定这句对照',reader));check(find('[data-bd-source-pair]')&&noOverflow(),'Two passages fit')
  check(find('[data-bd-source-pair]').textContent.includes('接下来是第三句。'),'Current quote pinned with source')
  await F.click(btn('结束对照',reader));check(!find('[data-bd-source-pair]'),'Pinned source can be dismissed')
  const oldKey='deepmoyu:reading:v1:fixture-older'
  localStorage.setItem(oldKey,JSON.stringify({at:Date.now()-3*86400000,quote:'旧观察只留在本机。',line:3,note:'私密看法',question:'明天的潮位怎样？'}))
  await F.click(btn('回看',reader));await F.click(btn('带着问题读新材料',reader))
  check(reader.textContent.includes('接着')&&reader.textContent.includes('明天的潮位怎样？'),'Older note leads to new material')
  await input('共读材料','第一句无关。潮位受引力影响。接下来是明天的潮位。')
  await F.click(btn('开始摘录',reader))
  const pair=find('[data-bd-source-pair]')
  check(pair.textContent.includes('旧观察')&&pair.textContent.includes('接下来是明天的潮位')&&field('想追问的问题').value==='明天的潮位怎样？'&&noOverflow(),'Strongest overlap and older citation shown')
  check(reader.textContent.includes('连续两个字')&&reader.textContent.includes('摘录 3'),'Reason and source location visible')
  await F.click(btn('这句没回答，换条线索',reader));check(pair.textContent.includes('潮位受引力影响。'),'Try another traceable source')
  await input('想追问的问题','折射率测试XYZ');await F.click(btn('这句没回答，换条线索',reader));check(reader.textContent.includes('没有相同的连续两个字'),'No result reported honestly')
  const feedback=find('[data-bd-local-feedback]');await F.click(feedback.querySelector('summary'))
  await input('体验项目','跨日追问');await input('自报耗时','6 至 30 秒')
  const report=decodeURIComponent(feedback.querySelector('a').getAttribute('href').split(',')[1])
  check(report.includes('跨日追问')&&report.includes('6 至 30 秒')&&!/私人看法|潮位|旧观察|XYZ|fixture|BEGIN|bili|SECRET|私密看法/.test(report)&&noOverflow(),'Feedback is local, minimal and excludes sensitive fields')
  check(F.requests.length===localBefore,'No remote actions for comparison, attribution, continuation or feedback')
  F.queueReply('POST','/reading/ask',F.reply(200,{ok:true,answer:'回答',tokens:4}));await F.click(btn('听听鲸鱼怎么想'))
  const last=F.requests.at(-1).body
  check(last.quote==='潮位受引力影响。'&&!JSON.stringify(last).includes('旧观察'),'Model receives only the currently selected sentence')
  await F.click(btn('回看',reader));await F.click(btn('移除留题',reader));await F.click(btn('摘一句',reader))
  check(!find('[data-bd-source-pair]')&&!stored().length,'Deletion clears the old anchor')
  await F.click(find('#bd-tab-run'))
  await F.click(find('[data-bd-task-details] summary'));check(find('[data-bd-health]').textContent.includes('历史 42')&&noOverflow(),'Archive and recent counts split')
  check(find('[data-bd-inbox-panel]')&&F.requests.some(row=>row.path.endsWith('/inbox')),'Expanding the section fetches the inbox')
  for (const paused of [true,false]) {
    if (!paused) {
      const count=F.requests.length;window.confirm=()=>false;await F.click(find('[data-bd-pause-workers]'))
      check(F.requests.length===count,'Cancelling resume leaves the queue paused');window.confirm=()=>true
    }
    F.queueReply('POST','/autonomy/pause',F.reply(200,{ok:true,paused}));await F.click(find('[data-bd-pause-workers]'))
    check(F.requests.at(-1).body.paused===paused&&find('[data-bd-pause-workers]').textContent===(paused?'恢复独立任务':'暂停独立任务'),'Worker control '+paused)
  }
  await F.click(find('[data-bd-task-details] summary'));check(!find('[data-bd-inbox-panel]'),'Closing the section unmounts inbox polling')
}
check(!F.unknownRequests.length,'All requests expected')
F.root.unmount();await F.wait(30);check(!F.intervals.size,'No leaked polling timers');F.finish({ok:true,checks})
`
async function main() {
  const browser=await openChrome({ output })
  try {
    for (const [name,width,height] of [['desktop',1280,900],['mobile',390,844],['narrow',320,638],['unknown',1024,760],['disk',780,720],['offline',720,680]]) {
      const {status,fixtures}=demoData()
      status.readingModel='fixture/reader'
      status.health={platform:{read:name!=='unknown',write:name!=='unknown'},storage:{level:name==='disk'?'critical':'ok',freeBytes:200000000},inbox:{archived:42,recent:4,retry:3,attention:1},learning:{queued:4,stalled:0},paused:false}
      status.sendReview=fixtures.sendReview={ok:true,unknown:name==='unknown'?1:0,pending:1,items:[{id:'unknown-1',state:'unknown',args:{text:'待核对样例'}},{id:'pending-1',state:'pending',args:{text:'待审核样例'}}]}
      const file=path.join(output,name+'.html'), opts={clientSource:source,status,fixtures,tab:'run',statusFailures:name==='offline'?3:0}
      await browser.size(width,height)
      if (name==='desktop'||name==='mobile') {
        fs.writeFileSync(file,makeFixturePage(opts));await browser.navigate(file);await browser.until("document.querySelector('[data-bd-launch-action]')",name+' desk')
        await browser.driver.evaluate('new Promise(resolve=>setTimeout(resolve,300))');await browser.screenshot(path.join(output,'home-'+name+'.png'))
        fs.writeFileSync(file,makeFixturePage({...opts,tab:'reading'}));await browser.navigate(file);await browser.until("document.querySelector('[data-bd-reader]')",name+' reader')
        await browser.driver.evaluate('new Promise(resolve=>setTimeout(resolve,300))');await browser.screenshot(path.join(output,name+'.png'))
      }
      fs.writeFileSync(file,makeFixturePage({...opts,probe}));await browser.navigate(file);await browser.until("document.title==='fixture done'",name+' co-reading',400)
      const result=await browser.driver.evaluate('JSON.parse(document.getElementById("fixture-result").textContent)')
      assert.deepEqual(result.errors,[],JSON.stringify(result));assert.equal(result.ok,true,JSON.stringify(result))
      console.log('PASS '+name+': '+result.checks.length+' reading and health checks')
    }
  } finally {await browser.close()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
