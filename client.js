/**
 * dsh-deepmoyu —— 浏览器半端（**设置全在桌宠那只鱼身上，DSH 的「设置」里不再有刷B站**）
 * ============================================================================
 * ⭐ **client bundle 不是 ESM，是自注册脚本**（2026-10-14 从官方包里挖到的约定）：
 *
 *     window.__ModuleLoader__.load({
 *       id: '<包名>',                       // 必须等于 package.json 的 name
 *       factory: (require) => { ... return { inject: [...], apply(ctx) {...} } },
 *     })
 *
 * ⭐ **2026-10-26 使用者改口（m00717）：「当前鲸鱼摸鱼的设置不要在 dsh 的默认设置里」**
 *   ⇒ 原来那段（抄 `dsh-meme`）的注册已经**整段删掉**：
 *
 *       slots.inject('settings.section', () => slots.register(
 *         { name: 'settings.section', id: 'dafeiyu', order: 30, label: '刷B站' }, …))   // ✗ 已移除
 *
 *   现在的入口只有一条：**点桌宠 → 弹菜单 → 工作台 → 弹窗**（PetSettingsModal）。
 *   弹窗六组导航：运行方式 / 互动与投递 / 记忆与素材 / 视频工作室 / 记录与用量 /
 *   偏好与设置；表情、账本、回顾与环境通过子页访问，仅构建当前页。
 *   ⇒ `inject` 也跟着清空成 `[]`，apply() 只做两件事：挂样式、挂桌宠。
 *   ⚠️ 别再加回 settings.section —— selfcheck.mjs 会直接判红。
 *
 * 这一页要满足使用者 2026-10-14 说的形状（现在这些都长在弹窗里）：
 *   · **总开关 → 打开之后下面才展开子开关**（峰谷自动刷 → 中午 / 晚上）
 *   · **数字项要能自己填**（定量刷：每天几条）
 *   · **账号绑定必须在设置里**（扫码登录 + 二维码直接显示在页面里）
 *   · 会发东西出去的（自动评论）、要下大模型的（本地转写）**默认关**
 *
 * ⭐ 桌宠：本文件在 document.body 上挂一只常驻贴图鱼（不走 slots —— 自建 DOM +
 *   react-dom root 渲染，见文件尾部「🐾 桌宠」那一大段）。单击鱼=弹菜单，双击=直接
 *   「新开会话刷」；藏起来之后右下角留一个小圆点，点它把鱼叫回来。
 *   （原来的唤回入口是「设置 → 刷B站 → 显示桌宠」，设置页没了，所以补了这个圆点。）
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-deepmoyu',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    /* 私信「晾太久就不回了」的天数 —— 跟宿主 `lib/dm.mjs` 的 `DM_STALE_DAYS` 必须一致。
     * client bundle 不是 ESM（见文件头），没法 import 那个模块，所以在这里再钉一个常量；
     * 0 = 默认不按天数限制（2026-12-03 对齐宿主；旧值 3 会让设置页误报“仅处理 3 天内”）。 */
    const DM_STALE_DAYS = 0

    /* 🪞 她自己那本账的四节（跟宿主 `lib/persona.mjs` 的 SOUL_SECTIONS 一一对应）。
     * client bundle 不是 ESM，import 不了，所以在这里再钉一份；只用来显示与清空。 */
    const SOUL_SECTION_LABELS = [['mood', '最近的心情'], ['crave', '惦记的事'], ['self', '对自己的认识'], ['next', '下次想试试']]

    const API = '/api/bili-duty'
    /* 🐟 桌宠本体贴图：后端 `GET /api/bili-duty/pet/image?name=pet` → `assets/pet/pet.png`
     *（554×561 透明 PNG，247KB）。不塞 base64 进 bundle：白膨胀 330KB，且这样能走浏览器缓存。
     * 路由不在 / 文件丢了时 <img> 会 onError，PetFish 自动退回原来那条纯 CSS 胖鱼。 */
    const PET_IMG_URL = API + '/pet/image?name=pet'
    /* 🪞 弹窗头像位用的是角色立绘的**脸部特写**（assets/avatar/face.png，512×512 圆图）——
     *   比抽象小图标有人味。图挂了 onError 退回原来的图标，不会留一个破图框。 */
    const PET_AVATAR_URL = API + '/pet/image?name=face'
    /* ⚠️ 原来 jget/jpost 直接 .json()、从不看 res.ok ⇒ HTTP 500 的 {ok:false,error}
     *    会被调用方当成「已保存 / 成功」，绿色提示把故障盖掉。（2026-10-16 审查修） */
    const asJson = async (res) => {
      if (res.ok) return res.json()
      const why = res.status === 401 ? '（未登录 / 没权限）' : res.status === 403 ? '（被宿主拦了）' : ''
      let detail
      try { detail = await res.json() } catch { /* Some older hosts return a plain 404 page. */ }
      const message = typeof detail?.error === 'string' ? detail.error.slice(0, 500) : ''
      const error = new Error('HTTP ' + res.status + why + (message ? '：' + message : ''))
      error.status = res.status
      error.code = detail?.code
      error.sessionId = detail?.sessionId
      throw error
    }
    // Most endpoints return quickly. One learning tick waits for both extraction and review.
    const FETCH_TIMEOUT_MS = 15000, LEARNING_TICK_TIMEOUT_MS = 135000
    const fetchSignal = (ms = FETCH_TIMEOUT_MS) => {
      try { return AbortSignal.timeout(ms) } catch { return undefined }
    }
    const requestError = (error, mutation = false) => {
      const text = String(error?.message || error || '')
      if (error?.name !== 'TimeoutError' && !/timed?\s*out|timeout/i.test(text)) return text
      return mutation ? '等待操作结果超时，任务可能仍在处理。请先刷新状态，勿重复提交。' : '读取超时，请稍后刷新状态。'
    }
    const jget = async (p, signal) => {
      if (!signal) return asJson(await fetch(API + p, { credentials: 'same-origin', signal: fetchSignal() }))
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      const timer = setTimeout(abort, FETCH_TIMEOUT_MS)
      try { return await asJson(await fetch(API + p, { credentials: 'same-origin', signal: controller.signal })) }
      finally { clearTimeout(timer); signal.removeEventListener('abort', abort) }
    }
    const jpost = async (p, body) => asJson(await fetch(API + p, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: fetchSignal(p === '/autonomy/tick' && body?.task === 'learning' ? LEARNING_TICK_TIMEOUT_MS : FETCH_TIMEOUT_MS),
    }))

    const CSS = `
[data-bd-page]{display:flex;flex-direction:column;gap:14px;padding:2px 2px 8px;max-width:680px;}
/* ⭐ 卡片：七段内容原来只靠 gap 分隔，视觉上糊成一片 ⇒ 每段一张卡，边界一眼可辨 */
[data-bd-sec]{display:flex;flex-direction:column;gap:8px;padding:13px 14px;border-radius:10px;
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.07));}
[data-bd-sec][data-flat]{padding:0;border:0;background:none;}
[data-bd-h]{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:600;letter-spacing:.04em;
  color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-bd-h] b{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,inherit);letter-spacing:0;}
/* ⚠️ 原来没有 flex-wrap ⇒ 顶部那一排 badge + 按钮会溢出被裁掉（2026-10-20 使用者截图指出的"布局有问题"） */
[data-bd-row]{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
[data-bd-row][data-nowrap]{flex-wrap:nowrap;}
[data-bd-grow]{flex:1 1 140px;min-width:0;}
[data-bd-label]{font-size:13px;}
[data-bd-note]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-bd-sw]{flex:none;width:38px;height:22px;border-radius:11px;border:0;cursor:pointer;position:relative;
  background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.35));transition:background .15s;padding:0;}
[data-bd-sw][data-on]{background:#38bdf8;}
[data-bd-sw] i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;
  box-shadow:0 1px 2px rgba(6,40,64,.25);
  transition:left .2s cubic-bezier(.34,1.56,.64,1);display:block;}
[data-bd-sw][data-on] i{left:19px;}
[data-bd-sw][disabled]{opacity:.45;cursor:default;}
[data-bd-sub]{margin-left:14px;padding-left:12px;border-left:2px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));
  display:flex;flex-direction:column;gap:10px;}
/* ⭐ 表单行：标签在左、控件在右（这是设置页的常规排版），但光有间距时控件像"飘在右边"。
 *   给每行加一条很淡的分隔线，一列下来就读成"表单"而不是"撒了一地控件"。
 *   （2026-10-20 截图复查：数字框全贴右边缘、中间空一大片，看着像布局坏了） */
[data-bd-sub] > [data-bd-row]{padding:6px 0;gap:12px;
  border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.055));}
[data-bd-sub] > [data-bd-row]:last-child{border-bottom:0;}
[data-bd-sub] > [data-bd-note]{margin-top:-4px;}
[data-bd-input]{width:100%;box-sizing:border-box;padding:7px 9px;border-radius:8px;font-size:12px;
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.14));
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));color:inherit;font-family:inherit;}
[data-bd-input]:focus{outline:none;border-color:#3b82f6;}
[data-bd-num]{width:88px;text-align:center;flex:none;}
[data-bd-btn]{padding:7px 12px;border-radius:8px;font-size:12px;cursor:pointer;font-family:inherit;
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.16));
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.14));color:inherit;
  transition:background .15s ease,border-color .15s ease,box-shadow .15s ease,transform .15s ease;}
[data-bd-btn]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.24));}
[data-bd-btn]:active:not(:disabled){transform:translateY(1px) scale(.99);}
[data-bd-btn][data-primary]{background:#3b82f6;border-color:#3b82f6;color:#fff;}
[data-bd-btn][data-sm]{padding:4px 9px;font-size:11px;}
[data-bd-btn][disabled]{opacity:.5;cursor:default;}
[data-bd-msg]{font-size:11px;line-height:16px;padding:7px 9px;border-radius:8px;word-break:break-word;
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.12));color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-bd-msg][data-warn]{color:#f59e0b;}
[data-bd-msg][data-good]{color:#22c55e;}
[data-bd-qr]{display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap;}
[data-bd-qr] img{width:150px;height:150px;border-radius:8px;background:#fff;padding:6px;}
[data-bd-pre]{margin:6px 0 0;padding:8px 9px;border-radius:8px;max-height:170px;overflow:auto;font-size:11px;
  line-height:15px;white-space:pre-wrap;word-break:break-all;
  background:var(--dsw-alias-bg-overlay,rgba(0,0,0,.25));color:var(--dsw-alias-label-secondary,#c9ccd1);}
[data-bd-kv]{font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);word-break:break-all;}
[data-bd-badge]{font-size:11px;padding:2px 7px;border-radius:6px;white-space:nowrap;
  background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,#c9ccd1);}
[data-bd-badge][data-live]{background:rgba(34,197,94,.16);color:#22c55e;}
[data-bd-badge][data-warn]{background:rgba(245,158,11,.16);color:#f59e0b;}
/* ⭐ 活动流水：它刚才干了什么，一条一行，时间在左、动作在右 */
[data-bd-act]{display:flex;flex-direction:column;gap:0;max-height:280px;overflow:auto;
  border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.08));}
[data-bd-actline]{display:flex;gap:8px;padding:6px 9px;font-size:11px;line-height:16px;align-items:flex-start;
  border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.05));}
[data-bd-actline]:last-child{border-bottom:0;}
[data-bd-actline] time{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
/* ⚠️ 长句会撑成六七行（实测一条 200 字的旁白把流水糊掉半屏）⇒ 正常 2 行、悬停看全。
 *    用 -webkit-line-clamp 而不是 max-height：行高随字号变，固定高度会切到半行字。 */
[data-bd-actline] span{flex:1;min-width:0;word-break:break-word;
  display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;}
[data-bd-actline]:hover span{-webkit-line-clamp:8;}
[data-bd-actline] em{flex:none;font-style:normal;font-size:10px;padding:1px 5px;border-radius:4px;
  background:rgba(96,165,250,.16);color:#60a5fa;animation:bdPulse 1.4s ease-in-out infinite;}
@keyframes bdPulse{0%,100%{opacity:1}50%{opacity:.45}}
[data-bd-actline][data-kind="call"] span{color:var(--dsw-alias-label-secondary,#c9ccd1);}
[data-bd-actline][data-kind="done"] span{color:var(--dsw-alias-label-primary,inherit);}
[data-bd-actline][data-kind="fail"] span,[data-bd-actline][data-kind="budget"] span{color:#f87171;}
[data-bd-actline][data-kind="start"] span,[data-bd-actline][data-kind="resume"] span{color:#22c55e;}
[data-bd-actline][data-kind="round"] span{color:#60a5fa;font-weight:600;}
[data-bd-empty]{padding:14px;text-align:center;font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
/* ⭐ 「正在想」呼吸条：模型不调工具的那几十秒，界面不能一声不吭 */
[data-bd-thinking]{display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:8px;font-size:11px;
  line-height:16px;background:rgba(96,165,250,.1);color:#93c5fd;
  border:1px solid rgba(96,165,250,.22);}
[data-bd-thinking] time{flex:none;font-variant-numeric:tabular-nums;color:rgba(147,197,253,.75);}
[data-bd-dot]{flex:none;width:7px;height:7px;border-radius:50%;background:#60a5fa;
  animation:bdBreathe 1.2s ease-in-out infinite;}
@keyframes bdBreathe{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1.15)}}
/* ⭐ KPI 一排：数字大、标签小。三个格子等宽，眼睛能横向对齐
 *   （原来 4 个挤一起时，长模型名把后面全推乱了） */
[data-bd-kpi]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;}
[data-bd-kpi] div{display:flex;flex-direction:column;gap:1px;min-width:0;}
[data-bd-kpi] b{font-size:15px;font-variant-numeric:tabular-nums;font-weight:600;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-kpi] span{font-size:10px;letter-spacing:.03em;color:var(--dsw-alias-label-tertiary,#9aa0a6);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
/* ⭐ 模型名单独一行：38 个字符的 provider/model 不可能塞进 1/4 宽度里 */
[data-bd-model]{display:flex;align-items:baseline;gap:8px;min-width:0;}
[data-bd-model] b{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}
/* ⭐ 带说明的字段块：标签一行 + 说明跟在后面，比纯 note 更像表单 */
[data-bd-field]{display:flex;flex-direction:column;gap:1px;margin-top:2px;}
/* ⭐ 开关行：label 和开关之间要有虚线引导，否则开关飘在最右边像脱缰 */
[data-bd-row][data-bd-toggle]{padding:2px 0;}
[data-bd-toggle] [data-bd-sw]{margin-left:auto;}
[data-bd-learn-list]{display:flex;flex-direction:column;gap:10px;}
[data-bd-example]{margin:0;padding:8px 10px;border-left:2px solid #60a5fa;border-radius:0 7px 7px 0;
  background:rgba(96,165,250,.07);font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;}
[data-bd-source]{overflow-wrap:anywhere;}
[data-bd-settings-log]{display:flex;flex-direction:column;gap:0;max-height:260px;overflow:auto;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.08));border-radius:8px;}
[data-bd-logrow]{padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.06));font-size:11px;line-height:16px;}
[data-bd-logrow]:last-child{border-bottom:0;}
[data-bd-logrow] time{flex:none;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-bd-logevent]{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-logrow] [data-bd-pre]{max-height:120px;margin-top:4px;}
[data-bd-video-history-card]{display:flex;flex-direction:column;gap:7px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.08));border-radius:9px;background:var(--dsw-alias-bg-overlay,rgba(128,128,128,.04));}
[data-bd-video-history-meta]{display:flex;flex-wrap:wrap;gap:5px 14px;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary,#687987);}
[data-bd-video-history-meta] span{overflow-wrap:anywhere;}

/* ═══════════ 🐾 桌宠（2026-10-26 桌宠化改造）═══════════
 * 挂在自建 DOM（document.body）上的常驻浮层，选择器全部带 [data-bd-pet-*] 前缀，
 * 跟设置页那套 [data-bd-*] 互不污染；控件类（按钮/输入框/开关）继续复用上面的
 * [data-bd-btn]/[data-bd-input]/[data-bd-sw]，视觉语言才是同一套。
 * 配色：柔和蓝青做鱼身（海洋），珊瑚橙只给尾鳍和强调点 —— 跟插件整体一个脾气。 */
/* ⭐ 2026-10-26 换成本体贴图后放大了一档：原图 554×561，角色本体只占下半部（脸在 ~70% 处），
   76px 的人格里五官糊成一团；128 格 + 120 贴图，桌面上一眼认得出是谁，图里那个
   「哦鲸鲸…」的小气泡也勉强能看清字。 */
/* ⚠️ 卡片/弹窗/toast 都是 [data-bd-pet] 的后代（菜单要拿 128px 的鱼盒当定位参照），
   所以凡是"手感"类的规则（grab 光标、缩放、禁选）都必须锁在 [data-bd-pet-fish] 上，
   不能落在 [data-bd-pet] 上 —— 否则菜单里的文字会被一起禁选、鼠标停在设置弹窗上鱼还在放大。 */
[data-bd-pet]{position:absolute;width:128px;height:128px;}
/* touch-action 也要锁在鱼身上：放在 [data-bd-pet] 上会连设置弹窗里的触摸滚动一起禁掉
   （沿祖先链找，卡片是它的后代） */
[data-bd-pet-fish]{position:absolute;left:4px;top:4px;width:120px;height:120px;cursor:grab;touch-action:none;
  user-select:none;-webkit-user-select:none;
  filter:drop-shadow(0 10px 20px rgba(4,24,40,.45));
  animation:bdPetFloat 3.8s ease-in-out infinite;}
[data-bd-pet][data-dragging] [data-bd-pet-fish]{cursor:grabbing;
  filter:drop-shadow(0 18px 30px rgba(4,24,40,.55));}
/* 拖动时冻住所有动画（浮沉/摆尾/光环）：一条"被抓着"的鱼不该还在装游泳 */
[data-bd-pet][data-dragging] *{animation-play-state:paused !important;}
@keyframes bdPetFloat{0%,100%{transform:translateY(0) rotate(-2.5deg)}50%{transform:translateY(-7px) rotate(2.5deg)}}
/* ⭐ 2026-10-26 换成本体贴图（554×561 的透明 PNG）：object-fit contain + 圆角阴影，
   浮沉/摆尾的动画沿用上面那条 bdPetFloat，贴图不用为动画再切图层。 */
[data-bd-pet-img]{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;
  -webkit-user-drag:none;user-select:none;-webkit-user-select:none;pointer-events:none;
  transition:transform .18s ease;
  filter:drop-shadow(0 6px 12px rgba(4,24,40,.45));}
/* ⭐ 摸一下要有反应：悬停微微放大（"我在这儿"），按下回缩（"收到"），拖起来侧一点身（"被拎住了"）。
   贴图本身没别的 transform 动画，这条 transition 不和 bdPetFloat（在外层 fish 上）打架。 */
[data-bd-pet-fish]:hover [data-bd-pet-img]{transform:scale(1.045);}
[data-bd-pet-fish]:active [data-bd-pet-img]{transform:scale(.965);}
/* 🎨 心情/需要-你小灯（2026-10-28，纯显示层）：attention 急促琥珀 > mood 四色（soul 最后一行
 *    关键词推导）。别加第二次发光 —— 鱼本体的 hover 缩放已经够戏了。 */
[data-bd-pet-mood]{position:absolute;right:10px;top:6px;width:11px;height:11px;border-radius:50%;
  border:1.5px solid rgba(255,255,255,.9);background:#9db8c8;box-shadow:0 1px 4px rgba(2,12,22,.35);
  pointer-events:none;z-index:2;}
[data-bd-pet-mood][data-mood=curious]{background:#56c8d2;box-shadow:0 0 8px rgba(86,200,210,.8);animation:bdMoodBreathe 3.2s ease-in-out infinite;}
[data-bd-pet-mood][data-mood=content]{background:#f0ac91;box-shadow:0 0 8px rgba(240,172,145,.5);}
[data-bd-pet-mood][data-mood=glum]{background:#a39ad9;box-shadow:0 0 6px rgba(163,154,217,.55);}
[data-bd-pet-mood][data-mood=attention]{background:#ffb14d;box-shadow:0 0 10px rgba(255,177,77,.9);animation:bdMoodPulse 1.6s ease-in-out infinite;}
@keyframes bdMoodBreathe{0%,100%{transform:scale(1);}50%{transform:scale(1.2);}}
@keyframes bdMoodPulse{0%,100%{transform:scale(1);}50%{transform:scale(1.35);}}
[data-bd-pet][data-dragging] [data-bd-pet-img]{transform:scale(1.02) rotate(-1.5deg);}
/* 系统里关了动效的人：浮沉/光环/泡泡全部停掉，只留静态贴图（不然会晕） */
@media (prefers-reduced-motion:reduce){
  [data-bd-pet], [data-bd-pet] *{animation:none !important;}
  [data-bd-pet-img]{transition:none;}
}
/* 状态通过菜单文字与状态卡表达，不给角色叠呼吸光圈或发光滤镜。 */
/* 🙈 藏起来之后留的那个小圆点：静态入口，不用呼吸提示打扰使用者。 */
[data-bd-pet-dot]{position:fixed;width:20px;height:20px;border-radius:50%;cursor:pointer;border:1px solid #8cb6cc;padding:0;
  background:#d7e9f2;box-shadow:0 2px 8px rgba(2,12,22,.2);opacity:.8;z-index:2147483000;}
[data-bd-pet-dot]:hover{opacity:1;background:#eef7fb;}
/* ⭐ 鱼身：渐变 + 浅肚皮；尾/背鳍/胸鳍是珊瑚橙的点缀，眼睛会眨（keyframes）
 * ⚠️ 别写成 [data-bd-pet-body] —— 那个名字已经被弹窗正文（[data-bd-pet-body]{flex:1;overflow:auto}）占了，
 *   两条规则会叠到同一个元素上：鱼身变 overflow:auto，弹窗正文反过来被 position:absolute + 49x44
 *   按扁，整个设置弹窗只剩顶上一条 tab 栏（2026-10-26 真踩过，截图验证时才发现）。 */
[data-bd-pet-torso]{position:absolute;left:13px;top:2px;width:49px;height:44px;
  border-radius:52% 62% 62% 52% / 58% 68% 68% 58%;
  background:linear-gradient(135deg,#b9e9f8 0%,#63bade 36%,#2f89bb 72%,#1d6494 100%);
  box-shadow:inset -5px -8px 11px rgba(9,50,80,.38),inset 4px 6px 9px rgba(255,255,255,.4),0 4px 10px rgba(15,60,95,.35);}
[data-bd-pet-belly]{position:absolute;left:19px;top:23px;width:36px;height:21px;border-radius:50%;pointer-events:none;
  background:linear-gradient(180deg,rgba(255,255,255,0) 0%,rgba(233,248,255,.45) 55%,rgba(233,248,255,.78) 100%);}
[data-bd-pet-tail]{position:absolute;left:-3px;top:13px;width:20px;height:24px;transform-origin:100% 50%;
  clip-path:polygon(100% 50%,4% 0,24% 50%,4% 100%);
  background:linear-gradient(90deg,#f2955c,#f97316 68%,#fb923c);
  animation:bdPetWag 1.15s ease-in-out infinite;}
@keyframes bdPetWag{0%,100%{transform:rotate(-11deg) scaleX(.9)}50%{transform:rotate(12deg) scaleX(1.1)}}
[data-bd-pet-dorsal]{position:absolute;left:31px;top:-6px;width:20px;height:13px;
  clip-path:polygon(16% 100%,52% 0,100% 100%);
  background:linear-gradient(180deg,#ffc27a,#f59e0b);}
[data-bd-pet-fin]{position:absolute;left:31px;top:39px;width:17px;height:12px;transform-origin:50% 0;
  clip-path:polygon(0 0,100% 0,50% 100%);
  background:linear-gradient(180deg,rgba(249,115,22,.85),rgba(249,115,22,.4));
  animation:bdPetFin 1.5s ease-in-out infinite;}
@keyframes bdPetFin{0%,100%{transform:rotate(-9deg)}50%{transform:rotate(11deg)}}
[data-bd-pet-eye]{position:absolute;left:45px;top:13px;width:12px;height:12px;border-radius:50%;background:#fff;
  box-shadow:0 1px 2px rgba(6,40,64,.45);animation:bdPetBlink 4.6s infinite;}
[data-bd-pet-eye] i{position:absolute;left:5px;top:3px;width:6px;height:6px;border-radius:50%;background:#132635;
  box-shadow:inset 1px 1px 1px rgba(255,255,255,.55);}
@keyframes bdPetBlink{0%,91%,95%,100%{transform:scaleY(1)}93%{transform:scaleY(.05)}}
[data-bd-pet-mouth]{position:absolute;left:55px;top:31px;width:7px;height:4px;
  border:1.5px solid rgba(10,50,80,.55);border-top:0;border-radius:0 0 7px 7px;}
/* ⭐ 泡泡：上浮 + 消散；尺寸/偏移/时长由 React 用 CSS 变量注入，一条 keyframes 全包 */
[data-bd-pet-bubble]{position:absolute;left:57px;top:12px;width:var(--s,6px);height:var(--s,6px);border-radius:50%;
  opacity:0;pointer-events:none;
  border:1.5px solid rgba(190,230,250,.85);
  background:radial-gradient(circle at 32% 30%,rgba(255,255,255,.95),rgba(190,230,250,.25) 62%);
  animation:bdPetBubble var(--t,3.4s) ease-out var(--d,0s) forwards;}
@keyframes bdPetBubble{0%{opacity:0;transform:translate(0,0) scale(.5)}12%{opacity:.95}
  100%{opacity:0;transform:translate(var(--dx,10px),-48px) scale(1.3)}}
/* ⭐ 弹出卡片（菜单/子面板共用）：不透明纸色、圆角、阴影、缩放进场；默认在鱼上方，
 *   鱼贴顶时翻到下方（data-flip）、贴右缘时右对齐（data-align）—— 都是 JS 算好挂属性。 */
[data-bd-pet-card]{position:absolute;--bd-card-width:min(252px,calc(100vw - 20px));width:var(--bd-card-width);box-sizing:border-box;max-height:var(--bd-card-height);
  left:min(-4px,calc(100vw - var(--bd-pet-x) - var(--bd-card-width) - 4px));bottom:calc(100% + 14px);border-radius:14px;
  /* 📖 使用指南展开后内容可能高过 maxHeight（矮窗口）：纵向兜底可滚（内容放得下时不出滚动条），
     横向照旧裁掉；overscroll 别把滚动漏给页面。 */
  overflow:hidden auto;overscroll-behavior:contain;
  background:var(--bd-paper);
  border:1px solid rgba(255,255,255,.14);box-shadow:0 14px 44px rgba(2,12,22,.55),0 2px 8px rgba(2,12,22,.4);
  color:#e8f1f8;transform-origin:38px calc(100% + 14px);
  /* ⭐ 从鱼身上"鼓"出来：先轻微过冲再回弹（cubic-bezier 的第二段 >1 = 弹一下），
     比匀减速的 pop 更像一个气泡冒出来 —— 这是使用者要的"点击触发小气泡"的手感。 */
  animation:bdPetPop .22s cubic-bezier(.34,1.56,.64,1);}
[data-bd-pet-card][data-wide]{--bd-card-width:min(316px,calc(100vw - 20px));}
/* A centered fish in a narrow split view may have insufficient room on either side. */
[data-bd-pet][data-align="right"] [data-bd-pet-card]{left:auto;right:min(-4px,calc(var(--bd-pet-x) + 100% - var(--bd-card-width) - 4px));transform-origin:calc(100% - 38px) calc(100% + 14px);}
[data-bd-pet][data-flip] [data-bd-pet-card]{bottom:auto;top:calc(100% + 14px);transform-origin:38px -14px;}
[data-bd-pet][data-align="right"][data-flip] [data-bd-pet-card]{transform-origin:calc(100% - 38px) -14px;}
/* 长出一小截再回弹：from 缩小 + 下移，中途 overshoot 交给 cubic-bezier 的 .34,1.56 那条曲线 */
@keyframes bdPetPop{from{opacity:0;transform:scale(.88) translateY(9px)}to{opacity:1;transform:none}}
[data-bd-pet-cardhead]{display:flex;align-items:center;gap:7px;padding:9px 12px;font-size:11px;color:#9db8c8;
  border-bottom:1px solid rgba(255,255,255,.09);}
[data-bd-pet-cardhead] b{color:#e8f1f8;font-size:12px;}
[data-bd-pet-cardhead] span{margin-left:auto;font-size:10.5px;color:#7fa0b5;}
[data-bd-pet-item]{display:flex;align-items:center;gap:9px;width:100%;padding:9px 12px;border:0;background:none;
  color:inherit;font:inherit;font-size:12.5px;cursor:pointer;text-align:left;}
[data-bd-pet-item]:hover:not(:disabled){background:rgba(125,211,252,.13);}
[data-bd-pet-item]:disabled{opacity:.55;cursor:default;}
[data-bd-pet-item] b{flex:none;font-size:15px;width:20px;text-align:center;font-weight:400;}
[data-bd-pet-item] span{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;}
[data-bd-pet-item] span i{font-style:normal;font-size:10.5px;color:#8fabbf;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-pet-sep]{height:1px;margin:3px 8px;border:0;background:rgba(255,255,255,.09);}
/* The menu has its own opaque surface. Keep the guide on that surface in both host themes. */
[data-bd-menu-guide]{border-top:1px solid #d1dfd5;background:#fffef9;color:#284544;}
[data-bd-menu-guide] summary{display:flex;align-items:center;gap:10px;padding:11px 14px;font-size:13px;font-weight:600;cursor:pointer;list-style:none;color:#1b574e;}
[data-bd-menu-guide] summary::-webkit-details-marker{display:none;}
[data-bd-menu-guide] summary:hover,[data-bd-menu-guide][open] summary{background:#e7f1eb;}
[data-bd-menu-guide] summary:focus-visible{outline-offset:-3px;}
[data-bd-menu-guide] summary svg{flex:none;font-size:15px;width:20px;height:20px;}
[data-bd-menu-guide] summary::after{content:'▸';margin-left:auto;color:currentColor;font-size:12px;}
[data-bd-menu-guide][open] summary::after{transform:rotate(90deg);}
[data-bd-menu-guide] ul{margin:0;padding:2px 15px 8px;font-size:13px;line-height:1.8;color:#284544;}
[data-bd-menu-guide] li{margin:0;list-style:none;padding:9px 0;color:inherit;overflow-wrap:anywhere;}
[data-bd-menu-guide] li+li{border-top:1px solid #d7e6dc;}
[data-bd-menu-guide] li b{display:block;margin-bottom:2px;color:#17483f;font-weight:700;}
[data-bd-pet-spin]{flex:none;width:12px;height:12px;border-radius:50%;display:inline-block;
  border:2px solid rgba(125,211,252,.3);border-top-color:#7dd3fc;animation:bdPetSpin .7s linear infinite;}
@keyframes bdPetSpin{to{transform:rotate(360deg)}}
[data-bd-pet-pad]{padding:10px 12px;display:flex;flex-direction:column;gap:9px;}
[data-bd-pet-badge]{font-size:10.5px;padding:2px 7px;border-radius:6px;white-space:nowrap;align-self:flex-start;
  background:rgba(128,128,128,.18);color:#c9ccd1;}
[data-bd-pet-badge][data-warn]{background:rgba(245,158,11,.16);color:#f59e0b;}
[data-bd-pet-badge][data-live]{background:rgba(34,197,94,.16);color:#22c55e;}
/* 📜 日志面板：按 type 着色（start 绿 / stop 灰 / error 红 / note 蓝） */
[data-bd-pet-log]{max-height:264px;overflow:auto;display:flex;flex-direction:column;}
[data-bd-pet-logline]{display:flex;gap:7px;padding:4px 12px;font-size:11px;line-height:16px;}
[data-bd-pet-logline] time{flex:none;font-variant-numeric:tabular-nums;color:#7f9cb2;}
[data-bd-pet-logline] span{flex:1;min-width:0;word-break:break-word;}
[data-bd-pet-logline][data-t="start"] span{color:#4ade80;}
[data-bd-pet-logline][data-t="stop"] span{color:#9fb2c0;}
[data-bd-pet-logline][data-t="error"] span{color:#f87171;}
[data-bd-pet-logline][data-t="note"] span{color:#60a5fa;}
/* 🐟 状态卡 */
[data-bd-pet-status]{display:flex;flex-direction:column;padding:6px 0;}
[data-bd-pet-kv]{display:flex;gap:10px;padding:6px 12px;font-size:11.5px;align-items:baseline;}
[data-bd-pet-kv] + [data-bd-pet-kv]{border-top:1px solid rgba(255,255,255,.06);}
[data-bd-pet-kv] span{flex:none;width:92px;color:#8fabbf;}
[data-bd-pet-kv] b{flex:1;min-width:0;font-weight:600;word-break:break-all;color:#e8f1f8;}
/* 设置浮层位于桌宠树下，固定到视口。 */
[data-bd-pet-mask]{backdrop-filter:none;position:fixed;inset:0;display:flex;align-items:center;justify-content:center;animation:bdPetFade .16s ease-out;}
@keyframes bdPetFade{from{opacity:0}to{opacity:1}}
[data-bd-pet-modal]{display:flex;flex-direction:column;overflow:hidden;backdrop-filter:none;}
[data-bd-pet-tab],[data-bd-pet-close]{border:0;background:none;font:inherit;cursor:pointer;}
[data-bd-pet-body]{flex:1;overflow:auto;}
[data-bd-pet-grid]{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:13px;align-items:start;}
/* tab⑤「全部设置」：整页内容塞进弹窗。收掉它自己的外框宽度上限与左右内边距，
   让卡片沿用弹窗那套 auto-fill 栅格（两块卡并排，窄屏自动单列）。 */
[data-bd-allpage]{max-width:none;}
[data-bd-allpage] > [data-bd-page]{max-width:none;padding:0;gap:13px;
  display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));align-items:start;}
[data-bd-allpage] > [data-bd-page] > [data-bd-sec],
[data-bd-allpage] > [data-bd-page] > [data-bd-row],
[data-bd-allpage] > [data-bd-page] > [data-bd-toggle]{margin:0;}
/* 整行宽的那些（横幅/流水/视频卡/它的地盘）别被栅格切成半块 */
[data-bd-allpage] > [data-bd-page] > [data-bd-msg],
[data-bd-allpage] > [data-bd-page] > [data-bd-pre]{grid-column:1/-1;}
/* ⭐ toast：桌宠的动作回执（设置页有 msg 那条常驻，浮层说完自己走） */
[data-bd-pet-toast]{position:fixed;left:50%;bottom:30px;transform:translateX(-50%);display:flex;flex-direction:column;
  gap:8px;pointer-events:none;}
[data-bd-pet-toast] div{max-width:min(520px,86vw);padding:8px 14px;border-radius:10px;font-size:12px;line-height:17px;
  word-break:break-word;color:#e8f1f8;background:rgba(16,28,40,.92);border:1px solid rgba(125,211,252,.25);
  box-shadow:0 10px 30px rgba(2,12,22,.5);animation:bdPetPop .18s ease-out;}
[data-bd-pet-toast] div[data-tone="warn"]{border-color:rgba(245,158,11,.5);color:#fbd38d;}
[data-bd-pet-toast] div[data-tone="good"]{border-color:rgba(34,197,94,.5);color:#a7f3d0;}

/* ══════════════════════════════════════════════════════════════════════════
   ⭐ 天蓝主题（2026-10-27，使用者：右键设置里是黑的、很多字看不清 → 改天蓝）
   病因：上面那套规则把文字色写成了 var(--dsw-alias-label-*, 浅色兜底)。
   宿主若注入浅色主题变量，兜底不生效 —— 弹窗是固定深底(#0f1b27)，
   于是变成"深底 + 深字"。这里一律改成**显式浅色**，不再跟随宿主主题。
   注意：不加 !important 也能生效（同优先级、后来者胜），且不删上面任何规则 ——
   devtools 的断言与变异（[data-bd-sec] 的 border/border-radius、
   gap:10px;flex-wrap:wrap; 等）盯的是上面那些行，这里只叠加颜色。
   ══════════════════════════════════════════════════════════════════════════ */
[data-bd-page],[data-bd-allpage]{--bd-fg:#eaf6ff;--bd-fg-2:#c2d9e9;--bd-fg-3:#8fb0c7;
  --bd-line:rgba(125,211,252,.16);--bd-line-soft:rgba(125,211,252,.09);
  --bd-card:rgba(125,211,252,.055);--bd-card-2:rgba(125,211,252,.1);
  --bd-accent:#38bdf8;--bd-accent-2:#7dd3fc;color:var(--bd-fg);}
[data-bd-page] [data-bd-h],[data-bd-allpage] [data-bd-h]{color:var(--bd-fg-3);}
[data-bd-page] [data-bd-h] b,[data-bd-allpage] [data-bd-h] b{color:var(--bd-fg);}
[data-bd-page] [data-bd-label],[data-bd-allpage] [data-bd-label]{color:var(--bd-fg);}
[data-bd-page] [data-bd-note],[data-bd-allpage] [data-bd-note]{color:var(--bd-fg-3);}
[data-bd-page] [data-bd-kv],[data-bd-allpage] [data-bd-kv]{color:var(--bd-fg-2);}
[data-bd-page] [data-bd-empty],[data-bd-allpage] [data-bd-empty]{color:var(--bd-fg-3);}
[data-bd-page] [data-bd-sec],[data-bd-allpage] [data-bd-sec]{background:var(--bd-card);border-color:var(--bd-line);}
[data-bd-page] [data-bd-sub],[data-bd-allpage] [data-bd-sub]{border-left-color:var(--bd-line);}
[data-bd-page] [data-bd-sub] > [data-bd-row],[data-bd-allpage] [data-bd-sub] > [data-bd-row]{border-bottom-color:var(--bd-line-soft);}
[data-bd-page] [data-bd-input],[data-bd-allpage] [data-bd-input]{color:var(--bd-fg);border-color:var(--bd-line);background:rgba(8,22,34,.55);}
[data-bd-page] [data-bd-input]::placeholder,[data-bd-allpage] [data-bd-input]::placeholder{color:#6f8fa6;}
[data-bd-page] [data-bd-input]:focus,[data-bd-allpage] [data-bd-input]:focus{border-color:#38bdf8;
  box-shadow:0 0 0 3px rgba(56,189,248,.16);}
[data-bd-page] [data-bd-btn],[data-bd-allpage] [data-bd-btn]{color:var(--bd-fg);border-color:var(--bd-line);
  background:rgba(125,211,252,.08);}
[data-bd-page] [data-bd-btn]:hover,[data-bd-allpage] [data-bd-btn]:hover{background:rgba(125,211,252,.17);border-color:rgba(125,211,252,.3);}
[data-bd-page] [data-bd-btn][data-primary],[data-bd-allpage] [data-bd-btn][data-primary]{
  background:#38bdf8;border-color:#38bdf8;color:#04202e;font-weight:600;}
[data-bd-page] [data-bd-btn][data-primary]:hover,[data-bd-allpage] [data-bd-btn][data-primary]:hover{background:#5cc9f9;border-color:#5cc9f9;}
[data-bd-page] [data-bd-msg],[data-bd-allpage] [data-bd-msg]{color:var(--bd-fg-2);background:rgba(125,211,252,.08);}
[data-bd-page] [data-bd-badge],[data-bd-allpage] [data-bd-badge]{color:var(--bd-fg-2);background:rgba(125,211,252,.13);}
[data-bd-page] [data-bd-pre],[data-bd-allpage] [data-bd-pre]{color:var(--bd-fg-2);background:rgba(6,18,28,.6);}
[data-bd-page] [data-bd-sw],[data-bd-allpage] [data-bd-sw]{background:rgba(143,176,199,.3);}
[data-bd-page] [data-bd-sw][data-on],[data-bd-allpage] [data-bd-sw][data-on]{background:#38bdf8;}
[data-bd-page] [data-bd-actline] time,[data-bd-allpage] [data-bd-actline] time{color:var(--bd-fg-3);}
[data-bd-page] [data-bd-actline][data-kind="call"] span,[data-bd-allpage] [data-bd-actline][data-kind="call"] span{color:var(--bd-fg-2);}
[data-bd-page] [data-bd-kpi] span,[data-bd-allpage] [data-bd-kpi] span{color:var(--bd-fg-3);}
[data-bd-page] [data-bd-kpi] b,[data-bd-allpage] [data-bd-kpi] b{color:var(--bd-fg);}
/* 分页标题（新五页每页顶上那一行：小图标 + 页名 + 一句说明） */
[data-bd-pghead]{display:flex;align-items:center;gap:9px;margin:0 0 2px;padding:0 2px;}
[data-bd-pghead] b{font-size:13.5px;font-weight:600;color:#eaf6ff;letter-spacing:.01em;}
[data-bd-pghead] span{font-size:11px;color:#8fb0c7;}
[data-bd-grid2]{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:13px;align-items:start;}
/* 「这一项现在是什么」的读数条：模型 / 轮数 / 预算，一眼扫完 */
[data-bd-readout]{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px;
  padding:9px 10px;border-radius:9px;background:rgba(56,189,248,.08);border:1px solid rgba(56,189,248,.2);}
[data-bd-readout] div{display:flex;flex-direction:column;gap:2px;min-width:0;}
[data-bd-readout] b{font-size:13px;font-weight:600;color:#eaf6ff;font-variant-numeric:tabular-nums;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-readout] span{font-size:10px;letter-spacing:.03em;color:#8fb0c7;}

[data-bd-ico]{display:inline-block;flex:none;width:18px;height:18px;color:currentColor;vertical-align:middle;}
[data-bd-pet-item] [data-bd-ico]{align-self:center;}
/* 桌宠浮层自带颜色变量，宿主切换主题不会改变文字对比度。 */
[data-bd-pet-modal],[data-bd-pet-card]{
  --bd-fg:#203f42;--bd-fg-2:#39575a;--bd-fg-3:#4f686b;
  --bd-line:#c0d2ce;--bd-line-soft:#dae5df;--bd-accent:#276b62;
  --bd-paper:#fffefa;--bd-tint:#e9f3ef;--bd-shadow:0 3px 12px #294d4307,0 1px 2px #294d4305;
  --bd-display:Georgia,'Source Han Serif SC','Noto Serif SC','Songti SC','STSong','SimSun',serif;
  --dsw-alias-label-primary:var(--bd-fg);--dsw-alias-label-secondary:var(--bd-fg-2);--dsw-alias-label-tertiary:var(--bd-fg-3);
  --dsw-alias-border-l2:var(--bd-line-soft);--dsw-alias-bg-overlay:#fffc;
  --dsw-alias-interactive-bg-hover:var(--bd-tint);color:var(--bd-fg);color-scheme:light;
  font-family:'Segoe UI Variable Text','PingFang SC','Microsoft YaHei UI','Noto Sans CJK SC',sans-serif;
  font-size:13px;line-height:1.6;accent-color:var(--bd-accent);
}
[data-bd-pet-mask]{background:rgba(28,54,54,.24);padding:14px;box-sizing:border-box;}
[data-bd-pet-modal]{width:min(1120px,100%);height:min(864px,calc(100dvh - 36px));max-height:100%;box-sizing:border-box;
  background:#f8f8f3;border:1px solid #fffdf6;box-shadow:0 26px 84px #142d3436,0 4px 16px #142d3412;
  border-radius:23px;animation:bdSettingsIn .21s ease-out;}
@keyframes bdSettingsIn{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:none}}
[data-bd-settings-head]{position:relative;isolation:isolate;overflow:hidden;display:flex;align-items:center;gap:15px;padding:14px 26px;flex:none;border-bottom:1px solid var(--bd-line-soft);background:linear-gradient(105deg,#fffef9 24%,#f7f6eb 60%,#e1eeeb);}
[data-bd-coast]{position:absolute;right:0;bottom:0;height:100%;width:auto;pointer-events:none;z-index:-1;mask-image:linear-gradient(90deg,transparent,#000 26%);}
[data-bd-settings-mark]{width:45px;height:45px;flex:none;border-radius:50%;background:#e3efed;border:2px solid #fffefa;box-shadow:0 0 0 1px #d6ded7,0 3px 9px #314b4b18;}
[data-bd-settings-title]{min-width:0;flex:1;}
[data-bd-settings-title] b{font:600 25px/1.18 var(--bd-display);letter-spacing:.015em;color:#214e4a;}
[data-bd-settings-title] p{margin:3px 0 0;font-size:12px;letter-spacing:.16em;color:#486761;line-height:1.4;}
[data-bd-pet-close]{margin-left:auto;flex:none;width:34px;height:34px;display:grid;place-items:center;border-radius:50%;color:#395854;background:#fffef9;border:1px solid #d5e3dc;font:22px/1 'Segoe UI',sans-serif;box-shadow:var(--bd-shadow);}
[data-bd-pet-close]:hover{background:#ffede6;color:#933d33;}
[data-bd-pet-body]{padding:23px 30px 30px;min-height:0;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#b7cdc6 transparent;scroll-behavior:auto;overflow-wrap:anywhere;}
[data-bd-page-content]{display:flex;flex-direction:column;gap:18px;min-width:0;}
[data-bd-pghead]{margin:0;padding:0;}
[data-bd-pghead] b{display:flex;align-items:center;gap:13px;font:700 25px/1.38 var(--bd-display);letter-spacing:.055em;color:var(--bd-fg);}
[data-bd-pghead] b::after{content:'';width:44px;height:1px;background:linear-gradient(90deg,#bd935a,transparent);}
[data-bd-pghead] p{color:var(--bd-fg-3);font-size:13px;line-height:1.65;margin:4px 0 0;}
[data-bd-today]{display:flex;flex-direction:column;gap:18px;}
[data-bd-today-hero]{display:flex;align-items:center;justify-content:space-between;gap:18px;min-height:154px;padding:22px 24px;border:1px solid #d9e7ee;border-radius:16px;overflow:hidden;background:linear-gradient(135deg,#fffdf9 0%,#f4f9fb 62%,#edf4ff 100%);box-shadow:0 12px 30px rgba(65,111,131,.08);}
[data-bd-today-hero-copy]{min-width:0;}
[data-bd-today-hero] h1{margin:8px 0 6px;color:#204b5e;font:600 25px/1.35 'Noto Serif SC','Source Han Serif SC','SimSun',serif;letter-spacing:.02em;}
[data-bd-today-hero] p{max-width:560px;margin:0;color:#4b6c83;font-size:12px;line-height:1.8;}
[data-bd-today-hero] [data-bd-eyebrow],[data-bd-today-hero] [data-bd-note]{color:#4b6c83;}
[data-bd-today-fish]{display:flex;align-items:center;justify-content:center;flex:none;width:92px;height:92px;border-radius:50%;font-size:52px;background:#fff;border:1px solid #d9e7ee;box-shadow:0 8px 20px rgba(65,111,131,.1);transform:rotate(-7deg);}
[data-bd-today-fish] img{width:100%;height:100%;object-fit:contain;}
[data-bd-today-grid]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;}
[data-bd-today-grid]>[data-bd-today-card]{min-height:148px;}
[data-bd-today-card]{display:flex;flex-direction:column;gap:8px;min-height:148px;padding:13px 14px;border-radius:10px;border:1px solid #d9e7ee;background:#fff;}
[data-bd-today-current]{display:flex;align-items:center;min-height:38px;padding:9px 10px;border-radius:8px;background:#f6fafc;color:#4f6975;font-size:12px;line-height:1.55;}
[data-bd-today-next] strong{font-size:18px;color:#214f63;}
[data-bd-today-trust]{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;}
[data-bd-today-trust] strong{font-size:18px;color:#214f63;}
[data-bd-today-trust] span{font-size:11px;color:#718792;}
[data-bd-today-wide]{grid-column:1/-1;}
[data-bd-timeline]{display:flex;gap:0;position:relative;padding:6px 4px 2px;}
[data-bd-timeline]:before{content:'';position:absolute;left:10px;right:10px;top:14px;height:1px;background:#d9e7ee;}
[data-bd-timeline-item]{position:relative;z-index:1;display:flex;flex:1;flex-direction:column;gap:8px;color:#8aa0a9;font-size:11px;line-height:1.5;}
[data-bd-timeline-item] i{display:block;width:10px;height:10px;border-radius:50%;background:#d9e7ee;border:2px solid #fff;box-sizing:content-box;}
[data-bd-timeline-item][data-on] i{background:#63a6c1;box-shadow:0 0 0 3px rgba(99,166,193,.13);}
[data-bd-timeline-item][data-on]{color:#4f6975;}
[data-bd-run-plan-grid]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;}
[data-bd-run-plan-grid] div{display:flex;flex-direction:column;gap:4px;padding:9px 10px;border-radius:8px;background:#f6fafc;min-width:0;}
[data-bd-run-plan-grid] span{font-size:11px;color:#526d79;}
[data-bd-run-plan-grid] strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#315b6c;font-size:12px;font-weight:600;}
[data-bd-log-summary] p{margin:0;color:#4f6975;font-size:12px;line-height:1.7;}
[data-bd-pet-modal] [data-bd-recovery-copy]>span,
[data-bd-pet-modal] [data-bd-ledger-heading] p,
[data-bd-pet-modal] [data-bd-ledger-number]>span,
[data-bd-pet-modal] [data-bd-ledger-hero]>p,
[data-bd-pet-modal] [data-bd-tok-kpis] small,
[data-bd-pet-modal] [data-bd-ledger-sectionhead]>span,
[data-bd-pet-modal] [data-bd-tok-chip]{color:#526d79;}
[data-bd-companion-settings]{display:flex;flex-direction:column;gap:10px;margin-top:12px;padding-top:14px;border-top:1px solid #d9e7ee;}
[data-bd-pet-reaction]{position:absolute;right:0;top:0;display:flex;align-items:center;gap:4px;max-width:124px;box-sizing:border-box;padding:5px 9px;border-radius:13px 13px 13px 3px;background:#fff8ef;border:1px solid #eed9bf;color:#986027;font-size:16px;box-shadow:0 4px 14px #54320712;animation:bdReactionIn .3s ease-out;pointer-events:none;}
[data-bd-pet-reaction] small{font:500 10px/1.4 'Microsoft YaHei',sans-serif;color:#71523a;white-space:nowrap;}
[data-bd-pet-fish][data-reaction=celebrate] [data-bd-pet-img]{animation:bdFishCelebrate .7s ease-in-out 2;}
[data-bd-pet-fish][data-reaction=curious] [data-bd-pet-img]{animation:bdFishPeek .8s ease-in-out;}
[data-bd-pet-fish][data-reaction=learned] [data-bd-pet-reaction]{background:#edf4ff;border-color:#c5d6ed;color:#4d72a3;}
[data-bd-pet-fish][data-reduced-motion],[data-bd-pet-fish][data-reduced-motion] *{animation:none!important;transition:none!important;}
@keyframes bdReactionIn{from{opacity:0;translate:0 5px}to{opacity:1;translate:0 0}}
@keyframes bdFishCelebrate{0%,100%{transform:rotate(0)}35%{transform:rotate(-6deg) translateY(-5px)}70%{transform:rotate(5deg)}}
@keyframes bdFishPeek{0%,100%{transform:rotate(0)}50%{transform:rotate(-5deg) translateY(-3px)}}
@media(prefers-reduced-motion:reduce){[data-bd-pet-fish],[data-bd-pet-fish] *{animation:none!important;transition:none!important;}}
[data-bd-week-recovery]{display:grid;grid-template-columns:1.05fr .95fr;gap:14px;}
[data-bd-week-card],[data-bd-recovery-card]{display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid #d9e7ee;border-radius:12px;background:#fff;min-width:0;}
[data-bd-week-days]{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:5px;align-items:end;min-height:74px;}
[data-bd-week-day]{display:flex;flex-direction:column;justify-content:flex-end;gap:4px;min-width:0;text-align:center;color:#526d79;font-size:10px;}
[data-bd-week-day] i{display:block;min-height:4px;border-radius:4px 4px 2px 2px;background:#d9e7ee;}
[data-bd-week-day][data-on] i{background:#6ca8bd;}
[data-bd-week-day][data-missing] i{background:repeating-linear-gradient(135deg,#eef3f5,#eef3f5 3px,#dce7eb 3px,#dce7eb 5px);}
[data-bd-week-day] b{font-size:10px;color:#315b6c;overflow:hidden;text-overflow:ellipsis;}
[data-bd-week-themes]{display:flex;gap:5px;flex-wrap:wrap;}
[data-bd-week-themes] span{max-width:100%;padding:3px 7px;border-radius:999px;background:#f2f7f9;color:#56727e;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-week-change]{display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:1px solid #e5edef;}
[data-bd-week-change-row]{display:grid;grid-template-columns:42px minmax(0,1fr);gap:7px;align-items:start;}
[data-bd-week-change-row]>b{font-size:10px;color:#526d79;}
[data-bd-week-change-chips]{display:flex;gap:4px;flex-wrap:wrap;}
[data-bd-week-change-chips] span{padding:2px 6px;border-radius:5px;background:#f4f8fa;color:#55717d;font-size:9px;}
[data-bd-recovery-list]{display:flex;flex-direction:column;gap:7px;}
[data-bd-recovery-row]{display:grid;grid-template-columns:8px minmax(0,1fr) auto;gap:8px;align-items:start;padding:8px 9px;border-radius:8px;background:#f6fafc;}
[data-bd-recovery-row]>i{width:8px;height:8px;margin-top:4px;border-radius:50%;background:#93aab3;}
[data-bd-recovery-row][data-state="running"]>i,[data-bd-recovery-row][data-state="ready"]>i{background:#4ca079;}
[data-bd-recovery-row][data-state="failed"]>i,[data-bd-recovery-row][data-state="interrupted"]>i,[data-bd-recovery-row][data-state="blocked"]>i{background:#d36555;}
[data-bd-recovery-row][data-state="paused"]>i,[data-bd-recovery-row][data-state="held"]>i{background:#d19746;}
[data-bd-recovery-copy]{display:flex;flex-direction:column;gap:2px;min-width:0;}
[data-bd-recovery-copy] strong{font-size:11px;color:#315b6c;}
[data-bd-recovery-copy] span{font-size:10px;line-height:1.45;color:#78909a;overflow-wrap:anywhere;}
[data-bd-pet-modal] [data-bd-ico]{display:none;}
[data-bd-pet-grid],[data-bd-grid2]{grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;min-width:0;}
[data-bd-page-content]>[data-bd-pet-grid],[data-bd-pet-body]>[data-bd-pet-grid]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;align-items:start;}
[data-bd-stack]{display:flex;flex-direction:column;gap:18px;min-width:0;}
[data-bd-pet-modal] [data-bd-sec]{min-width:0;padding:20px 22px;gap:14px;border:1px solid var(--bd-line-soft);border-radius:16px;
  background:var(--bd-paper);box-shadow:var(--bd-shadow);color:var(--bd-fg);}
[data-bd-pet-modal] [data-bd-sec][data-bd-span]{grid-column:1/-1;}
[data-bd-pet-modal] [data-bd-h]{color:var(--bd-fg-3);gap:9px;letter-spacing:.02em;flex-wrap:wrap;font-size:12px;}
[data-bd-pet-modal] [data-bd-h] b{color:var(--bd-fg);font-size:15px;font-weight:600;letter-spacing:.025em;}
[data-bd-pet-modal] [data-bd-h]>[data-bd-ico],[data-bd-pet-modal] [data-bd-settings-head]>[data-bd-ico]{display:block;color:var(--bd-accent);width:18px;height:18px;}
[data-bd-pet-modal] [data-bd-label]{color:#294949;font-size:13px;font-weight:500;line-height:1.55;}
[data-bd-pet-modal] [data-bd-note],[data-bd-pet-modal] [data-bd-kv],
[data-bd-pet-modal] [data-bd-empty],[data-bd-pet-modal] [data-bd-kpi] span{color:var(--bd-fg-3);line-height:1.7;font-size:12px;}
[data-bd-pet-modal] [data-bd-input],[data-bd-pet-card] [data-bd-input]{color:var(--bd-fg);background:#fcfdfb;border:1px solid var(--bd-line);
  padding:8px 11px;max-width:100%;min-width:0;font-size:13px;line-height:1.6;border-radius:10px;
  transition:border-color .15s ease,box-shadow .15s ease;}
[data-bd-pet-modal] [data-bd-input]::placeholder{color:#5d7474;}
[data-bd-pet-modal] [data-bd-input]:hover:not(:disabled){border-color:#86ada3;}
[data-bd-pet-modal] [data-bd-input]:focus,[data-bd-pet-card] [data-bd-input]:focus{border-color:var(--bd-accent);outline:2px solid #8bbdaf;outline-offset:1px;background:white;}
[data-bd-pet-modal] [data-bd-field]{gap:5px;}
[data-bd-pet-modal] textarea{resize:vertical;}
[data-bd-pet-modal] [data-bd-btn],[data-bd-pet-card] [data-bd-btn]{display:inline-flex;align-items:center;justify-content:center;gap:6px;
  color:#285d58;background:#fff;border:1px solid var(--bd-line);line-height:1.5;font-size:13px;max-width:100%;
  border-radius:10px;padding:8px 14px;transition:background-color .16s ease,border-color .16s ease,box-shadow .16s ease;}
[data-bd-pet-modal] [data-bd-btn][data-sm]{padding:6px 11px;font-size:12px;}
[data-bd-pet-modal] [data-bd-btn]:hover:not(:disabled),[data-bd-pet-card] [data-bd-btn]:hover:not(:disabled){background:var(--bd-tint);border-color:#93b8ad;}
[data-bd-pet-modal] [data-bd-btn][data-primary],[data-bd-pet-card] [data-bd-btn][data-primary]{
  background:var(--bd-action,var(--bd-accent));color:#fff;border-color:transparent;font-weight:600;box-shadow:0 2px 5px #1c484117;}
[data-bd-pet-modal] [data-bd-btn][data-primary]:hover:not(:disabled),[data-bd-pet-card] [data-bd-btn][data-primary]:hover:not(:disabled){
  background:var(--bd-action-hover,#1c564d);border-color:transparent;box-shadow:0 3px 9px #1c484125;}
[data-bd-pet-modal] [data-bd-btn]:disabled{opacity:1;color:#617371;background:#ecf0ed;border-color:#dce4df;box-shadow:none;cursor:not-allowed;}
[data-bd-pet-modal] [data-bd-msg]{background:#edf4f8;color:#305671;border:1px solid #c9dde8;padding:10px 13px;font-size:12px;line-height:1.7;border-radius:10px;}
[data-bd-pet-modal] [data-bd-msg][data-warn]{background:#fff4e2;border-color:#ebd6b4;color:#814811;}
[data-bd-pet-modal] [data-bd-msg][data-good]{background:var(--bd-tint);border-color:#bcdace;color:#276753;}
[data-bd-pet-modal] [data-bd-msg]>[data-bd-btn]{margin:4px 0 4px 10px;max-width:calc(100% - 10px);}
[data-bd-pet-modal] [data-bd-badge],[data-bd-pet-card] [data-bd-pet-badge]{background:#e8eeec;color:#456160;border-radius:8px;padding:3px 8px;font-size:11px;line-height:1.5;}
[data-bd-pet-modal] [data-bd-badge][data-live],[data-bd-pet-card] [data-bd-pet-badge][data-live]{background:#d4eee1;color:#24604e;}
[data-bd-pet-modal] [data-bd-badge][data-warn],[data-bd-pet-card] [data-bd-pet-badge][data-warn]{background:#ffeed6;color:#834810;}
[data-bd-pet-modal] [data-bd-badge][data-live]::before,[data-bd-learning-control] b::before{content:'';display:inline-block;vertical-align:middle;margin-right:6px;width:6px;height:6px;border-radius:50%;background:currentColor;}
[data-bd-pet-modal] [data-bd-pre]{color:var(--bd-fg-2);background:#f4f7f5;border:1px solid var(--bd-line-soft);}
[data-bd-pet-modal] [data-bd-sub]{border-color:#cadfd6;margin-left:3px;padding-left:14px;gap:12px;}
[data-bd-pet-modal] [data-bd-sub]>[data-bd-row]{border-bottom-color:var(--bd-line-soft);padding:7px 0;}
[data-bd-pet-modal] [data-bd-sw]{background:#93aaa6;transition:background .18s ease;}
[data-bd-pet-modal] [data-bd-sw][data-on]{background:#327b6c;box-shadow:none;}
[data-bd-pet-modal] [data-bd-readout]{background:#edf4f0;border-color:var(--bd-line-soft);padding:13px;grid-template-columns:repeat(3,minmax(0,1fr));text-align:center;}
[data-bd-pet-modal] [data-bd-readout]>div+div{border-left:1px solid #d4e2dc;}
[data-bd-pet-modal] [data-bd-readout] b,[data-bd-pet-modal] [data-bd-kpi] b{color:#214f49;font-size:15px;}
[data-bd-pet-modal] [data-bd-readout] span{color:var(--bd-fg-3);font-size:11px;}
[data-bd-run-state]>[data-bd-badge]{align-self:flex-start;}
[data-bd-pet-modal] [data-bd-run-state-note][role=alert]{color:#82471e;}
[data-bd-persona-card] textarea[data-bd-input]{background:#fbfcf8;padding:13px 15px;line-height:1.8;}
[data-bd-persona-card]>[data-bd-note]+[data-bd-note]{margin-top:-8px;}
[data-bd-pet-modal] [data-bd-source] a{color:#086eaa;}
[data-bd-pet-modal] [data-bd-example]{background:#eef8fd;color:#365b75;border-color:#328ec2;}
[data-bd-pet-modal] [data-bd-qr] img{box-sizing:border-box;width:160px;height:160px;object-fit:contain;}
[data-bd-pet-modal] [data-bd-kv]{overflow-wrap:anywhere;}
[data-bd-pet-modal] [data-bd-actline] time{color:#4b6c83;}
[data-bd-pet-modal] [data-bd-actline][data-kind="round"] span{color:#0879b1;}
[data-bd-pet-modal] [data-bd-actline][data-kind="start"] span{color:#256447;}
[data-bd-pet-modal] [data-bd-actline][data-kind="fail"] span{color:#a63838;}
[data-bd-pet-modal] [data-bd-logrow][data-t="error"] [data-bd-logevent]{color:#a63838;}
[data-bd-pet-modal] [data-bd-logrow][data-t="start"] [data-bd-logevent]{color:#256447;}
[data-bd-pet-modal] [data-bd-logrow][data-t="note"] [data-bd-logevent]{color:#276f8b;}
[data-bd-pet-modal] [data-bd-logevent]{white-space:normal;overflow-wrap:anywhere;line-height:1.7;}
[data-bd-pet-modal] :focus-visible,[data-bd-pet-card] :focus-visible{outline:2px solid #287564;outline-offset:2px;}
[data-bd-pet-card]{background:var(--bd-paper);border-color:var(--bd-line);box-shadow:0 14px 40px #153e3824;}
[data-bd-pet-cardhead]{color:#4b6c83;border-bottom-color:#c9e0ef;}
[data-bd-pet-cardhead] b,[data-bd-pet-kv] b{color:#163b55;}
[data-bd-pet-cardhead] span,[data-bd-pet-item] span i,[data-bd-pet-kv] span,[data-bd-pet-logline] time{color:#4b6c83;}
[data-bd-pet-item]:hover:not(:disabled){background:#d7eefb;}
[data-bd-pet-sep]{background:#c5deed;}
[data-bd-pet-logline][data-t="start"] span{color:#256447;}
[data-bd-pet-logline][data-t="stop"] span{color:#4b6c83;}
[data-bd-pet-logline][data-t="error"] span{color:#a63838;}
[data-bd-pet-logline][data-t="note"] span{color:#0879b1;}
[data-bd-pet-item] [data-bd-ico]{color:#4d788a;background:transparent;}
/* ═══════════ 独立 token 账本：海盐蓝 / 暖白 / 编辑式数字排版 ═══════════ */
[data-bd-ledger]{gap:20px;}
[data-bd-ledger-heading]{display:flex;align-items:center;justify-content:space-between;gap:16px;}
[data-bd-eyebrow]{font-family:'Cascadia Code','Consolas',monospace;font-size:10px;letter-spacing:.16em;color:#526d79;}
[data-bd-ledger-heading] h2{font-family:'Noto Serif SC','Source Han Serif SC','SimSun',serif;font-size:27px;line-height:1.35;font-weight:600;letter-spacing:.035em;color:#173f52;margin:7px 0 5px;}
[data-bd-ledger-heading] p{font-size:12px;color:#617882;margin:0;}
[data-bd-ledger-summary]{padding:25px 28px 18px;border:1px solid #cadde3;border-top:3px solid #216b87;border-radius:3px 3px 12px 12px;background:#fffefb;
  display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);column-gap:28px;row-gap:22px;}
[data-bd-ledger-hero]{min-width:0;}
[data-bd-ledger-label]{font-size:12px;font-weight:600;letter-spacing:.06em;color:#506f7d;}
[data-bd-ledger-number]{display:flex;align-items:baseline;gap:9px;flex-wrap:wrap;min-width:0;margin:9px 0 13px;}
[data-bd-ledger-number] b{font:600 clamp(32px,4.3vw,48px)/1.04 'Bahnschrift','DIN Alternate','Cascadia Code',sans-serif;letter-spacing:-.035em;color:#184d65;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}
[data-bd-ledger-number]>span{font:10px/1.5 'Cascadia Code','Consolas',monospace;color:#708790;}
[data-bd-ledger-meta]{display:flex;align-items:center;flex-wrap:wrap;gap:9px;font-size:10px;color:#5c7783;}
[data-bd-ledger-hero] p{font-size:10px;color:#6b8089;margin:11px 0 0;}
[data-bd-tok-kpis]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;align-self:center;border-left:1px solid #e0e9eb;padding-left:28px;}
[data-bd-tok-kpis]>div{min-width:0;}
[data-bd-tok-kpis] span{display:block;font-size:11px;color:#587381;}
[data-bd-tok-kpis] b{display:block;font:600 21px/1.35 'Bahnschrift','DIN Alternate','Cascadia Code',sans-serif;color:#254f62;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;margin:7px 0 4px;}
[data-bd-tok-kpis] small{display:block;font-size:9px;color:#75868d;line-height:1.5;}
[data-bd-ledger-budget]{grid-column:1/-1;border-top:1px solid #e3ebed;padding-top:13px;}
[data-bd-ledger-budget] [data-bd-row]{font-size:10px;color:#627b87;margin-bottom:7px;}
[data-bd-ledger-budget] b{font-variant-numeric:tabular-nums;color:#32596b;}
[data-bd-tok-bar]{height:5px;border-radius:99px;background:#e7eff2;overflow:hidden;}
[data-bd-tok-bar] i{display:block;height:100%;border-radius:99px;background:#367b96;transition:width .4s ease;}
[data-bd-ledger-budget] p{font-size:10px;color:#6d818b;line-height:1.5;margin:8px 0 0;}
[data-bd-ledger-sectionhead]{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px;}
[data-bd-ledger-sectionhead] h3{font-size:13px;font-weight:600;margin:0;color:#224e63;letter-spacing:.03em;}
[data-bd-ledger-sectionhead]>span{font-size:10px;color:#6a828d;}
[data-bd-ledger-trend]{padding:0 4px;}
[data-bd-tok-days]{display:flex;gap:10px;height:76px;}
[data-bd-tok-days]>div{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;gap:7px;height:100%;}
[data-bd-tok-daytrack]{width:100%;height:54px;display:flex;align-items:flex-end;justify-content:center;}
[data-bd-tok-days] i{display:block;width:100%;max-width:28px;border-radius:3px 3px 0 0;background:#568fa5;min-height:2px;}
[data-bd-tok-days]>div[data-zero] i{background:#dbe7eb;}
[data-bd-tok-days] span{font:9px/1 'Bahnschrift','Consolas',sans-serif;color:#718994;white-space:nowrap;}
[data-bd-tok-list]{border-top:1px solid #cbdde4;border-bottom:1px solid #cbdde4;max-height:265px;overflow:auto;scrollbar-width:thin;}
[data-bd-tokrow]{display:flex;align-items:center;gap:14px;padding:12px 4px;font-size:11px;line-height:1.5;border-bottom:1px solid #e0e9ec;}
[data-bd-tokrow]:last-child{border-bottom:0;}
[data-bd-tokrow]:hover{background:#f0f6f7;}
[data-bd-tokrow] time{flex:none;width:54px;font:10px/1.5 'Bahnschrift','Consolas',sans-serif;font-variant-numeric:tabular-nums;color:#78909a;}
[data-bd-tok-task]{flex:1;min-width:0;}
[data-bd-tok-task] strong{display:block;font-weight:500;color:#305265;}
[data-bd-tok-task]>span{display:block;margin-top:3px;font-size:9px;color:#758994;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-tok-amount]{text-align:right;flex:none;min-width:126px;}
[data-bd-tok-amount] em{display:block;font:600 16px/1.4 'Bahnschrift','Consolas',sans-serif;font-variant-numeric:tabular-nums;color:#225b73;font-style:normal;}
[data-bd-tok-amount] em[data-unknown]{font-family:inherit;font-size:12px;color:#8c734e;}
[data-bd-tok-amount] small{font-size:9px;color:#7b8d95;}
[data-bd-tok-chip]{flex:none;font-size:10px;font-style:normal;padding:3px 8px;border-radius:5px;background:#e9f2f5;color:#4b7485;white-space:nowrap;}
[data-bd-tok-chip][data-warn]{background:#f7efdf;color:#8a6b38;}
[data-bd-tok-empty]{padding:24px 12px;text-align:center;font-size:11px;color:#69818c;line-height:1.6;}
[data-bd-ledger-footnote]{font-size:10px;color:#758892;line-height:1.7;margin:-6px 0 0;}
[data-bd-ledger-controls]{border:1px solid #d6e3e7;border-radius:10px;background:#f1f6f6;padding:17px 18px;}
[data-bd-ledger-controls] [data-bd-row]{align-items:flex-end;}
[data-bd-ledger-controls] label{max-width:360px;}
[data-bd-pet-modal] [data-bd-danger]{background:transparent;color:#97665b;border-color:#d9c3bb;}
[data-bd-ledger-focus]{gap:9px;}
[data-bd-ledger-focus] [data-bd-ledger-heading] h2{font-size:24px;margin:4px 0;}
[data-bd-ledger-focus] [data-bd-ledger-summary]{padding:18px 24px 12px;row-gap:12px;}
[data-bd-ledger-focus] [data-bd-ledger-number]{margin:7px 0 10px;}
[data-bd-ledger-focus] [data-bd-ledger-number] b{font-size:42px;}
[data-bd-ledger-focus] [data-bd-ledger-hero] p{margin-top:7px;}
[data-bd-ledger-focus] [data-bd-ledger-budget]{padding-top:10px;}
[data-bd-ledger-focus] [data-bd-ledger-sectionhead]{margin-bottom:8px;}
[data-bd-ledger-focus] [data-bd-tok-days]{height:65px;}
[data-bd-ledger-focus] [data-bd-tok-daytrack]{height:45px;}
[data-bd-ledger-focus] [data-bd-tok-list]{max-height:none;overflow:visible;}
[data-bd-ledger-focus] [data-bd-tokrow]{padding-top:8px;padding-bottom:8px;}
[data-bd-ledger-focus] [data-bd-ledger-footnote]{margin:0;}
/* 头像与页眉插画分层。 */
[data-bd-settings-mark] [data-bd-settings-avatar]{width:100%;height:100%;border-radius:inherit;object-fit:cover;display:block;}

@media(max-width:660px){
  [data-bd-pet-mask]{padding:8px;}
  [data-bd-pet-modal]{height:calc(100dvh - 16px);border-radius:15px;}
  [data-bd-settings-head]{padding:15px 14px 12px;}
  [data-bd-pet-tabs]{padding:0 9px;}
  [data-bd-pet-tab]{padding:10px 9px;}
  [data-bd-pet-body]{padding:20px 14px 24px;}
  [data-bd-today-hero]{padding:18px;min-height:132px;}
  [data-bd-today-hero] h1{font-size:21px;}
  [data-bd-today-fish]{width:68px;height:68px;font-size:38px;}
  [data-bd-today-grid]{grid-template-columns:minmax(0,1fr);}
  [data-bd-today-wide]{grid-column:auto;}
  [data-bd-run-plan-grid]{grid-template-columns:repeat(2,minmax(0,1fr));}
  [data-bd-week-recovery]{grid-template-columns:minmax(0,1fr);}
  [data-bd-page-content]>[data-bd-pet-grid],[data-bd-pet-body]>[data-bd-pet-grid]{columns:1;}
  [data-bd-pet-grid],[data-bd-grid2]{grid-template-columns:minmax(0,1fr);}
  [data-bd-pet-modal] [data-bd-sec]{padding:20px 17px;}
  [data-bd-pet-modal] [data-bd-sub]{margin-left:0;padding-left:10px;}
  [data-bd-ledger-summary]{grid-template-columns:minmax(0,1fr);padding:22px 18px 17px;gap:20px;}
  [data-bd-tok-kpis]{grid-template-columns:repeat(3,minmax(0,1fr));padding:17px 0 0;border-left:0;border-top:1px solid #e0e9eb;gap:10px;}
  [data-bd-tok-kpis] b{font-size:17px;}
  [data-bd-ledger-heading]{align-items:flex-start;gap:10px;}
  [data-bd-ledger-heading] h2{font-size:24px;}
  [data-bd-ledger-heading] [data-bd-btn]{padding:7px 10px;font-size:11px;}
  [data-bd-eyebrow]{font-size:8px;letter-spacing:.1em;}
  [data-bd-tok-days]{gap:5px;}
  [data-bd-tok-days] span{font-size:8px;}
  [data-bd-tok-days]>div:nth-child(even):not(:last-child)>span{visibility:hidden;}
  [data-bd-tokrow]{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:5px 12px;padding:13px 1px;}
  [data-bd-tokrow] time{grid-column:1;grid-row:2;width:auto;font-size:9px;}
  [data-bd-tok-task]{grid-column:1;grid-row:1;}
  [data-bd-tok-task]>span{max-width:100%;}
  [data-bd-tok-amount]{grid-column:2;grid-row:1;min-width:0;}
  [data-bd-tok-amount] small{font-size:8px;}
  [data-bd-tokrow]>[data-bd-tok-chip]{grid-column:2;grid-row:2;justify-self:end;font-size:9px;}
  [data-bd-ledger-controls]{padding:18px 14px;}
}

/* 主目录沿用三个分组和六个入口。窄屏改为上方导航。 */
[data-bd-settings-layout]{display:grid;grid-template-columns:193px minmax(0,1fr);flex:1;min-height:0;}
[data-bd-settings-layout]>[data-bd-pet-tabs]{min-width:0;}
[data-bd-pet-modal]>[data-bd-pet-tabs]{flex-direction:row;align-items:center;padding:10px 18px;border-bottom:1px solid var(--bd-line-soft);}
[data-bd-pet-tabs]{display:flex;flex-direction:column;align-items:stretch;gap:5px;padding:22px 13px 16px;border-right:1px solid #dbe6df;background:linear-gradient(175deg,#edf4ef,#e7f1ed);overflow:auto;scrollbar-width:thin;min-height:0;}
[data-bd-nav-group]{display:flex;align-items:center;gap:10px;font-size:11px;letter-spacing:.12em;color:#536f69;padding:17px 13px 4px;}
[data-bd-nav-group]::after{content:'';flex:1;height:1px;background:#ccddd6;}
[data-bd-nav-group]:first-child{padding-top:0;}
[data-bd-pet-tab]{position:relative;display:flex;flex:none;flex-direction:column;align-items:flex-start;justify-content:center;gap:3px;white-space:normal;text-align:left;min-height:59px;padding:10px 15px;border-radius:12px;border:1px solid transparent;font-size:14px;line-height:1.45;color:#2d514e;font-weight:600;transition:background .16s ease,border-color .16s ease;}
[data-bd-pet-tab] small{font-size:11px;font-weight:400;letter-spacing:.02em;color:#536c69;}
[data-bd-pet-tab]:hover{background:#ffffff91;}
[data-bd-pet-tab][data-on]{background:#fffef9;border-color:#d3e4db;color:#1a6558;box-shadow:0 3px 10px #204e4110;}
[data-bd-pet-tab][data-on]::before{content:'';position:absolute;left:-1px;top:25%;height:50%;width:3px;background:#398375;border-radius:6px;}
[data-bd-nav-foot]{margin-top:auto;padding:20px 10px 6px;color:#4f766e;font:italic 15px/1.7 var(--bd-display);letter-spacing:.06em;text-align:center;}
[data-bd-nav-foot] svg{display:block;width:86px;margin:0 auto 4px;color:#729e95;}
[data-bd-settings-main]{display:flex;flex-direction:column;min-width:0;min-height:0;}
[data-bd-segments]{display:inline-flex;align-self:flex-start;gap:4px;padding:4px;border:1px solid var(--bd-line-soft);border-radius:12px;background:#eaf0eb;max-width:100%;box-sizing:border-box;flex-wrap:wrap;}
[data-bd-segments] button{border:0;border-radius:8px;padding:7px 15px;color:var(--bd-fg-2);background:transparent;font:inherit;font-size:13px;min-height:34px;cursor:pointer;}
[data-bd-segments] button:hover:not(:disabled){color:#1c6056;background:#ffffff91;}
[data-bd-segments] button[aria-pressed="true"]{background:var(--bd-paper);color:#185f54;font-weight:600;box-shadow:0 1px 5px #233d4a17;}
[data-bd-workbench-subnav]{width:100%;display:flex;gap:24px;margin-bottom:19px;padding:0;border:0;border-bottom:1px solid var(--bd-line-soft);border-radius:0;background:none;}
[data-bd-workbench-subnav] button{font-size:14px;border-radius:0;padding:0 4px 10px;}
[data-bd-workbench-subnav] button[aria-pressed="true"]{background:none;box-shadow:inset 0 -2px var(--bd-accent);}
[data-bd-pet-modal] [data-bd-learn-list]{height:360px;min-height:180px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:2px 7px 2px 0;}
[data-bd-pet-modal] [data-bd-learn-list]>[data-bd-sec]{padding:17px;flex:none;background:#f9fbfa;}
[data-bd-list-empty]{display:grid;place-items:center;height:360px;min-height:180px;border:1px dashed #d6e3e6;border-radius:9px;color:#79909a;font-size:11px;}
[data-bd-pet-modal] [data-bd-settings-log],[data-bd-pet-modal] [data-bd-act]{height:clamp(240px,42vh,420px);max-height:none;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;}
[data-bd-pet-modal] [data-bd-logrow]{padding:10px 13px;border-bottom:1px solid #e4ebed;}
[data-bd-pet-modal] [data-bd-logrow]:last-child{border-bottom:0;}
[data-bd-pet-modal] [data-bd-logevent]{font-size:12px;}
[data-bd-pet-modal] [data-bd-soul]{max-height:240px;overflow:auto;overscroll-behavior:contain;}
[data-bd-advanced]{border-top:1px solid #e0e9eb;padding-top:13px;}
[data-bd-advanced]>summary,[data-bd-memory]>summary{cursor:pointer;color:#385e59;font-size:12px;line-height:1.7;}
[data-bd-advanced]>summary::marker,[data-bd-memory]>summary::marker{color:#5b877f;}
[data-bd-advanced]>div{display:flex;flex-direction:column;gap:13px;padding-top:15px;}
[data-bd-memory]{display:block!important;}
[data-bd-memory]>summary{font-size:13px;font-weight:600;color:#244e62;}
[data-bd-memory][open]>summary{margin-bottom:18px;}
[data-bd-memory]>[data-bd-pet-grid]{margin:16px 0;}
[data-bd-memory]>[data-bd-pet-grid]>[data-bd-sec]{padding:12px!important;gap:9px!important;}
[data-bd-memory]>[data-bd-note]{margin-top:10px;}
[data-bd-memory-overview]{background:linear-gradient(135deg,#fffdf9 0%,#f5fafb 100%)!important;}
[data-bd-memory-grid]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px;}
[data-bd-memory-tile]{display:flex;flex-direction:column;gap:5px;min-width:0;padding:10px;border:1px solid #dce8ec;border-radius:9px;background:rgba(255,255,255,.72);}
[data-bd-memory-tile] strong{font-size:12px;color:#2a5668;}
[data-bd-memory-tile] span{font-size:10px;line-height:1.5;color:#718792;min-height:30px;}
[data-bd-memory-detail]{margin-top:2px;border-top:1px solid #e1ebee;padding-top:8px;}
[data-bd-memory-detail]>summary{cursor:pointer;color:#4d7384;font-size:12px;font-weight:600;}
[data-bd-memory-trends]{display:flex;flex-direction:column;gap:5px;margin-top:9px;}
[data-bd-memory-trend]{display:grid;grid-template-columns:minmax(90px,1fr) auto auto;gap:8px;align-items:center;padding:6px 8px;border-radius:7px;background:#f6fafc;color:#496875;font-size:11px;}
[data-bd-memory-trend] b{font-size:10px;font-weight:500;color:#6c8792;}
[data-bd-memory-trend] em{font-style:normal;font-size:9px;color:#b17640;}
[data-bd-memory-quotes]{display:flex;flex-direction:column;gap:4px;margin-top:10px;}
[data-bd-memory-quotes] blockquote{margin:0;padding:6px 8px;border-left:2px solid #e1a07e;color:#5b7079;font-size:11px;line-height:1.5;background:#fffaf7;}
[data-bd-memory-results]{display:flex;flex-direction:column;gap:9px;min-height:120px;max-height:380px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:3px 5px 3px 0;}
[data-bd-memory-result]{display:flex;flex-direction:column;gap:6px;border:1px solid #dae6ec;border-radius:9px;padding:12px;background:#fbfdfe;}
[data-bd-memory-result] p{margin:0;color:#355c6d;font-size:12px;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere;}
[data-bd-memory-result] time{white-space:nowrap;}
[data-bd-memory-result]:focus-within{border-color:#8fb5c9;}
@media(max-width:650px){
 [data-bd-memory-grid]{grid-template-columns:repeat(2,minmax(0,1fr));}
 [data-bd-memory-tile] span{min-height:24px;}
 [data-bd-memory-trend]{grid-template-columns:1fr auto;}
 [data-bd-memory-trend] em{grid-column:2;grid-row:1;}
 [data-bd-memory-overview] [data-bd-kpi]{gap:7px;}
 [data-bd-memory-result] time{width:100%;}
 [data-bd-memory-results]{max-height:340px;}
}
[data-bd-pet-card]{backdrop-filter:none;-webkit-backdrop-filter:none;}
[data-bd-pet-card][data-bd-menu]{--bd-card-width:min(252px,calc(100vw - 20px));overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;}
[data-bd-menu] [data-bd-pet-cardhead]{padding:13px 15px;color:#748a95;}
[data-bd-menu] [data-bd-pet-item]{padding:10px 15px;gap:12px;font-size:12px;min-height:38px;}
[data-bd-menu] [data-bd-pet-item] span i{font-size:9px;margin-top:3px;}
[data-bd-menu] [data-bd-pet-cardhead] span{font-size:9px;}
[data-bd-menu] [data-bd-pet-sep]{margin:5px 14px;background:#e0e9eb;}
[data-bd-menu-token]{padding:12px 15px 14px;border-top:1px solid #dce7eb;background:#eef4f4;}
[data-bd-menu-token]>div{display:flex;justify-content:space-between;align-items:baseline;gap:12px;}
[data-bd-menu-token] span{font-size:10px;color:#65818d;}
[data-bd-menu-token] b{font:600 17px/1.3 'Bahnschrift','Consolas',sans-serif;color:#265970;font-variant-numeric:tabular-nums;}
[data-bd-menu-token] small{display:block;margin-top:4px;font-size:9px;line-height:1.5;color:#7a9199;}
[data-bd-menu-attention]{display:block;padding:6px 8px;margin-bottom:6px;border-radius:8px;background:#fff0d6;color:#805311;font-size:10.5px;line-height:1.5;}
@media(max-width:760px){
 [data-bd-settings-layout]{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);}
 [data-bd-pet-tabs]{flex-direction:row;gap:5px;padding:7px 12px;overflow-x:auto;overflow-y:hidden;border-right:0;border-bottom:1px solid #dbe5e8;}
 [data-bd-nav-group],[data-bd-nav-foot],[data-bd-pet-tab] small,[data-bd-pet-tab][data-on]::before{display:none;}
 [data-bd-pet-tab][data-on]{box-shadow:inset 0 -2px var(--bd-accent);}
 [data-bd-coast]{max-width:70%;height:auto;}
 [data-bd-pet-tab]{min-height:38px;padding:7px 10px;white-space:nowrap;font-size:13px;align-items:center;}
 [data-bd-pet-body]{padding:22px 18px;}
 [data-bd-pghead] b{font-size:22px;}
 [data-bd-pghead] p{font-size:12px;}
}
@media(max-width:660px){
 [data-bd-page-content]>[data-bd-pet-grid],[data-bd-pet-body]>[data-bd-pet-grid]{grid-template-columns:minmax(0,1fr);}
 [data-bd-settings-head]{padding:15px 18px;}
 [data-bd-settings-title] b{font-size:18px;}
 [data-bd-pet-modal] [data-bd-learn-list],[data-bd-list-empty]{height:320px;}
 [data-bd-pet-modal] [data-bd-sec]{padding:18px 16px;}
}

/* Aligned rows keep the four daily cards on a shared baseline. */
[data-bd-page-content]>[data-bd-basic-grid]{align-items:stretch;}
[data-bd-basic-grid]>[data-bd-sec]{height:auto;box-sizing:border-box;}
[data-bd-basic-grid]>[data-bd-sec]>[data-bd-row]:last-child{margin-top:auto;padding-top:3px;}
[data-bd-basic-grid]>[data-bd-basic-card="pet"]{align-self:start;}
[data-bd-basic-grid]>[data-bd-basic-card="pet"]>[data-bd-row]:last-child{margin-top:0;padding-top:0;}
[data-bd-basic-grid]>[data-bd-sec]>textarea{height:132px;min-height:132px;}
[data-bd-basic-grid]>[data-bd-sec]:first-child>textarea{flex:1;}
/* The shelf uses the same warm paper as the workbench, with bounded scrolling. */
[data-bd-sticker-controls]{align-items:stretch!important;}
[data-bd-sticker-controls]>[data-bd-sec]>[data-bd-btn]{margin-top:auto;align-self:flex-start;}
[data-bd-sticker-number]{display:flex;align-items:center;justify-content:space-between;gap:12px;border-bottom:1px solid #e5ecee;padding:7px 0;font-size:11px;color:#4c6b7b;}
[data-bd-sticker-number]>span:last-child{display:flex;align-items:center;gap:7px;flex:none;}
[data-bd-sticker-number] [data-bd-input]{width:88px;text-align:right;}
[data-bd-sticker-number] small{color:#7c909a;width:20px;font-size:10px;}
[data-bd-sticker-count]{font-size:10px;color:#738b96;font-variant-numeric:tabular-nums;}
[data-bd-sticker-list]{height:440px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;border-top:1px solid #dbe5e8;border-bottom:1px solid #dbe5e8;padding:15px 5px 15px 0;box-sizing:border-box;}
[data-bd-sticker-grid]{display:grid;grid-template-columns:repeat(auto-fill,minmax(128px,1fr));gap:13px;align-items:start;}
[data-bd-sticker-item]{min-width:0;overflow:hidden;background:#f8faf7;border:1px solid #dee7e5;border-radius:9px;}
[data-bd-sticker-open]{display:block;width:100%;padding:0;border:0;background:transparent;cursor:pointer;}
[data-bd-sticker-thumb]{display:grid;place-items:center;aspect-ratio:1;overflow:hidden;background:repeating-conic-gradient(#f0f4f2 0% 25%,#fafcf9 0% 50%) 50% / 18px 18px;color:#879991;font-size:10px;}
[data-bd-sticker-thumb] img{display:block;width:100%;height:100%;object-fit:contain;}
[data-bd-sticker-caption]{display:flex;flex-direction:column;gap:5px;padding:11px 10px 8px;min-width:0;}
[data-bd-sticker-caption] b{font-size:11px;font-weight:500;color:#365b69;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
[data-bd-sticker-caption] small{font-size:9px;color:#879892;}
[data-bd-sticker-itemfoot]{display:flex;align-items:center;gap:5px;min-height:29px;padding:0 8px 9px;font-size:9px;color:#7a8f8c;}
[data-bd-sticker-itemfoot]>span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-pet-modal] [data-bd-sticker-itemfoot] [data-bd-btn]{font-size:9px;padding:3px 6px;color:#8a6e63;background:transparent;border-color:#decfc6;}
[data-bd-sticker-item][data-pending]{border-color:#d9bd83;background:#fffcf3;}
[data-bd-sticker-status]{color:#8e682b!important;}
[data-bd-sticker-reviewbar]{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:11px 13px;border:1px solid #e1cea6;border-left:3px solid #c49b53;border-radius:7px;background:#fffcf3;color:#765a30;font-size:11px;line-height:1.7;}
[data-bd-sticker-reviewbar]>span{flex:1 1 190px;}
[data-bd-sticker-reviewactions]{display:flex;flex-wrap:wrap;gap:5px;}
[data-bd-pet-modal] [data-bd-sticker-reviewactions] [data-bd-btn]{font-size:10px;padding:5px 9px;}
[data-bd-sticker-item]>[data-bd-sticker-reviewactions]{padding:0 8px 10px;}
[data-bd-pet-modal] [data-bd-sticker-reviewactions] [data-primary]{color:#355a85;background:#e5efff;border-color:#bfd3ed;}
[data-bd-sticker-empty]{display:grid;place-items:center;height:100%;text-align:center;font-size:11px;color:#7b9095;line-height:1.8;padding:20px;box-sizing:border-box;}
[data-bd-sticker-detail]{display:grid;grid-template-columns:144px minmax(0,1fr);gap:19px;padding:17px;background:#f4f7fc;border:1px solid #d4dfed;border-radius:9px;color:#44617d;}
[data-bd-sticker-detail] p{font-size:11px;line-height:1.7;overflow-wrap:anywhere;margin:8px 0;}
[data-bd-sticker-detail] [data-bd-sticker-thumb]{border-radius:7px;}
[data-bd-sticker-detail] [data-bd-grow]{overflow-wrap:anywhere;}
[data-bd-sticker-form]{display:flex;flex-direction:column;gap:14px;padding-top:14px;}
[data-bd-sticker-form]>[data-bd-btn]{align-self:flex-start;}
[data-bd-sticker-upload]{display:grid;grid-template-columns:112px minmax(0,1fr);gap:18px;align-items:start;}
[data-bd-sticker-upload-preview]{aspect-ratio:1;display:grid;place-items:center;overflow:hidden;border:1px dashed #b4cbd0;border-radius:9px;background:#f2f6f2;color:#76918f;font-size:11px;}
[data-bd-sticker-upload-preview] img{width:100%;height:100%;object-fit:contain;}
[data-bd-sticker-upload-fields]{display:flex;flex-direction:column;gap:12px;min-width:0;}
[data-bd-sticker-upload-fields] input[type="file"]{width:100%;box-sizing:border-box;font-size:11px;}
[data-bd-sticker-upload-fields] input[type="file"]::file-selector-button{border:1px solid #c5d8df;border-radius:6px;background:#f7faf9;color:#345e71;padding:6px 9px;margin-right:9px;cursor:pointer;}
[data-bd-sticker-fileinfo]{color:#527a78;overflow-wrap:anywhere;font-size:11px;line-height:1.7;}
@media(max-width:500px){[data-bd-sticker-upload]{grid-template-columns:minmax(0,1fr);gap:12px;}[data-bd-sticker-upload-preview]{width:88px;}}
/* Quiet, page-scoped additions to the existing paper workbench. */
[data-bd-learning-setup]{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,305px),1fr));gap:15px;align-items:stretch;}
[data-bd-learning-model]>[data-bd-row]{align-items:end;}
[data-bd-learning-model]>[data-bd-note]{margin-top:6px;}
[data-bd-learning-control]{background:var(--bd-tint);border-radius:12px;padding:12px 15px;flex-wrap:wrap;}
[data-bd-learning-control]>div{flex:1 1 155px;}
[data-bd-learning-control] b{font-size:14px;color:#246550;}
[data-bd-learning-control][data-paused]{background:#fbf2e2;}
[data-bd-learning-control][data-paused] b{color:#8f531b;}
[data-bd-pet-modal] [data-bd-full-queue]{color:#804812;line-height:1.7;background:#fff4e2;padding:9px 12px;border-radius:9px;}
[data-bd-learn-history]{padding-left:12px;border-left:2px solid #bdd5cb;}
[data-bd-learn-history]+[data-bd-learn-history]{margin-top:-10px;}
[data-bd-autonomy-metrics]{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:10px 0;padding:14px 0;background:#f0f5f1;border-radius:12px;}
[data-bd-autonomy-metrics]>span{display:flex;flex-direction:column;align-items:center;gap:4px;font-size:12px;color:#45635e;}
[data-bd-autonomy-metrics]>span+span{border-left:1px solid #d2e2da;}
[data-bd-autonomy-metrics] b{font:600 23px/1.2 'Bahnschrift','Segoe UI',sans-serif;color:#275f57;font-variant-numeric:tabular-nums;}
@media(max-width:600px){
 [data-bd-autonomy-metrics]{grid-template-columns:repeat(auto-fit,minmax(55px,1fr));padding:11px 0;}
 [data-bd-autonomy-metrics]>span{font-size:11px;text-align:center;}
 [data-bd-autonomy-metrics] b{font-size:19px;}
 [data-bd-learning-setup]{gap:9px;}
 [data-bd-pet-modal] [data-bd-persona-card] textarea{height:178px;}
 [data-bd-pet-modal] [aria-label="学习工作区"]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;width:100%;}
 [data-bd-pet-modal] [aria-label="学习工作区"] button{padding:6px 1px;}
 [data-bd-pet-modal] [data-bd-readout]{padding:11px 5px;gap:2px;}
 [data-bd-pet-modal] [data-bd-readout] b{font-size:13px;}
}
[data-bd-inbox-list]{display:flex;flex-direction:column;max-height:310px;overflow:auto;overscroll-behavior:contain;}
[data-bd-inbox-item]{padding:12px 0;border-bottom:1px solid #e0e9e8;min-width:0;}
[data-bd-inbox-item]:last-child{border-bottom:0;}
[data-bd-inbox-item] p{margin:7px 0;font-size:12px;line-height:1.7;overflow-wrap:anywhere;white-space:pre-wrap;}
[data-bd-journal-paper]{border:1px solid #dce5df;border-left:3px solid #78a59b;border-radius:7px;background:#fbfcf6;padding:20px;max-height:430px;overflow:auto;overscroll-behavior:contain;}
[data-bd-journal-paper] pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:Georgia,'Noto Serif SC','Songti SC',serif;font-size:13px;line-height:1.95;color:#36564e;}
[data-bd-journal-paper] h2{font-family:Georgia,'Noto Serif SC','Songti SC',serif;font-size:21px;line-height:1.5;color:#38594e;margin:0 0 18px;font-weight:500;}
[data-bd-journal-paper] h3{font-size:14px;line-height:1.7;margin:22px 0 9px;color:#365b57;}
[data-bd-journal-paper] p,[data-bd-journal-paper] blockquote{font-family:Georgia,'Noto Serif SC','Songti SC',serif;font-size:13px;line-height:1.95;color:#42625a;margin:11px 0;overflow-wrap:anywhere;}
[data-bd-journal-paper] a{color:#387f84;text-decoration:underline;text-underline-offset:3px;}
[data-bd-evidence]{margin:4px 0;padding:8px 11px;border-left:2px solid #a9c7bd;background:#f2f7f1;font-size:11px;line-height:1.75;overflow-wrap:anywhere;}
[data-bd-health],[data-bd-reader]{border:1px solid #ccdfed;border-radius:12px;background:#fff;color:#204457;min-width:0;overflow-wrap:anywhere;line-height:1.6;}
[data-bd-task-alert]{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;padding:10px 16px;font-size:12px;background:#fff5e4;color:#7a4609;border-radius:12px 12px 0 0;}
[data-bd-task-alert]>div{flex:1 1 220px;}
[data-bd-task-alert] strong{margin-right:10px;}
[data-bd-health][data-tone=stop] [data-bd-task-alert]{background:#fff0ec;color:#8f3019;}
[data-bd-task-details]>summary{padding:12px 16px;cursor:pointer;font-size:13px;color:#254d66;}
[data-bd-task-details]>summary span{margin-left:12px;color:#44637a;font-size:12px;}
[data-bd-task-body]{padding:0 16px 15px;}
[data-bd-task-body] p,[data-bd-reader] p{margin:3px 0;color:#365d6b;font-size:12px;line-height:1.7;white-space:pre-wrap;}
[data-bd-task-body] [data-bd-row]{margin-top:10px;}
[data-bd-reader]{padding:19px 22px;display:grid;grid-template-columns:minmax(0,1fr);gap:13px;scroll-margin:14px;}
[data-bd-reader]>[data-bd-row]>b{font-size:17px;}
[data-bd-reader]:focus-visible,[data-bd-task-details] summary:focus-visible{outline:2px solid #0d696b;outline-offset:2px;}
[data-bd-read-group],[data-bd-local-entry]{display:grid;gap:10px;grid-template-columns:minmax(0,1fr);}
[data-bd-reader] [data-bd-row]{display:flex;gap:9px;align-items:center;flex-wrap:wrap;}
[data-bd-quote]{padding:12px 16px;border-left:3px solid #168375;background:#edf7f3;border-radius:0 10px 10px 0;}
[data-bd-quote] span,[data-bd-read-group] [data-bd-row]>span{font-size:12px;color:#346458;}
[data-bd-quote] blockquote{margin:5px 0 0;color:#11394a;font:600 18px/1.6 'Noto Serif SC','Songti SC','SimSun',serif;white-space:pre-wrap;overflow-wrap:anywhere;}
[data-bd-note-fields],[data-bd-reading-card]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:center;}
[data-bd-reader] textarea[data-bd-input]{box-sizing:border-box;min-width:0;width:100%;height:auto;min-height:66px;max-height:220px;padding:9px 12px;font-size:13px;line-height:1.6;}
[data-bd-reader] textarea[aria-label="共读材料"]{min-height:148px;}
[data-bd-reader] [data-bd-reading-card] img{width:100%;border-radius:12px;max-width:340px;}
[data-bd-local-entry]{border-top:1px solid #d7e7e8;padding-top:12px;}
[data-bd-source-pair]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;}
[data-bd-source-pair]>[data-bd-quote]:first-child{border-left-color:#bc7c32;background:#fcf5e9;}
[data-bd-source-pair]>[data-bd-quote]:first-child span{color:#80521b;}
[data-bd-local-tools]{padding:8px 12px;border:1px solid #cddfdf;border-radius:9px;background:#f8fbf9;font-size:12px;}
[data-bd-local-tools]>summary{cursor:pointer;line-height:1.7;font-weight:600;color:#235960;}
[data-bd-local-tools][open]>summary{margin-bottom:9px;}
[data-bd-reader] :is(button,textarea,input,summary,a):focus-visible,[data-bd-health] :is(button,summary,a):focus-visible{outline:2px solid #168375;outline-offset:3px;}
[data-bd-read-label]{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;font-size:12px;font-weight:600;color:#305565;}
[data-bd-read-label] textarea{font-weight:400;}
[data-bd-local-feedback] pre{font:inherit;line-height:1.7;white-space:pre-wrap;word-break:break-word;}
[data-bd-feedback-option]{display:inline-flex;align-items:center;gap:4px;}
@media(max-width:660px){[data-bd-source-pair]{grid-template-columns:minmax(0,1fr);}[data-bd-reader] [data-bd-quote] blockquote{font-size:16px;}}
[data-bd-reader] [data-bd-segments]{min-width:0;flex-wrap:wrap;}
[data-bd-pet-modal] [data-bd-task-details]>[data-bd-inbox-panel]{border:0;border-top:1px solid #d7e8f4;box-shadow:none;border-radius:0 0 12px 12px;}
@media(max-width:660px){[data-bd-task-details]>summary span{display:block;margin-left:15px;}[data-bd-reader]{padding:15px;}[data-bd-note-fields],[data-bd-reading-card]{grid-template-columns:minmax(0,1fr);}[data-bd-reader] [data-bd-segments] button{padding:5px 9px;}}
/* 预览使用现有状态，悬停时不发请求。 */
[data-bd-preview]{z-index:3;box-sizing:border-box;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:13px 15px 14px;border:1px solid #c5d7cf;border-radius:14px;background:#fffefa;color:#264743;box-shadow:0 16px 42px #163c3626;line-height:1.6;animation:bdPreviewIn .16s ease-out;}
@keyframes bdPreviewIn{from{opacity:0;transform:translateY(5px) scale(.98);}to{opacity:1;transform:none;}}
[data-bd-preview-eyebrow]{display:inline-flex;align-items:center;gap:4px;width:fit-content;padding:2px 9px;border-radius:999px;background:#e1efe8;color:#275d53;font-size:10px;letter-spacing:.05em;}
[data-bd-preview-title]{display:block;font-size:13.5px;font-weight:700;color:#163b55;margin:8px 0 9px;}
[data-bd-preview-row]{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:6px 0;border-bottom:1px dashed #c9e2f1;font-size:12px;}
[data-bd-preview-row]>span{color:#4b6c83;flex:none;}
[data-bd-preview-row]>b{min-width:0;max-width:190px;text-align:right;overflow-wrap:anywhere;font-weight:600;color:#163b55;}
[data-bd-preview] p{font-size:11.5px;line-height:1.7;color:#4b6c83;margin:9px 0 0;overflow-wrap:anywhere;}
[data-bd-preview-line]{padding:0 0 9px;border-bottom:1px dashed #c9e2f1;color:#21485f!important;}
@media(max-width:660px){[data-bd-sticker-list]{height:360px;}[data-bd-sticker-grid]{grid-template-columns:repeat(auto-fill,minmax(116px,1fr));gap:10px;}[data-bd-sticker-detail]{grid-template-columns:90px minmax(0,1fr);gap:12px;padding:13px;}[data-bd-basic-grid]>[data-bd-sec]>textarea{flex:none!important;}}
@media(prefers-reduced-motion:reduce){[data-bd-pet-modal]{animation:none;}[data-bd-preview]{animation:none;}[data-bd-pet-mood]{animation:none;}[data-bd-tok-bar] i,[data-bd-btn],[data-bd-sw]{transition:none;}}

[data-bd-pet-modal] [data-bd-toggle]+[data-bd-toggle]{border-top:1px solid #e5ebe5;padding-top:12px;}
[data-bd-pet-modal] [data-bd-toggle] [data-bd-label]+[data-bd-note]{margin-top:3px;}
[data-bd-pet-modal] [data-bd-run-state] [data-bd-readout] b{overflow-wrap:anywhere;white-space:normal;}
[data-bd-pet-modal] [data-bd-reader]{background:var(--bd-paper);border-color:var(--bd-line-soft);border-radius:16px;box-shadow:var(--bd-shadow);}
[data-bd-pet-modal] [data-bd-journal-paper]{background:#fbf9ef;border-color:#e2deca;border-left:3px solid #81a99c;}
[data-bd-pet-modal] [data-bd-logrow]{border-color:#e1e9e4;}
[data-bd-pet-modal] [data-bd-advanced]{border-color:var(--bd-line-soft);}
[data-bd-pet-modal] [data-bd-list-empty]{color:var(--bd-fg-3);font-size:12px;background:#fafaf6;}
/* 视频工作室沿用工作台的表单和按钮，保留进度和失败状态。 */
[data-bd-settings-page="video"] [data-bd-label]{font-weight:600;}
[data-bd-settings-page="video"] [data-bd-video-progress]{position:relative;padding:12px 14px;border-left:3px solid #7798ac;background:#edf3f8;color:#334e67;font-weight:600;}
[data-bd-settings-page="video"] [data-bd-video-stage]:not([data-warn]){background:#e9f0f7;color:#375974;}
[data-bd-settings-page="video"] [data-bd-empty]{padding:24px 18px;border:1px dashed var(--bd-line);border-radius:12px;background:#f9fbfa;color:var(--bd-fg-3);}
[data-bd-browse-settings] [data-bd-browse-topic][aria-pressed="false"]{background:transparent;border-color:transparent;box-shadow:none;}
[data-bd-browse-settings] [data-bd-browse-topic][aria-pressed="true"]{background:#d1e8de;border-color:#8bbdae;color:#195446;font-weight:700;box-shadow:0 1px 3px #1b63951c;}
[data-bd-browse-settings] > [data-bd-field]{flex:none;}
[data-bd-browse-common]{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:12px;align-items:start;}
[data-bd-browse-common]>[data-bd-field],[data-bd-browse-refine]>div>[data-bd-field]{flex:none;min-width:0;}
[data-bd-browse-common] textarea{min-height:66px;resize:vertical;}
[data-bd-pet-preferences],[data-bd-companion-settings],[data-bd-review-controls]{display:flex;flex-direction:column;gap:12px;}
[data-bd-review-controls]{padding:12px 0 16px;border-bottom:1px solid #d7e8f4;}
[data-bd-advanced]>summary{display:list-item;cursor:pointer;line-height:1.8;}
@media(max-width:660px){[data-bd-browse-common]{grid-template-columns:minmax(0,1fr);}}
/* 白帆与月色。插画有自己的列，模型名和按钮始终占满下方空间。 */
[data-bd-run-launches]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;}
[data-bd-run-launch]{--bd-action:#286c60;--bd-action-hover:#1d564f;display:flex;flex-direction:column;gap:13px;padding:19px 21px 18px;border:1px solid #c7ded4;border-radius:18px;background:linear-gradient(117deg,#f7fcf6,#e3f3eb);min-width:0;box-shadow:var(--bd-shadow);}
[data-bd-run-launch="background"]{--bd-action:#496585;--bd-action-hover:#38516f;background:linear-gradient(117deg,#fafbff,#e7eef8);border-color:#d2ddeb;}
[data-bd-launch-intro]{display:grid;align-items:center;grid-template-columns:minmax(0,1fr) 30%;gap:6px;}
[data-bd-vignette]{display:block;width:100%;max-width:134px;justify-self:end;pointer-events:none;}
[data-bd-run-launch] h2{margin:0;color:var(--bd-action);font:700 20px/1.45 var(--bd-display);letter-spacing:.035em;}
[data-bd-run-launch] p{margin:6px 0 0;color:#465e60;font-size:12px;line-height:1.7;text-wrap:pretty;}
[data-bd-run-launch] [data-bd-row]{gap:6px 10px;}
[data-bd-launch-meta]{display:flex;gap:4px 12px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-top:auto;padding-top:10px;border-top:1px solid #32565921;color:#3d585d;font-size:12px;font-variant-numeric:tabular-nums;}
[data-bd-launch-meta] span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
[data-bd-pet-modal] [data-bd-run-launch] [data-bd-ico]{display:block;width:17px;height:17px;}
[data-bd-pet-modal] [data-bd-run-launch] [data-bd-btn]{width:100%;min-height:40px;font-size:14px;letter-spacing:.035em;gap:8px;}
[data-bd-run-shelf],[data-bd-run-details]{border:1px solid var(--bd-line-soft);border-radius:15px;background:var(--bd-paper);box-shadow:var(--bd-shadow);min-width:0;}
[data-bd-run-shelf]>[data-bd-health]{border:0;border-radius:15px 15px 0 0;background:none;}
[data-bd-run-shelf]>[data-bd-curiosity-journal]:not(:first-child){border-top:1px solid var(--bd-line-soft);}
[data-bd-run-shelf] :is([data-bd-curiosity-journal],[data-bd-task-details])>summary,[data-bd-run-details]>summary{display:grid;grid-template-columns:auto minmax(0,1fr) 8px;align-items:center;column-gap:16px;cursor:pointer;list-style:none;color:var(--bd-fg);font-size:13px;line-height:1.65;padding:13px 19px;}
[data-bd-run-shelf] :is([data-bd-curiosity-journal],[data-bd-task-details])>summary::after,[data-bd-run-details]>summary::after{content:'';grid-column:3;grid-row:1;width:6px;height:6px;border:solid #577e75;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);transition:transform .15s;}
[data-bd-run-shelf] details[open]>summary::after,[data-bd-run-details][open]>summary::after{transform:rotate(225deg);}
[data-bd-run-shelf] summary:hover,[data-bd-run-details]>summary:hover{background:#e8f4ed88;border-radius:12px;}
[data-bd-run-shelf] [data-bd-task-details]>summary span,[data-bd-pet-modal] [data-bd-curiosity-journal]>summary>[data-bd-note]{color:var(--bd-fg-3);font-size:12px;margin:0;text-align:right;}
[data-bd-journal-title]{font-weight:700;}
[data-bd-run-details][open]{padding:0 16px 16px;}
[data-bd-run-details][open]>summary{margin:0 -16px 4px;}
[data-bd-run-details]>[data-bd-sec]{margin-bottom:14px;}
[data-bd-curiosity-journal]>[data-bd-journal-content]{padding:6px 18px 18px;}
[data-bd-journal-content],[data-bd-journal-explore],[data-bd-journal-finds]{display:flex;flex-direction:column;gap:13px;min-width:0;}
[data-bd-journal-content]{padding-top:16px;}
[data-bd-journal-form]{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px;}
[data-bd-journal-form] [data-bd-field]{margin:0;flex:1 1 300px;}
[data-bd-journal-form] input{width:100%;box-sizing:border-box;}
[data-bd-curiosity-id],[data-bd-find-id]{border:1px solid #e6dfd2;border-radius:11px;padding:15px;background:#fffefa;min-width:0;overflow-wrap:anywhere;}
[data-bd-curiosity-id] h3{font-size:15px;line-height:1.7;font-weight:600;color:#284f67;margin:10px 0;}
[data-bd-curiosity-id] p{margin:0 0 12px;}
[data-bd-journal-manage]{flex:none;}
[data-bd-journal-manage] summary{font-size:11px;cursor:pointer;color:#5d7482;}
[data-bd-journal-manage]>div{margin-top:8px;}
[data-bd-journal-eyebrow]{font-size:11px;color:#8e7957;}
[data-bd-find-id] blockquote{font-size:17px;line-height:1.9;margin:13px 0 16px;color:#365566;white-space:pre-wrap;}
[data-bd-find-id]>a{display:inline-block;margin-bottom:15px;}
[data-bd-curiosity-journal] a{color:#137fa5;text-underline-offset:3px;}
[data-bd-journal-source]{display:inline-block;margin-bottom:6px;}
[data-bd-journal-empty]{padding:22px 15px;color:#6c7f88;line-height:1.8;background:#faf8f2;border-radius:9px;font-size:12px;}
@media(max-width:660px){[data-bd-journal-content] [data-bd-grow]{min-width:0;}[data-bd-journal-content]>[data-bd-row]{justify-content:space-between;}[data-bd-journal-content]>[data-bd-row]>[data-bd-grow]{display:none;}}
[data-bd-week-recovery]>div:only-child{grid-column:1/-1;}
/* 桌宠菜单与工作台使用同一套字号、纸色和状态色。 */
[data-bd-pet-card][data-bd-menu]{box-sizing:border-box;border-radius:17px;padding-top:3px;}
[data-bd-menu] [data-bd-pet-cardhead]{padding:12px 16px;border-color:var(--bd-line-soft);background:#f0f6f0;}
[data-bd-menu] [data-bd-pet-cardhead] b{font-size:15px;color:var(--bd-fg);}
[data-bd-menu] [data-bd-pet-cardhead] span{color:var(--bd-fg-2);font-size:11px;}
[data-bd-menu] [data-bd-pet-item]{border-radius:10px;color:var(--bd-fg);min-height:38px;font-size:13px;}
[data-bd-menu] :is([data-bd-menu-key="session"],[data-bd-menu-key="background"]){width:calc(100% - 24px);margin:9px 12px;padding:10px 12px;background:#e6f3eb;border:1px solid #cce1d5;color:#205e54;font-weight:600;}
[data-bd-menu] [data-bd-menu-key="background"]{background:#edf2f8;border-color:#d2e0ec;color:#425f80;}
[data-bd-menu] [data-bd-pet-item]:hover:not(:disabled){background:#deede6;}
[data-bd-menu] [data-bd-menu-key="background"]:hover:not(:disabled){background:#dfeaf7;}
[data-bd-menu] [data-bd-pet-item] span i{font-size:11px;line-height:1.5;color:var(--bd-fg-3);font-weight:400;}
[data-bd-menu] [data-bd-pet-item] [data-bd-ico]{color:inherit;}
[data-bd-menu-token]{background:#f0f5ef;border-color:var(--bd-line-soft);padding:11px 15px;}
[data-bd-menu-token] span,[data-bd-menu-token] small{color:var(--bd-fg-3);font-size:11px;}
[data-bd-menu-token] b{font-size:16px;color:#205d51;}
@media(max-width:950px){
 [data-bd-pet-body]{padding:18px;}
 [data-bd-settings-layout]{grid-template-columns:171px minmax(0,1fr);}
 [data-bd-pet-tabs]{padding:15px 9px;}
 [data-bd-run-launches]{gap:12px;}
 [data-bd-run-launch]{padding:15px;gap:10px;}
 [data-bd-run-launch] h2{font-size:18px;}
 [data-bd-launch-intro]{grid-template-columns:minmax(0,1fr) 24%;}
}
@media(max-width:760px){
 [data-bd-settings-layout]{grid-template-columns:minmax(0,1fr);}
 [data-bd-settings-head]{padding:10px 18px;}
 [data-bd-pet-tabs]{padding:7px 9px;gap:4px;}
 [data-bd-page-content]{gap:13px;}
 [data-bd-pet-modal] [data-bd-sec]{padding:15px;gap:12px;}
 [data-bd-pet-modal] [data-bd-segments] button{padding:7px 8px;font-size:12px;}
 [data-bd-pet-modal] [data-bd-segments] [data-bd-learning-workspace]{padding-inline:1px;}
 [data-bd-workbench-subnav]{gap:10px;margin-bottom:12px;}
 [data-bd-pet-body]{padding:16px;}
}
@media(max-width:600px){
 [data-bd-pet-mask]{padding:6px;}
 [data-bd-pet-modal]{height:calc(100dvh - 12px);border-radius:16px;}
 [data-bd-settings-head]{padding:10px 14px;gap:10px;}
 [data-bd-settings-title] b{font-size:21px;}
 [data-bd-settings-title] p{display:none;}
 [data-bd-settings-mark]{width:34px;height:34px;}
 [data-bd-coast]{max-width:65%;right:0;mask-image:linear-gradient(90deg,transparent 14%,#000 53%);}
 [data-bd-pet-body]{padding:14px 12px;}
 [data-bd-settings-layout]>[data-bd-pet-tabs]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:6px;gap:3px;}
 [data-bd-pet-tab]{padding:6px 1px;min-height:35px;font-size:12px;}
 [data-bd-workbench-subnav]{display:grid;grid-template-columns:repeat(auto-fit,minmax(76px,1fr));gap:2px;}
 [data-bd-run-launches]{grid-template-columns:minmax(0,1fr);}
 [data-bd-run-launch]{padding:13px 15px;gap:9px;}
 [data-bd-launch-intro]{grid-template-columns:minmax(0,1fr) 26%;}
 [data-bd-launch-meta]{padding-top:6px;}
 [data-bd-run-shelf] :is([data-bd-curiosity-journal],[data-bd-task-details])>summary{grid-template-columns:minmax(0,1fr) 8px;row-gap:2px;padding:11px 15px;}
 [data-bd-run-shelf] :is([data-bd-curiosity-journal],[data-bd-task-details])>summary::after{grid-column:2;}
 [data-bd-run-shelf] [data-bd-task-details]>summary span,[data-bd-pet-modal] [data-bd-curiosity-journal]>summary>[data-bd-note]{grid-column:1;text-align:left;}
}
@media(max-width:370px),(max-height:690px){
 [data-bd-settings-page="run"]>[data-bd-pghead] p{display:none;}
 [data-bd-pet-modal] [data-bd-run-launch]{padding:11px 12px;gap:7px;}
 [data-bd-run-launch] p{margin-top:3px;}
 [data-bd-launch-meta]{font-size:11px;}
}
@media(max-height:540px){
  [data-bd-settings-head]{padding:6px 14px;}
 [data-bd-settings-mark]{width:30px;height:30px;}
 [data-bd-settings-title] b{font-size:20px;}
 [data-bd-coast]{max-height:100%;}
 [data-bd-pet-tabs]{gap:3px;}
 [data-bd-nav-group]{padding-top:7px;}
 [data-bd-nav-foot]{display:none;}
 [data-bd-pet-tab]{min-height:37px;padding-block:5px;}
 [data-bd-pet-tab] small{display:none;}
  [data-bd-settings-title] p,[data-bd-settings-page="run"]>[data-bd-pghead] p{display:none;}
  [data-bd-pet-body]{padding:12px 14px;}
  [data-bd-page-content]{gap:10px;}
  [data-bd-run-launch]{padding:12px;gap:7px;}
}
[data-bd-pet-mask][data-reduced-motion],[data-bd-pet-mask][data-reduced-motion] *,[data-bd-pet-mask][data-reduced-motion] *::after{animation:none!important;transition:none!important;scroll-behavior:auto!important;}
@media(prefers-reduced-motion:reduce){[data-bd-pet-mask],[data-bd-pet-mask] *,[data-bd-pet-mask] *::after,[data-bd-pet-card]{animation:none!important;scroll-behavior:auto!important;transition:none!important;}}
`

    /* ────────────── 小组件 ────────────── */

    function Switch({ on, onChange, disabled, label }) {
      return h('button', {
        'data-bd-sw': '',
        'data-on': on ? '' : undefined,
        disabled: Boolean(disabled),
        title: on ? '已开' : '已关',
        'aria-label': label || (on ? '关闭此选项' : '打开此选项'),
        'aria-pressed': Boolean(on),
        onClick: () => { if (!disabled) onChange(!on) },
      }, h('i'))
    }

    function ToggleRow({ label, note, on, onChange, disabled }) {
      return h('div', { 'data-bd-row': '', 'data-bd-toggle': '' },
        h('div', { 'data-bd-grow': '' },
          h('div', { 'data-bd-label': '' }, label),
          note ? h('div', { 'data-bd-note': '' }, note) : null),
        h(Switch, { on, onChange, disabled, label }))
    }

    /* ⭐ 2026-10-26：文本输入统一走「本地草稿 + 失焦/回车才提交」。
     * GPT-SoVITS 那四个输入框以前 value 直接绑 /pv 轮询值、每敲一键就 POST 一次 ——
     * 既违反本文件自己立的"输入框必须绑本地草稿"的规矩（轮询会把正在打的字冲掉），
     * 又让一条路径打 30 多个请求。草稿领先服务端时显示草稿；轮询带回同值后自动交回控制权。 */
    function DraftInput({ value, onCommit, width, placeholder, label, type = 'text', inputMode }) {
      const [draft, setDraft] = React.useState(null)
      const server = String(value ?? '')
      const shown = draft !== null && draft !== server ? draft : server
      const commit = () => {
        if (draft === null || draft === server) { if (draft !== null) setDraft(null); return }
        onCommit(draft)
        // 不清草稿：等轮询带回新值（draft === server）才交回控制权，避免提交瞬间闪回旧值
      }
      return h('input', {
        'data-bd-input': '', 'aria-label': label || placeholder || '配置值', style: { width }, type, placeholder,
        ...(inputMode ? { inputMode } : {}),
        value: shown,
        onChange: (e) => setDraft(e.target.value),
        onBlur: commit,
        onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); commit() } },
      })
    }

    function useStatus(intervalMs, paused = false, foreground = true) {
      const [st, setSt] = React.useState(null)
      // ⭐ 2026-10-19（用户报"没有开关这一项，只能让 ai 帮我开"）：读不到配置时界面只显示"读设置中…"，
      //    用户会以为是开关坏了 ✗ ⇒ 数一下连续失败次数，交给界面把话说清楚（版本太旧 / 没重启 / 读不到）
      const [fails, setFails] = React.useState(0)
      const localEpoch = React.useRef(0)
      const requestSeq = React.useRef(0)
      const inFlight = React.useRef(false)
      const externalSet = React.useRef(null)
      if (!externalSet.current) externalSet.current = (next) => { localEpoch.current += 1; setSt(next) }
      /* ⭐ rev 增量（2026-10-27）：服务端签名没变时只回一行 {unchanged:true} ——
         前端连 setState 都不做，5 秒轮询从"每趟全量 payload + 全树重渲染"变成几乎白嫖。
         ⚠️ 本地乐观更新（patch / petShow 切换）改的是 st、rev 没变 ⇒ 不会被 unchanged 那趟冲掉，
            比以前"下一次轮询拿服务端真值盖回来"更稳。 */
      const revRef = React.useRef('')
      // Closed, idle pets need only two snapshots a minute. Open panels and active runs keep the live cadence.
      const pollMs = foreground || st?.feiyu?.active || st?.bgBusy ? intervalMs || 5000 : 30000
      React.useEffect(() => {
        /* ⭐ paused：父组件已经在轮同一份 /status 时（弹窗共享桌宠根的那份），这里就不再起第二条轮询 */
        if (paused) return undefined
        let alive = true
        let controller = null
        const tick = async () => {
          if (!alive || document.hidden) return
          if (inFlight.current) return
          inFlight.current = true
          const seq = ++requestSeq.current
          const epoch = localEpoch.current
          controller = typeof AbortController === 'function' ? new AbortController() : null
          try {
            const d = await jget('/status' + (revRef.current ? '?rev=' + encodeURIComponent(revRef.current) : ''), controller?.signal)
            if (!alive || seq !== requestSeq.current || epoch !== localEpoch.current) return
            if (d && d.ok) {
              setFails(0)
              if (d.unchanged) return
              if (d.rev) revRef.current = String(d.rev)
              setSt(d)
            } else setFails((n) => n + 1)
          } catch { if (alive && seq === requestSeq.current && epoch === localEpoch.current) setFails((n) => n + 1) }
          finally { if (seq === requestSeq.current) inFlight.current = false }
        }
        tick()
        const t = setInterval(tick, pollMs)
        const onVisibility = () => { if (!document.hidden) tick() }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          alive = false; requestSeq.current += 1; inFlight.current = false
          clearInterval(t); controller?.abort()
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [pollMs, paused])
      return [st, externalSet.current, fails]
    }

    /* 🔐 P2-15 单飞 PATCH 包装：并发 PATCH 响应乱序会把本地 config 回写成旧值（审计 P2-15）——
     *    例如「制作模型」select 连改两下、两个 PATCH 同时在飞，先发的那笔**后**回来，
     *    patch 成功路径里的 setSt({config: r.config}) 会把界面回写成上一笔的旧值。
     *    这里保证同一时刻只有一个 /config 在飞：
     *      · 在飞期间新到的改动只记「待发」（pending 按键合并、同键取最新值），界面控件
     *        照常更新本地显示、调用方拿到 true 不回弹；
     *      · 当前请求结束后若有积压，再补发一次（补发永远带最新值；补发期间又来新值会
     *        走上面的排队分支，不会出现并发）。
     *    失败提示仍由 patch 内部的 say() 负责，单飞层不做二次弹错。 */
    function useLatestPatch(patch) {
      const patchRef = React.useRef(patch)
      patchRef.current = patch
      const inFlight = React.useRef(false)
      const pending = React.useRef(null)   // { p, what }：在飞期间积压的改动（按键合并）
      const send = async (p, what) => {
        if (inFlight.current) {
          const old = pending.current
          pending.current = old
            ? { p: { ...old.p, ...p }, what: [old.what, what].filter(Boolean).join('、') }
            : { p: { ...p }, what }
          return true
        }
        inFlight.current = true
        try {
          return await patchRef.current(p, what)
        } finally {
          inFlight.current = false
          const next = pending.current
          pending.current = null
          if (next) send(next.p, next.what).catch(() => {})
        }
      }
      return send
    }

    /* 🗑 旧的全页设置 Panel 已退役（2026-10-27）：它的配置项早已搬进 PetSettingsModal，
       活动流水 / 出手节奏读数 / 判重账本行也一并搬了进来。回归断言改由 render-modal.cjs 盯弹窗本体。 */

    /* ════════════════════════════════════════════════════════════════════════
     * 🐾 桌宠（2026-10-26 桌宠化改造）
     * ============================================================================
     * 为什么不走 slots：slots 是「设置页」的地盘，桌宠是常驻浮层 —— 自己建一个 div
     * 挂到 document.body，再用 react-dom 的 root 把下面这棵树渲进去（见 mountPet）。
     * 服务端契约（index.js 已实现并 smoke 过，字段名一个字都不能差）：
     *   POST /pet/session-new {}                    → {ok,sessionId,preset} | {ok:false,error,hint}
     *   POST /pet/start {mode,sessionId?,model?,tokenBudget?}
     *                                              → 成功 {ok:true,...}；非法 mode/缺 sessionId 回 HTTP 400
     *   GET  /pet/log?n=200                         → {ok,entries:[{at,type,...}]}（时间正序）
     *   /status 新增：bgBusy（后台轮在跑）、petShow（「显示桌宠」的配置镜像）
     * ──────────────────────────────────────────────────────────────────────────── */

    const PET_POS_KEY = 'dafeiyu.pet.pos'

    /* localStorage 在隐私模式/受限环境会直接抛异常 ⇒ 读写都包一层，存不上就用默认位 */
    const petStore = {
      get(k, dflt) {
        try {
          const v = window.localStorage && window.localStorage.getItem(k)
          if (!v) return dflt
          const j = JSON.parse(v)
          return (j && typeof j === 'object') ? j : dflt
        } catch { return dflt }
      },
      set(k, v) {
        try { window.localStorage && window.localStorage.setItem(k, JSON.stringify(v)) } catch { /* 存不上就每次用默认位 */ }
      },
    }

    /* 拖动/开窗都要把鱼按回视口里：留 6px 边距，别让它半个身子探出去点不回来。
     * 2026-10-26 贴图化后是 128×128 的正方形（纯 CSS 那版是 76×64）—— 常数跟 CSS 那个
     * [data-bd-pet] 的 width/height 必须同步，否则拖到右下角会有一半垂到屏幕外。 */
    const PET_W = 128
    const PET_H = 128
    const petClamp = (p) => {
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 800
      return {
        x: Math.max(6, Math.min(Number(p && p.x) || 0, vw - PET_W - 6)),
        y: Math.max(6, Math.min(Number(p && p.y) || 0, vh - PET_H - 6)),
      }
    }

    /* token 数用人话念：500000 → 「50 万」（桌宠那扇小窗塞不下六位数字） */
    const petFmtWan = (n) => {
      const v = Number(n) || 0
      return v > 0 ? (Math.round(v / 1000) / 10) + ' 万' : '不限'
    }

    const petFmtTime = (at) => {
      if (!at) return ''
      try {
        const d = new Date(at)
        const p = (n) => String(n).padStart(2, '0')
        return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
      } catch { return '' }
    }

    /** 秒数 → 「3 分 20 秒」（任务明细行用；别显示 7384 秒这种没人念得出来的数） */
    const fmtDurSec = (s) => {
      const n = Math.max(0, Math.round(Number(s) || 0))
      if (n < 60) return n + ' 秒'
      const m = Math.floor(n / 60)
      if (m < 60) return m + ' 分' + (n % 60 ? ' ' + (n % 60) + ' 秒' : '')
      return Math.floor(m / 60) + ' 小时 ' + String(m % 60).padStart(2, '0') + ' 分'
    }

    /** 毫秒 → 「1 分 32 秒」（「正在想」呼吸条用；73840ms 别念成 73840） */
    const fmtSpanMs = (ms) => fmtDurSec((Number(ms) || 0) / 1000)

    /** 🐟 吃了多少 token → 称号（2026-10-27 的纯前端小彩蛋；只管显示，不改任何行为） */
    const tokTitle = (n) => {
      const v = Number(n) || 0
      if (v <= 0) return '还没开饭'
      if (v < 100000) return '挑食小鱼苗'
      if (v < 500000) return '干饭小胖鱼'
      if (v < 2000000) return '深海干饭王'
      if (v < 5000000) return 'B站吞金兽'
      return '亚特兰蒂斯守护鲲'
    }

    /* 桌宠日志一行的人话版本（type 契约见上面注释块） */
    const petEntryText = (e) => {
      const t = String((e && e.type) || 'note')
      if (t === 'session-start') {
        return `开刷（会话 · ${(e && e.model) || '默认模型'}）`
          + ` · 预算 ${petFmtWan(e && e.tokenBudget)}`
          + (Number(e && e.maxRounds) > 0 ? ` · 最多 ${e.maxRounds} 轮` : '')
      }
      if (t === 'session-stop') return `停下 · ${(e && e.reason) || '手动'}${Number(e && e.rounds) > 0 ? ` · 共 ${e.rounds} 轮` : ''}`
      if (t === 'bg-start') return [e && e.task === 'learn-review' ? '学习审核开跑' : '后台开跑', (e && e.model) || '默认模型',
        '预算 ' + petFmtWan(e && e.tokenBudget), e && e.why ? '来源 ' + e.why : ''].filter(Boolean).join(' · ')
      if (t === 'bg-progress') {
        const stages = { 'model-start': '模型请求', 'model-done': '模型返回', 'model-error': '模型错误', 'tool-start': '工具开始', 'tool-done': '工具返回', 'tool-error': '工具错误', 'usage-unknown': '用量缺失', tool: '工具调用', diagnostic: '诊断', output: '输出' }
        const label = stages[e && e.stage] || String((e && e.stage) || '进度')
        const usage = e && e.total != null ? '已计量 ' + Number(e.total).toLocaleString('zh-CN') + ' token' : ''
        return [label, e && (e.text || e.error), e && e.model, e && e.requests != null ? e.requests + ' 次请求' : '', usage].filter(Boolean).join(' · ')
      }
      if (t === 'bg-done') {
        const reasons = { exit: '正常结束', error: '错误退出', user: '手动停止', 'time-limit': '到达时限', 'spawn-error': '启动失败', 'token-budget': '本趟预算用完', 'total-budget': '累计上限已到' }
        const reason = String((e && e.reason) || '')
        const tok = e && e.tokens
        return [e && e.task === 'learn-review' ? '学习审核结束' : '后台结束', reasons[reason] || reason,
          e && e.code != null ? '退出码 ' + e.code : '', e && e.seconds != null ? '用时 ' + e.seconds + ' 秒' : '',
          e && e.model, e && e.requests != null ? e.requests + ' 次模型请求' : '', e && e.toolCalls != null ? e.toolCalls + ' 次工具调用' : '',
          tok && tok.total != null ? '已计量 ' + Number(tok.total).toLocaleString('zh-CN') + ' token' : '',
          Number(e && e.unknownRequests) > 0 ? '另有 ' + e.unknownRequests + ' 次响应用量缺失' : '', e && e.error].filter(Boolean).join(' · ')
      }
      if (t === 'learn-review-start') return ['审核开始', e && e.model, '本批 ' + Number(e && e.count || 0) + ' 条'].filter(Boolean).join(' · ')
      if (t === 'learn-review-done') return [e && e.complete ? '本批审核完成' : '本批未全部完成', '批准 ' + Number(e && e.approved || 0), '拒绝 ' + Number(e && e.rejected || 0), '仍待审 ' + Number(e && e.remaining || 0), e && e.error, e && e.nextRetryAt ? '下次可重试 ' + petFmtTime(e.nextRetryAt) : ''].filter(Boolean).join(' · ')
      if (t === 'error') return [(e && e.error) || '未知错误', e && e.model, e && e.runId ? '任务 ' + e.runId : ''].filter(Boolean).join(' · ')
      if (e && (e.text != null || e.note != null)) return String(e.text ?? e.note)
      try { return JSON.stringify(e || {}) } catch { return String(e || '') }
    }
    /* 桌宠日志的事件名与结果分开：右键面板只显示一行，设置页可展开完整原始字段。 */
    const petEntryEvent = (e) => {
      const t = String((e && e.type) || 'note')
      return ({
        'session-start': '会话开始',
        'session-stop': '会话结束',
        'bg-start': '后台开始',
        'bg-progress': '后台进度',
        'bg-done': '后台结束',
        'learn-review-start': '学习审核',
        'learn-review-done': '审核结果',
        'schedule-start': '定时启动',
        'schedule-error': '定时错误',
        error: '错误',
        note: '记录',
      })[t] || t
    }
    const petEntrySummary = (e) => `${petEntryEvent(e)}：${petEntryText(e)}`
    const petEntryRaw = (e) => {
      try { return JSON.stringify(e || {}, null, 2) } catch { return String(e || '') }
    }
    const petEntryTone = (event) => {
      const e = event && typeof event === 'object' ? event : { type: event }
      const s = String(e.type || 'note')
      if (s === 'error' || s === 'schedule-error' || e.error || e.stage === 'model-error' || e.stage === 'tool-error' || (s === 'bg-done' && (e.reason === 'error' || e.reason === 'spawn-error' || (e.code != null && Number(e.code) !== 0)))) return 'error'
      if (s === 'session-start' || s === 'bg-start') return 'start'
      if (s === 'session-stop' || s === 'bg-done') return 'stop'
      return 'note'
    }

    /* ⭐ toast：设置页有 say()/msg 那条常驻回执；桌宠是浮层、说完就该走 ——
     *   4.6 秒自动消失，最多同时 3 条（再多就把鱼盖住了）。
     *   ⚠️ 2026-10-27：定时器收进 Set、到期自己把自己删掉 —— 以前只 push 不清，
     *      弹一晚上菜单会攒几百个死 timer 引用（量小但没意义，顺手修掉）。 */
    function useToasts() {
      const [toasts, setToasts] = React.useState([])
      const seq = React.useRef(0)
      const timers = React.useRef(new Set())
      const alive = React.useRef(true)
      const pushRef = React.useRef(null)
      if (!pushRef.current) pushRef.current = (text, tone) => {
        if (!alive.current) return
        const id = ++seq.current
        setToasts((old) => old.concat([{ id, text: String(text ?? ''), tone: tone || '' }]).slice(-3))
        const timer = setTimeout(() => {
          timers.current.delete(timer)
          setToasts((old) => old.filter((t) => t.id !== id))
        }, 4600)
        timers.current.add(timer)
      }
      React.useEffect(() => { alive.current = true; return () => { alive.current = false; for (const t of timers.current) clearTimeout(t); timers.current.clear() } }, [])
      return [toasts, pushRef.current]
    }

    /* 🐟 形象：本体那张透明 PNG（554×561）+ 轻微浮动 + 泡泡，不叠状态光圈。
     * ⚠️ 2026-10-26：以前是纯 CSS 拼的胖鱼（怕"多加载一张图就多一个失败点"）。
     *    现在使用者指定了本体形象图，就走后端静态路由 `/api/bili-duty/pet/image`（白名单只给 pet）。
     *    图挂了（路由不在/文件丢了）自动退回 CSS 那条鱼 —— 失败点仍然是有的，但兜住了。
     * aura 由父级按 /status 算好传进来：idle 空闲 / run 鲸鱼摸鱼在刷 / bg 后台轮 / err 没登录或读不到状态 */
    function PetFish({ aura, title, reaction, reducedMotion }) {
      const [imgOk, setImgOk] = React.useState(true)
      return h('div', { 'data-bd-pet-fish': '', 'data-aura': aura || 'idle', 'data-reaction': reaction?.kind,
        'data-reduced-motion': reducedMotion ? '' : undefined, title: title || '' },
        imgOk
          ? h('img', {
            'data-bd-pet-img': '', src: PET_IMG_URL, alt: '鲸鱼摸鱼', draggable: false,
            onError: () => setImgOk(false),
          })
          /* 兜底：贴图加载失败就退回原来那条纯 CSS 的胖鱼（不带 Fragment —— 假 React 里没有） */
          : [
            h('i', { key: 'tail', 'data-bd-pet-tail': '' }),
            h('i', { key: 'dorsal', 'data-bd-pet-dorsal': '' }),
            h('i', { key: 'body', 'data-bd-pet-torso': '' }),
            h('i', { key: 'belly', 'data-bd-pet-belly': '' }),
            h('i', { key: 'fin', 'data-bd-pet-fin': '' }),
            h('i', { key: 'eye', 'data-bd-pet-eye': '' }, h('i', null)),
            h('i', { key: 'mouth', 'data-bd-pet-mouth': '' }),
          ],
        reaction ? h('span', { 'data-bd-pet-reaction': '', 'aria-hidden': true }, reaction.symbol, h('small', {}, reaction.label)) : null,
        reducedMotion ? null : h(PetBubbles))
    }

    // Bubble lifetimes stay in their own tiny subtree instead of re-rendering the whole workbench.
    function PetBubbles() {
      const [bubbles, setBubbles] = React.useState([])
      React.useEffect(() => {
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return undefined
        let dead = false, seq = 0, timer = null
        const expiry = new Set()
        const clear = () => {
          clearTimeout(timer); timer = null
          for (const id of expiry) clearTimeout(id)
          expiry.clear()
        }
        const spawn = () => {
          if (dead || document.hidden) return
          const add = Array.from({ length: Math.random() < 0.4 ? 2 : 1 }, (_, i) => {
            const bubble = { id: ++seq, dx: 4 + Math.round(Math.random() * 20), s: 4 + Math.round(Math.random() * 4), t: 2.8 + Math.random() * 1.4, d: i * 0.45 }
            const id = setTimeout(() => {
              expiry.delete(id)
              if (!dead) setBubbles(old => old.filter(row => row.id !== bubble.id))
            }, 4600 + i * 500)
            expiry.add(id)
            return bubble
          })
          setBubbles(old => old.concat(add).slice(-6))
          timer = setTimeout(spawn, 5600 + Math.random() * 3400)
        }
        const onVisibility = () => {
          clear(); setBubbles([])
          if (!document.hidden) timer = setTimeout(spawn, 2400)
        }
        onVisibility()
        document.addEventListener('visibilitychange', onVisibility)
        return () => { dead = true; clear(); document.removeEventListener('visibilitychange', onVisibility) }
      }, [])
      return bubbles.map(b => h('i', { 'data-bd-pet-bubble': '', key: b.id,
        style: { '--dx': b.dx + 'px', '--s': b.s + 'px', '--t': b.t + 's', '--d': b.d + 's' } }))
    }

    /* 🐟 状态卡：字段全部来自 /status（feiyu 激活/轮次/今日挑选/本轮 token、bgBusy、loggedIn） */
    // Shared by the desk and pet. A legacy host has no capability summary.
    const canReadPlatform = st => !st?.health || st.health.platform?.read === true
    const canPublish = st => !st?.health || st.health.platform?.write === true
    const criticalDisk = st => ['critical','unknown'].includes(st?.health?.storage?.level)
    const lowDisk = st => criticalDisk(st) || st?.health?.storage?.level === 'low'
    const healthCount = value => Number.isFinite(value) && value >= 0 ? value.toLocaleString() : '—'
    const healthNotice = (st, fails) => {
      const { storage, social, learning, learningBlocked, paused } = st?.health || {}
      const free = Number.isFinite(storage?.freeBytes) ? '，剩余 ' + Math.floor(storage.freeBytes / 1048576).toLocaleString() + ' MiB' : ''
      if (fails >= 3) return ['连接中断', '状态无法确认。以下为上次快照，请检查 DSH 连接。', 'stop']
      if (storage?.level === 'unknown') return ['无法检查剩余空间', '请检查运行目录。写入任务已暂停。', 'stop']
      if (criticalDisk(st)) return ['磁盘空间不足' + free, '请腾出空间，检查未保存的进度。暂不启动新的写入任务。', 'stop']
      if (Number(st?.sendReview?.unknown) > 0) return ['有 ' + st.sendReview.unknown + ' 条发送结果待核对', '请在官方客户端核对结果。不会自动重发。', 'warn']
      if (storage?.level === 'low') return ['磁盘空间偏低' + free, '请检查运行目录所在的磁盘，暂缓下载与视频制作。', 'warn']
      if (st?.health?.errors?.length) return ['部分记录暂不可读', '保留了原始记录。请检查运行目录和文件完整性。', 'warn']
      const learningPaused = learning?.paused ?? paused
      if (learning?.full) return ['学习队列已满', learningPaused ? '学习已暂停。可在学习页仅恢复学习，处理已有证据后才能接收新证据。'
        : learningBlocked ? '请在学习页检查模型并处理已有证据。' : '仅暂停接收新证据，已有队列仍可处理。', 'warn']
      if (paused && !learningPaused) return ['已单独恢复学习', '收件、手记和表情补审仍暂停。', 'quiet']
      if (learningBlocked || canReadPlatform(st) && social?.blocked) return [(learningBlocked ? '学习' : '收件') + '线路暂停', '请检查原模型线路。原因不明时，请勿重复执行。', 'warn']
      if (paused && !canReadPlatform(st)) return ['从一句原文开始', '翻一翻样例，或换成你的材料。独立任务暂停中，不影响本地摘录。', 'quiet']
      if (paused) return ['独立任务已暂停', '收件、学习、手记和表情补审暂停。会话、后台浏览和视频另行控制。', 'quiet']
      if (st?.feiyu?.active || st?.bgBusy) return [st.feiyu?.active ? '会话运行中' : '后台运行中', '查看运行记录了解最新进展。独立任务可单独暂停。', 'live']
      if (!canReadPlatform(st)) return ['今天想一起读什么？', '选择样例或贴一段自己的文字，摘出一句，留下一个问题。', 'quiet']
      return ['浏览空闲', '会话和后台可分别启动。', 'quiet']
    }
    function HealthDesk({ st, setSt, fails, openReview, onTab, patch }) {
      const { platform, inbox = {}, social = {}, learning = {}, storage, learningBlocked, paused } = st.health
      const learningOnly = paused && learning.paused === false
      const [title, note, tone] = healthNotice(st, fails)
      const [feedback, setFeedback] = React.useState('')
      const [working, setWorking] = React.useState(false)
      const [expanded, setExpanded] = React.useState(false)
      const lock = React.useRef(false), mounted = React.useRef(true)
      React.useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
      const toggle = async (nextPaused = !paused) => {
        if (lock.current || fails >= 3 || typeof paused !== 'boolean') return
        if (!nextPaused && !window.confirm('按已保存的开关恢复独立任务，可能处理收件、提交学习材料或图片给模型并产生费用。若仅需学习，请前往「记忆与素材 → 学习与记忆」。')) return
        lock.current = true; setWorking(true); setFeedback('')
        try {
          const result = await jpost('/autonomy/pause', { paused: nextPaused })
          if (result?.ok !== true || result.paused !== nextPaused) throw new Error(result?.error || '未收到状态确认，请稍后核对。')
          setSt(prev => prev?.health ? { ...prev, health: { ...prev.health, paused: result.paused, learning: { ...prev.health.learning, paused: result.learning?.paused ?? result.learningPaused ?? (result.paused || prev.health.learning?.pauseReason === 'manual' && !prev.health.paused) } } } : prev)
          if (mounted.current) setFeedback(result.paused ? '已暂停独立任务，正在执行的任务可能仍在收尾。' : '已解除手动暂停。其他保护与各项开关仍生效。')
        } catch (e) { if (mounted.current) setFeedback(requestError(e, true) || '操作未确认，请核对状态。') }
        finally { lock.current = false; if (mounted.current) setWorking(false) }
      }
      const sendUnknown = Number(st.sendReview?.unknown) > 0
      const action = tone === 'stop' ? null : sendUnknown ? ['核对记录', openReview]
        : learning.full || learningBlocked ? ['查看学习', () => onTab('learning')]
        : canReadPlatform(st) && social.blocked || storage?.level === 'low' ? ['查看环境', () => onTab('other')]
        : null
      const last = social.lastSuccessAt && Number.isFinite(new Date(social.lastSuccessAt).getTime())
        ? new Date(social.lastSuccessAt).toLocaleString('zh-CN', { hour12: false }) : '暂无成功记录'
      return h('section', { 'data-bd-health': '', 'data-tone': tone, 'aria-label': '运行概况' },
        tone === 'stop' || tone === 'warn' ? h('div', { 'data-bd-task-alert': '', role: 'status' },
          h('div', {}, h('strong', {}, title), note),
          action ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: action[1] }, action[0]) : null) : null,
        h('details', { 'data-bd-task-details': '', open: expanded, onToggle: e => setExpanded(e.currentTarget.open) },
          h('summary', {}, h('b', {}, '收件与独立任务'),
            h('span', {}, (paused ? learning.paused === false ? '仅学习 · ' : '已暂停 · ' : '') + '近期收件 ' + healthCount(inbox.recent) + ' · 待提炼 ' + healthCount(learning.queued))),
          h('div', { 'data-bd-task-body': '' },
            !platform?.read ? h('p', {}, '当前未连接平台，可在「记忆与素材」使用本地共读。') : null,
            h('p', {}, '收件 · 近期 ' + healthCount(inbox.recent) + '，历史 ' + healthCount(inbox.archived) + '，等待重试 ' + healthCount(inbox.retry) + '，需查看 ' + healthCount(inbox.attention)),
            h('p', {}, '收件上次成功处理 · ' + last + (social.blocked ? ' · 线路暂停（' + String(social.code || 'UNKNOWN') + '）' : '')),
            h('p', {}, '学习 · ' + ((learning.paused ?? paused) ? '已暂停 · ' : '') + '待提炼 ' + healthCount(learning.queued) + '，需处理 ' + healthCount(learning.stalled) + (learningBlocked ? ' · 线路暂停' : '')),
            h('p', {}, '磁盘可用 · ' + (Number.isFinite(storage?.freeBytes) ? healthCount(Math.floor(storage.freeBytes / 1048576)) + ' MiB' : '未测量') + '　今日 token · ' + (Number.isFinite(st.tokensToday) ? healthCount(st.tokensToday) : '未计量')),
            h('div', { 'data-bd-row': '' },
              h('button', { 'data-bd-btn': '', 'data-sm': '', 'data-bd-pause-workers': '', disabled: working || fails >= 3 || typeof paused !== 'boolean' || Boolean(paused && lowDisk(st)), onClick: () => toggle() }, working ? '等待确认…' : learningOnly ? '恢复其他任务' : paused ? '恢复独立任务' : '暂停独立任务'),
              learningOnly ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: working || fails >= 3, onClick: () => toggle(true) }, '暂停全部独立任务') : null,
              sendUnknown ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: openReview }, '查看待核对记录') : null),
            h('p', {}, '仅控制收件、学习、手记与表情补审。恢复后按原开关运行，可能调用模型。会话、后台浏览和视频另行控制。'),
            paused && lowDisk(st) ? h('p', {}, '运行盘可用空间达到 1 GiB 且允许写入后，再手动恢复。') : null,
            feedback ? h('b', { role: 'status' }, feedback) : null),
          expanded ? h(PetInboxPanel, { st, patch }) : null))
    }

    // These records stay in browser storage. A separate explicit request sends
    // the visible current quote and question, never the comparison or note.
    const readingSample = '早上七点，海边的礁石完全没入水中。\n傍晚我回到同一个观测点，白色的石尖正露在水面上。\n我在石阶画下一道水线，约好明天再来。'
    const readingPrefix = 'deepmoyu:reading:v1:'
    function localPassages(input) {
      const rows = []
      input.split(/\r\n?|\n/).forEach((line, n) => {
        for (const sentence of line.match(/[^。！？!?]+[。！？!?]*|[。！？!?]+/gu) || []) {
          const chars = Array.from(sentence.trim())
          for (let i = 0; i < chars.length; i += 200) {
            const quote = chars.slice(i, i + 200).join('').trim()
            if (quote) rows.push({ quote, line: n + 1 })
          }
        }
      })
      return rows
    }
    function readLocalNotes() {
      const saved = []
      let invalid = false
      try {
        const store = window.localStorage
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i)
          if (!key?.startsWith(readingPrefix)) continue
          try {
            const item = JSON.parse(store.getItem(key))
            if (!item || typeof item.quote !== 'string' || !item.quote || item.quote.length > 400 || typeof item.question !== 'string' || item.question.length > 140 || typeof item.note !== 'string' || item.note.length > 240 || !Number.isInteger(item.line) || item.line < 1 || !Number.isFinite(item.at)) throw Error()
            saved.push({ key, at: item.at, line: item.line, ordinal: Number.isSafeInteger(item.ordinal) && item.ordinal > 0 ? item.ordinal : null, quote: item.quote, question: item.question, note: item.note, sample: item.sample === true })
          } catch { invalid = true }
        }
      } catch { return { saved: [], error: '浏览器禁用了本地存储。可临时阅读，无法保存留题。' } }
      return { saved: saved.sort((a, b) => b.at - a.at), error: invalid ? '部分留题无法读取，已保留原记录。' : '' }
    }
    // The preview is the exact exported image. Its only input is the user's note.
    function readingCard(text) {
      const canvas = document.createElement('canvas')
      canvas.width = 1080; canvas.height = 1080
      const c = canvas.getContext('2d')
      c.fillStyle = '#0e384a'; c.fillRect(0, 0, 1080, 1080)
      c.fillStyle = '#b3ebd5'; c.font = 'bold 43px Georgia, serif'; c.fillText('DeepMoYu', 86, 117)
      c.font = '32px sans-serif'; c.fillText('共读手记', 857, 113)
      c.fillStyle = '#f4f6ed'; c.font = 'bold 47px "Microsoft YaHei", sans-serif'
      const lines = []; let line = ''
      for (const ch of Array.from(text.replace(/\s+/g, ' ').trim())) {
        if (c.measureText(line + ch).width > 897) { lines.push(line); line = '' }
        line += ch
      }
      if (line) lines.push(line)
      if (!lines.length || lines.length > 8) throw Error('请将卡片文字精简至 8 行以内。')
      lines.forEach((value, i) => c.fillText(value, 87, 520 + (i - (lines.length - 1) / 2) * 78))
      c.fillStyle = '#1b6270'; c.beginPath(); c.moveTo(0, 892); c.bezierCurveTo(340, 1020, 788, 725, 1080, 876); c.lineTo(1080, 1080); c.lineTo(0, 1080); c.fill()
      c.fillStyle = '#d9f4ed'; c.font = '30px sans-serif'; c.fillText('鲸鱼摸鱼  /  本地排版 · 读者笔记', 86, 993)
      return canvas.toDataURL('image/png')
    }
    function ReadingReply({ model, quote, question, disabled }) {
      const [busy, setBusy] = React.useState(false), [reply, setReply] = React.useState(null)
      const flight = React.useRef(null)
      React.useEffect(() => () => { flight.current?.abort(); flight.current = null }, [])
      const ask = async () => {
        if (flight.current || disabled || !model) return
        if (!window.confirm('将这句原文和当前问题交给 ' + model + '，可能产生费用。不会提交其他段落或笔记。确认有权处理并继续？')) return
        const controller = new AbortController()
        flight.current = controller; setBusy(true); setReply(null)
        const timeout = setTimeout(() => {
          if (flight.current !== controller) return
          controller.abort(); flight.current = null; setBusy(false); setReply({ error: '等待超过 50 秒，已请求取消，未自动重试。' })
        }, 50000)
        try {
          const result = await asJson(await fetch(API + '/reading/ask', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model, quote, question, confirm: true }), signal: controller.signal }))
          if (!controller.signal.aborted) setReply(result)
        } catch { if (!controller.signal.aborted) setReply({ error: '未收到回复，请检查模型与连接。不会自动重试。' }) }
        finally { clearTimeout(timeout); if (flight.current === controller) { flight.current = null; setBusy(false) } }
      }
      return h('div', { 'data-bd-read-group': '' },
        h('div', { 'data-bd-row': '' }, h('button', { type: 'button', 'data-bd-btn': '', 'data-sm': '', disabled: disabled || !model || busy,
          onClick: ask }, busy ? '鲸鱼在读…' : '听听鲸鱼怎么想'),
          busy ? h('button', { type: 'button', 'data-bd-btn': '', 'data-sm': '', onClick: () => { flight.current?.abort(); flight.current = null; setBusy(false); setReply({ error: '已请求取消。在途用量可能仍会计费。' }) } }, '取消共读') : null,
          h('span', { 'data-bd-note': '' }, model ? '确认后仅发送原句与问题，可能计费。' : '可在运行设置选择会话模型。')),
        reply ? h('div', { 'data-bd-msg': '', role: 'status', style: { overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' } },
          reply.ok ? '鲸鱼的看法 · AI 生成 · ' + (reply.tokens == null ? '未计量' : reply.tokens + ' token') + ' ' + reply.answer : reply.error || '暂时无法共读。') : null)
    }
    // Deliberately literal matching. No embedding, background call or inferred
    // meaning. Count different adjacent character pairs, stable source order on ties.
    function localCandidate(passages, question, skip = -1) {
      const pairs = new Set()
      for (const word of question.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
        const chars = Array.from(word)
        for (let i = 1; i < chars.length; i++) pairs.add(chars[i - 1] + chars[i])
      }
      if (!pairs.size) return null
      const terms = [...pairs]
      let best = null
      for (let i = 0; i < passages.length; i++) {
        if (i === skip) continue
        const line = passages[i].quote.toLowerCase()
        const hits = terms.filter(pair => line.includes(pair))
        if (hits.length && (!best || hits.length > best.hits.length)) best = { index: i, hits }
        if (hits.length === terms.length) break
      }
      return best
    }
    function TrialFeedback({ version }) {
      const [task, setTask] = React.useState('第一次摘录')
      const [outcome, setOutcome] = React.useState('顺利完成')
      const [seconds, setSeconds] = React.useState('未计时')
      // Never serialize the status snapshot or accept notes, URLs, identities or free text.
      const select = (title, values, value, onChange) => h('label', { 'data-bd-feedback-option': '' }, title,
        h('select', { 'aria-label': title, value, onChange: e => { if (values.includes(e.target.value)) onChange(e.target.value) } },
          ...values.map(v => h('option', { key: v, value: v }, v))))
      const v = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(String(version)) ? String(version) : '本地版'
      const template = ['DeepMoYu ' + v, '体验项目　' + task, '完成情况　' + outcome, '自报耗时　' + seconds,
        '复现步骤（请用样例说明，勿附私人内容）', '我希望看到的结果'].join('\n')
      return h('details', { 'data-bd-local-tools': '', 'data-bd-local-feedback': '' },
        h('summary', {}, '试用反馈 · 生成本地模板'),
        h('div', { 'data-bd-read-group': '' },
          h('div', { 'data-bd-row': '' },
            select('体验项目', ['第一次摘录','找出停因','跨日追问','原句对照','分享卡片','AI 共读'], task, setTask),
            select('完成情况', ['顺利完成','需要帮助','没有完成'], outcome, setOutcome),
            select('自报耗时', ['未计时','5 秒以内','6 至 30 秒','31 至 60 秒','超过 60 秒'], seconds, setSeconds)),
          h('pre', {}, template),
          h('p', {}, '只下载以上内容。不会读取笔记、附带日志或自动上传。'),
          h('div', {}, h('a', { download: 'DeepMoYu-试用反馈.txt', href: 'data:text/plain;charset=utf-8,' + encodeURIComponent(template), 'data-bd-btn': '', 'data-sm': '' }, '下载反馈模板'))))
    }
    function LocalReader({ readOnly, model, offline }) {
      const [page, setPage] = React.useState('read')
      const [draft, setDraft] = React.useState('')
      const [sample, setSample] = React.useState(true)
      const [passages, setPassages] = React.useState(() => localPassages(readingSample))
      const [index, setIndex] = React.useState(1)
      const [lineInput, setLineInput] = React.useState('')
      const [note, setNote] = React.useState('')
      const [question, setQuestion] = React.useState('')
      const [book, setBook] = React.useState(null)
      const [message, setMessage] = React.useState('')
      const [image, setImage] = React.useState('')
      const [undo, setUndo] = React.useState('')
      const [anchor, setAnchor] = React.useState(null)
      const [thread, setThread] = React.useState(null)
      const [reason, setReason] = React.useState('样例把早晨和傍晚放在一起。这句记录了变化，适合回到第一句核对。')
      const current = passages[index]
      const button = (text, click, disabled = false, primary = false) => h('button', { type: 'button', 'data-bd-btn': '', 'data-sm': '', 'data-primary': primary ? '' : undefined, disabled, onClick: click }, text)
      const row = (...children) => h('div', { 'data-bd-row': '' }, ...children)
      const changePage = to => {
        if (page === 'paste' && to !== 'paste') setThread(null)
        setPage(to); setImage(''); setMessage('')
        if (to === 'book') setBook(readLocalNotes())
      }
      const canDiscard = () => !note.trim() || window.confirm('切换摘录会清空本句的意见，继续吗？')
      const select = (n, why, carry = '') => {
        setIndex(n); setReason(why); setLineInput(''); setMessage(''); setNote(''); setQuestion(carry); setImage(''); setUndo('')
      }
      const choose = (items, query, skip) => {
        const match = localCandidate(items, query, skip)
        if (match) {
          select(match.index, '这句和问题都出现了「' + match.hits.slice(0, 3).join('」「') + '」。匹配依据是相同的连续两个字，是否能回答还需你判断。', query)
        } else if (skip < 0) {
          select(0, query ? '没有找到相同的连续两个字。先从第一句读起，问题仍保留。' : '从你粘贴的第一句开始。输入问题后，可以在这份材料中找相似字词。', query)
        } else {
          setMessage('其他句子没有相同的连续两个字。可以改写问题或换材料。')
        }
      }
      const follow = item => {
        if (!canDiscard()) return
        if (draft.trim() && !window.confirm('将清空尚未摘录的草稿，继续选择新材料吗？')) return
        setThread(item); setAnchor(null); setNote(''); setQuestion(''); setDraft(''); setUndo(''); changePage('paste')
      }
      const start = isSample => {
        const items = localPassages(isSample ? readingSample : draft)
        if (!items.length) { setMessage('没有可阅读的文字。'); return }
        if (!canDiscard()) return
        if (!thread && question.trim() && !window.confirm('更换材料将清空目前的问题，继续吗？')) return
        setSample(isSample); setPassages(items); setAnchor(thread); setThread(null); changePage('read'); setDraft('')
        if (isSample && !thread) select(1, '这句记录了傍晚的变化，可与第一句的早晨记录对照。')
        else choose(items, thread?.question || '', -1)
      }
      const save = () => {
        if (readOnly || !question.trim() && !note.trim()) return
        const fresh = readLocalNotes()
        if (fresh.error && !fresh.saved.length) { setMessage(fresh.error); return }
        if (fresh.saved.length >= 3) { setMessage('已留三条。请先回看并移除一条，再保存新问题。'); return }
        const item = { ...current, sample, ordinal: index + 1, at: Date.now(), note: note.trim(), question: question.trim() }
        if (fresh.saved.some(v => v.quote === item.quote && v.question === item.question && v.note === item.note)) { setMessage('这条笔记已保存。'); return }
        try {
          const key = readingPrefix + item.at + '-' + Math.random().toString(36).slice(2)
          window.localStorage.setItem(key, JSON.stringify(item))
          setUndo(key); setMessage('已存入当前浏览器，可在「回看」中查看。')
        } catch { setMessage('浏览器未能保存，草稿仍在本页。') }
      }
      const remove = key => {
        if (!key?.startsWith(readingPrefix)) return
        try {
          window.localStorage.removeItem(key); setBook(readLocalNotes()); setMessage('已从当前浏览器移除。')
          if (key === undo) setUndo('')
          if (key === thread?.key) { setThread(null); setQuestion('') }
          if (key === anchor?.key) { setAnchor(null); if (question === anchor.question) setQuestion('') }
        } catch { setMessage('移除失败，请检查浏览器存储权限。') }
      }
      const preview = text => {
        try { setImage(readingCard(text)); setMessage('') }
        catch (err) { setMessage(err?.message || '生成预览失败。'); setImage('') }
      }
      const passage = (item, label = '') => h('div', { 'data-bd-quote': '' },
        h('span', {}, label + (item.sample ? '《潮间带观察》 · 原创样例' : '粘贴的材料') + '　/　第 ' + item.line + ' 行' + (item.ordinal ? ' · 摘录 ' + item.ordinal : '')),
        h('blockquote', {}, item.quote))
      const textInput = (label, value, setter, max, placeholder) => h('textarea', { 'data-bd-input': '', 'aria-label': label, placeholder, rows: 2, maxLength: max, value, spellCheck: false, autoComplete: 'off',
        onChange: e => { setter(e.target.value); setImage(''); setMessage('') } })
      const step = i => { if (i !== index && i >= 0 && i < passages.length && canDiscard()) select(i, '手动定位到当前原句。', question) }
      const compare = () => {
        if (!canDiscard()) return
        setAnchor({ ...current, sample, ordinal: index + 1 })
        select((index + 1) % passages.length, '已固定上一条。翻页可更换当前原句。对照只在本页显示。', question)
      }
      return h('section', { 'data-bd-reader': '', 'aria-label': '本地共读' },
        row(h('b', { 'data-bd-grow': '' }, '本地共读'),
          h('div', { 'data-bd-segments': '', role: 'group', 'aria-label': '共读视图' },
            ...[['read', '摘一句'], ['paste', '换材料'], ['book', '回看']].map(([id, label]) => h('button', { type: 'button', key: id, 'aria-pressed': page === id, onClick: () => changePage(id) }, label)))),
        page === 'paste' ? h('div', { 'data-bd-read-group': '' },
          h('p', {}, '最多 24,000 字符，按换行或句末标点分段，长句分为短摘录。不调用模型。'),
          thread ? h('div', { 'data-bd-quote': '' }, h('span', {}, '接着 ' + new Date(thread.at).toLocaleDateString('zh-CN') + ' 的问题'),
            h('blockquote', {}, thread.question), h('p', {}, '粘贴新材料后，按相同的连续两个字寻找线索，并保留旧原句作对照。'),
            button('取消续读', () => setThread(null))) : null,
          textInput('共读材料', draft, setDraft, 24000, '贴一段你想读的文字…'),
          row(button('开始摘录', () => start(false), !draft.trim(), true), button('使用原创样例', () => start(true)), h('span', {}, draft.length.toLocaleString() + ' / 24,000')),
          h('p', {}, '更换材料会清空未保存的摘录和意见。只粘贴有权处理的材料。'))
        : page === 'book' ? h('div', { 'data-bd-read-group': '' },
          h('p', {}, '最多保留三条，保存在当前浏览器的本地存储中。同站点、同浏览器配置下的其他人也能看到。'),
          book?.error ? h('p', { role: 'alert' }, book.error) : null,
          !book?.saved.length ? h('p', {}, '没有已保存的留题。先选一句原文，写下问题或自己的想法。') : null,
          ...(book?.saved || []).map(item => h('article', { key: item.key, 'data-bd-local-entry': '' },
            passage(item), item.question ? h('p', {}, '想追问　' + item.question) : null,
            item.note ? h('p', {}, '我的想法　' + item.note) : null,
            row(h('span', { 'data-bd-grow': '' }, new Date(item.at).toLocaleDateString('zh-CN')),
              item.question ? button('带着问题读新材料', () => follow(item)) : null,
              item.note && !readOnly ? button('预览分享卡', () => preview(item.note)) : null,
              button('移除留题', () => { if (window.confirm('移除这条已保存的原句和笔记？')) { remove(item.key); setImage('') } })))))
        : h('div', { 'data-bd-read-group': '' },
          anchor ? h('div', { 'data-bd-source-pair': '' },
            passage(anchor, anchor.at ? new Date(anchor.at).toLocaleDateString('zh-CN') + ' 留题 · ' : '已固定 · '),
            passage({ ...current, sample, ordinal: index + 1 }, '当前 · ')) : passage({ ...current, sample, ordinal: index + 1 }),
          anchor ? row(button('结束对照', () => { setAnchor(null); setReason('保留当前原句。') }), h('span', {}, '固定的一句仅供对照。确认共读时，模型将收到当前原句和输入框里的问题。')) : null,
          h('p', {}, sample && index === 1 ? '样例问题　同一块礁石，为什么傍晚才露出来？仅凭今天的观察，还不能推测明天的潮位。' : '你会怎样理解这句原文？可以记下不同意见，或留个下次想弄清楚的问题。'),
          row(button('上一句', () => step(index - 1), index === 0), button('下一句', () => step(index + 1), index === passages.length - 1),
            h('span', { 'data-bd-grow': '', role: 'status', 'aria-atomic': true }, (index + 1) + ' / ' + passages.length),
            passages.length > 8 ? h('label', {}, '跳到 ', h('input', { type: 'number', 'aria-label': '摘录序号', 'data-bd-input': '', style: { width: 82 }, min: 1, max: passages.length, value: lineInput, onChange: e => setLineInput(e.target.value) })) : null,
            passages.length > 8 ? button('定位', () => step(Number(lineInput) - 1), !Number.isInteger(Number(lineInput)) || lineInput < 1 || lineInput > passages.length) : null),
          row(!anchor && passages.length > 1 ? button('固定这句对照', compare) : null,
            h('details', { 'data-bd-local-tools': '' }, h('summary', {}, '为什么是这句？'), h('p', {}, reason))),
          h('div', { 'data-bd-note-fields': '' },
            h('label', { 'data-bd-read-label': '' }, '我的想法', textInput('我的想法', note, setNote, 240, '写下不同看法…')),
            h('label', { 'data-bd-read-label': '' }, '想追问的问题', textInput('想追问的问题', question, setQuestion, 140, '留待下次，翻页时保留…'))),
          question.trim() && passages.length > 1 ? row(button('这句没回答，换条线索', () => { if (canDiscard()) choose(passages, question, index) }),
            h('span', {}, '按字词在本材料里找，不调用模型。')) : null,
          h(ReadingReply, { key: JSON.stringify([index, current.quote, question, model]), model, quote: current.quote, question, disabled: readOnly || offline }),
          row(button('保存留题', save, readOnly || !note.trim() && !question.trim(), true),
            undo ? button('撤销留题', () => remove(undo)) : null, button('预览分享卡', () => preview(note), readOnly || !note.trim())),
          h('p', {}, readOnly ? '磁盘保护中，暂时无法保存或导出。' : '摘录和留题不调用模型。保存仅将本句和你的输入留在此浏览器，同站点可见。未保存内容离页清空。')),
        message ? h('div', { 'data-bd-msg': '', role: 'status' }, message) : null,
        image && !readOnly ? h('div', { 'data-bd-reading-card': '' }, h('img', { src: image, alt: '共读卡片预览' }),
          h('div', {}, h('p', {}, '仅导出「我的想法」。请确认不含隐私或无权分享的内容。若使用了 AI，发布时请按平台要求声明。'),
            row(h('a', { href: image, download: 'DeepMoYu-共读手记.png', 'data-bd-btn': '' }, '下载 PNG'), button('收起预览', () => setImage(''))))) : null)
    }

    function PetStatusCard({ st, fails }) {
      const fy = (st && st.feiyu) || {}
      const tok = fy.tokens || {}
      const budget = Number(tok.budget) || 0
      const measured = tok.thisRun !== null && tok.thisRun !== undefined && tok.thisRun !== ''
        && !tok.tokensUnknown && Number.isFinite(Number(tok.thisRun)) && Number(tok.thisRun) >= 0
      const used = measured ? Number(tok.thisRun) : null
      const left = !measured ? null : tok.left != null
        ? Math.max(0, Number(tok.left) || 0)
        : (budget > 0 ? Math.max(0, budget - used) : null)
      const fmtTok = (n) => (Number(n) || 0).toLocaleString()
      const rows = [
        ...(st?.health ? [['运行概况', healthNotice(st, fails)[0]], ['独立任务', st.health.paused ? st.health.learning?.paused === false ? '仅学习' : '已暂停' : '按各项设置执行']] : []),
        ['会话状态', fy.active ? '运行中' : '空闲'],
        ['运行轮次', fy.goal && fy.goal.rounds != null ? `${fy.goal.rounds} / ${fy.goal.maxRounds || '?'} 轮` : fy.source === 'manual' ? '手动刷站' : '—'],
        ['今日精选', `${Number(fy.pickedToday ?? (st && st.pickedToday) ?? 0)} / ${Number(st && st.config && st.config.perDay) || 0}`],
        ['今日动态', `${Number(fy.momentsToday ?? 0)} / ${Number(fy.momentPerDay ?? 0)}`],
        ['本次 token', !measured ? '未计量' : budget > 0
          ? `${used.toLocaleString()} / ${budget.toLocaleString()}${left != null ? `（剩 ${left.toLocaleString()}）` : ''}`
          : `${used.toLocaleString()} / 不限`],
        ['今日 token', fmtTok(st && st.tokensToday)],
        ['累计 token', fmtTok(st && st.tokensTotal)],
        ['后台状态', st ? (st.bgBusy ? '运行中' : '空闲') : '—'],
        ['登录状态', st ? (st.loggedIn ? '已登录' : '未登录') : (fails >= 3 ? '状态读取失败' : '读取中…')],
        ['当前模型', String(fy.modelActive || fy.model || (st && st.modelNow) || '—')],
      ]
      return h('div', { 'data-bd-pet-card': '' },
        h('div', { 'data-bd-pet-cardhead': '' }, h('b', {}, '运行状态'),
          h('span', {}, '每 5 秒刷新' + (Number(st && st.activeDays) > 0 ? ' · 连续运行 ' + st.activeDays + ' 天' : ''))),
        h('div', { 'data-bd-pet-status': '' },
          rows.map(([k, v]) => h('div', { 'data-bd-pet-kv': '', key: k }, h('span', {}, k), h('b', {}, v)))))
    }

    // Each mounted page owns its requests; late responses never update an unmounted page.
    function usePageResource(path, interval = 20000) {
      const [data, setData] = React.useState(null), [error, setError] = React.useState(''), [loading, setLoading] = React.useState(false)
      const lifetime = React.useRef(0), active = React.useRef(false), inFlight = React.useRef(false), missing = React.useRef(false)
      const currentPath = React.useRef(path); currentPath.current = path
      const reload = React.useCallback(async (manual = false) => {
        if (!active.current || currentPath.current !== path || inFlight.current || missing.current && !manual) return null
        const version = lifetime.current
        inFlight.current = true; if (manual) missing.current = false
        setLoading(true)
        try {
          const result = await jget(path)
          if (!result?.ok) throw new Error(result?.error || '读取失败')
          if (active.current && lifetime.current === version) { setData(result); setError('') }
          return result
        } catch (err) {
          if (active.current && lifetime.current === version) {
            missing.current = err?.status === 404 || /^HTTP 404\b/.test(String(err?.message || ''))
            setError(missing.current ? '当前后端尚未加载此功能，请完整重启 DSH 后重试。' : requestError(err))
          }
          return null
        } finally {
          if (lifetime.current === version) { inFlight.current = false; if (active.current) setLoading(false) }
        }
      }, [path])
      React.useEffect(() => {
        active.current = true; lifetime.current++; inFlight.current = false; missing.current = false; setData(null); setError('')
        reload()
        const timer = interval ? setInterval(() => { if (!document.hidden) reload() }, interval) : null
        return () => { active.current = false; lifetime.current++; if (timer !== null) clearInterval(timer) }
      }, [path, interval, reload])
      // Retire any poll started before a confirmed mutation. Its stale response
      // must not overwrite the receipt or swallow the requested refresh.
      const afterChange = patch => {
        if (!active.current || currentPath.current !== path) return
        lifetime.current++; inFlight.current = false; setLoading(false)
        if (patch) { setData(previous => ({ ...previous, ...patch })); setError('') }
        else return reload(true)
      }
      return { data, error, loading, reload, active, afterChange }
    }
    const autonomyMetric = (label, value) => h('span', { key: label }, h('b', {}, value != null && Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : '—'), label)
    function PetInboxPanel({ st, patch }) {
      const status = usePageResource('/autonomy'), [cursor, setCursor] = React.useState(''), [history, setHistory] = React.useState([])
      const page = usePageResource('/inbox?limit=30&cursor=' + encodeURIComponent(cursor))
      const [working, setWorking] = React.useState(false), [actionError, setActionError] = React.useState('')
      const lock = React.useRef(false), cfg = st?.config || {}, summary = status.data?.inbox || {}, counts = summary.counts || {}
      const sync = async () => {
        if (lock.current) return
        lock.current = true; setWorking(true); setActionError('')
        try {
          const result = await jpost('/autonomy/tick', { task: 'inbox' })
          if (!result?.ok) throw new Error(result?.error || '收件检查未完成')
          if (status.active.current) await Promise.all([status.reload(true), page.reload(true)])
        } catch (err) { if (status.active.current) setActionError(String(err?.message || err)) }
        finally { lock.current = false; if (status.active.current) setWorking(false) }
      }
      const labels = { discovered: '已收件', needs_context: '补充上下文中', ready: '候选消息', sending: '正在回复', retry_wait: '等待重试', sent: '已回复', needs_attention: '需核对', excluded: '已排除' }
      const channels = { dm: '私信', received: '收到的回复', video: '视频评论', opus: '动态评论' }
      const rows = Array.isArray(page.data?.items) ? page.data.items : []
      return h('section', { 'data-bd-sec': '', 'data-bd-inbox-panel': '' },
        h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, h('b', {}, '收件记录')),
          h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: working || !canReadPlatform(st) || st?.health?.paused || criticalDisk(st), onClick: sync }, working ? '正在检查…' : '检查新消息')),
        h('div', { 'data-bd-autonomy-metrics': '' }, ...(st?.health?.inbox ? [autonomyMetric('近期候选', st.health.inbox.recent), autonomyMetric('历史记录', st.health.inbox.archived)] : [autonomyMetric('待处理', summary.pending)]), autonomyMetric('已回复', counts.sent), autonomyMetric('需核对', summary.attention)),
        h(ToggleRow, { label: '自动处理收件待办', on: cfg.inboxAutoReply !== false, disabled: working || !canPublish(st),
          note: !canPublish(st) ? '旧设置不生效。历史记录供本地查阅，不补发消息。' : '按各通道授权检查近期消息。历史记录仅供回看。', onChange: value => patch({ inboxAutoReply: value }, '自动处理收件待办') }),
        status.error || page.error || actionError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, actionError || page.error || status.error,
          h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => { status.reload(true); page.reload(true) } }, '重新读取收件箱')) : null,
        !page.data && !page.error ? h('div', { 'data-bd-note': '', role: 'status' }, '正在读取收件待办…') : null,
        rows.length ? h('div', { 'data-bd-inbox-list': '', tabIndex: 0, 'aria-label': '收件待办列表' }, ...rows.map(row => h('article', { 'data-bd-inbox-item': '', key: row.id },
          h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-badge': '' }, channels[row.source] || '收件'), h('b', { 'data-bd-grow': '' }, row.name || '用户'),
            h('span', { 'data-bd-note': '' }, labels[row.state] || '状态待核对')),
          h('p', {}, row.content || '这条消息没有可显示的文字。'),
          row.title ? h('div', { 'data-bd-note': '' }, row.title) : null,
          row.reason ? h('div', { 'data-bd-note': '' }, String(row.reason)) : null,
          row.nextAttemptAt ? h('div', { 'data-bd-note': '' }, '下次尝试：' + petFmtTime(row.nextAttemptAt)) : null)))
          : page.data ? h('div', { 'data-bd-note': '' }, '目前没有收件待办。新消息会在检查后出现在这里。') : null,
        h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, '每 20 秒刷新本页 · 离开页面后停止'),
          history.length ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => { setCursor(history[history.length - 1]); setHistory(history.slice(0, -1)) } }, '上一页收件') : null,
          page.data?.next_cursor ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => { setHistory([...history, cursor]); setCursor(String(page.data.next_cursor)) } }, '下一页收件') : null))
    }

    function PetAutonomyStatus({ kind, st, setSt, patch, busy }) {
      const [modelDraft, setModelDraft] = React.useState(null)
      const [confirmRetry, setConfirmRetry] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const retryStalled = async () => {
        if (working || lock.current) return
        if (!confirmRetry) { setConfirmRetry(true); return }
        lock.current = true; setWorking(true); setConfirmRetry(false); setActionError(''); setNotice('')
        try {
          const result = await jpost('/learning/retry-stalled', { confirm: true })
          if (!result?.ok) throw new Error(result?.error || '重新排队失败')
          if (!resource.active.current) return
          setNotice('已重新排队 ' + Number(result.requeued || 0) + ' 项，等待下一次任务处理。')
          await resource.afterChange()
        } catch (error) { if (resource.active.current) setActionError(requestError(error, true)) }
        finally { lock.current = false; if (resource.active.current) setWorking(false) }
      }
      const resource = usePageResource('/autonomy'), [working, setWorking] = React.useState(false), [actionError, setActionError] = React.useState('')
      const lock = React.useRef(false), cfg = st?.config || {}, data = resource.data?.[kind === 'learning' ? 'learning' : 'stickerReview'] || {}
      const learning = kind === 'learning'
      const models = Array.isArray(st?.models) ? st.models.filter(m => m?.id) : []
      const saved = cfg.learnReviewModelId || '', selected = modelDraft ?? saved
      const changed = learning && selected.trim() !== saved
      const effective = saved || cfg.backgroundModelId || cfg.modelId || (data.selectedModel ? '' : data.model) || ''
      const current = !learning || data.model === undefined || data.model === effective
      const learningBlocked = current && (data.blocked ?? st?.health?.learningBlocked)
      const modelLocked = Boolean(working || busy || data.running || st?.learnReview?.running)
      const paused = learning ? data.paused ?? st?.health?.learning?.paused ?? resource.data?.paused ?? st?.health?.paused : st?.health?.paused
      const pauseReason = data.pauseReason ?? st?.health?.learning?.pauseReason ?? st?.health?.pauseReason
      const resumeUnavailable = lowDisk(st) || pauseReason === 'control-unreadable' || changed || !current || !effective || data.canStart === false
      const pauseHint = pauseReason === 'control-unreadable' ? '无法读取暂停设置，请检查运行目录与写入权限。'
        : lowDisk(st) ? '请先腾出至少 1 GiB 可用空间，再恢复学习。'
        : changed ? '请先保存学习模型。' : !effective ? '请先选择学习模型。' : !current ? '学习模型已变更，请刷新状态。'
        : '仅恢复学习，其他任务保持原状态。按下方设置处理已有材料，可能产生模型费用。'
      const canRun = !paused && !criticalDisk(st) && !working && !data.running && (!learning ||
        Boolean(resource.data && !resource.error && current && !changed && !modelLocked && data.canStart !== false))
      const toggleLearning = async () => {
        if (lock.current || working || busy || paused && resumeUnavailable) return
        if (paused && !window.confirm('仅恢复学习？将按已开启的提炼和审核设置，把已有公开材料提交给 ' + effective + '，可能产生模型费用。收件、手记和表情补审保持原状态。')) return
        lock.current = true; setWorking(true); setNotice(''); setActionError(''); setConfirmRetry(false)
        try {
          const result = await jpost('/learning/pause', paused ? { paused: false, model: effective } : { paused: true })
          if (!result?.ok || result.paused !== !paused) throw new Error(result?.error || '未能确认学习状态，请刷新核对。')
          if (!resource.active.current) return
          const next = result.learning || { ...data, paused: result.paused, pauseReason: result.paused ? 'manual' : '' }
          resource.afterChange({ learning: next })
          setSt(prev => prev?.health ? { ...prev, health: { ...prev.health, learning: { ...prev.health.learning, paused: result.paused, pauseReason: next.pauseReason } } } : prev)
          if (!result.paused) setNotice(next.blocked ? '已解除学习暂停。请检查学习模型，然后点击「处理学习队列」重试。' : '已恢复学习。可等待自动处理，或点击「处理学习队列」处理一批。')
        } catch (error) {
          if (resource.active.current) setActionError(error?.status === 404 ? '此版本未加载单独学习控制，请完整重启 DSH。' : requestError(error, true))
        } finally { lock.current = false; if (resource.active.current) setWorking(false) }
      }
      const historyDate = at => at && Number.isFinite(new Date(at).getTime())
        ? ' · ' + new Date(at).toLocaleString('zh-CN', { hour12: false }) : ''
      const saveLearningModel = async () => {
        if (!changed || lock.current || modelLocked) return
        lock.current = true; setWorking(true); setActionError(''); setConfirmRetry(false); setNotice('')
        try {
          if (!(await patch({ learnReviewModelId: selected.trim() }, '学习模型')) || !resource.active.current) return
          setModelDraft(null)
          await resource.afterChange()
        } finally { lock.current = false; if (resource.active.current) setWorking(false) }
      }
      const learningPicker = () => {
        const input = { 'data-bd-input': '', 'aria-label': '学习模型', value: selected, disabled: modelLocked,
          onChange: e => { setModelDraft(e.target.value); setNotice(''); setConfirmRetry(false); setActionError('') } }
        return h('div', { 'data-bd-learning-model': '' },
          h('div', { 'data-bd-row': '' },
            h('label', { 'data-bd-field': '', 'data-bd-grow': '', style: { minWidth: 0, flex: '1 1 190px' } },
              h('span', { 'data-bd-label': '' }, '学习模型'),
              models.length ? h('select', input,
                h('option', { value: '' }, '跟随后台模型'),
                selected && !models.some(m => m.id === selected) ? h('option', { value: selected }, selected + '（清单外）') : null,
                ...models.map(m => h('option', { key: m.id, value: m.id }, m.label || m.id)))
              : h('input', { ...input, type: 'text', maxLength: 200, placeholder: 'provider/model，留空 = 跟随后台模型' })),
            changed ? h('button', { 'data-bd-btn': '', 'data-sm': '', 'data-primary': '', type: 'button', disabled: modelLocked, onClick: saveLearningModel }, '保存学习模型') : null),
          h('div', { 'data-bd-note': '', style: { overflowWrap: 'anywhere' } },
            changed ? '保存后，下一次提炼和审核会使用新设置，可能产生模型费用。'
              : '提炼和审核共用' + (effective ? ' · ' + effective : '同一个模型') + '。记忆检索在本地完成。'))
      }
      const run = async () => {
        if (lock.current || !canRun) return
        lock.current = true; setWorking(true); setActionError(''); setNotice(''); setConfirmRetry(false)
        try {
          const result = await jpost('/autonomy/tick', learning ? { task: 'learning', model: effective } : { task: 'stickers' })
          if (!result?.ok) throw new Error(result?.error || result?.extraction?.error || result?.review?.error || '本次处理未完成')
          if (learning && resource.active.current) {
            const reasons = [result.reason, result.extraction?.reason, result.review?.reason]
            setNotice(reasons.includes('daily-budget') ? '已达到今日学习预算或次数上限，未完成的任务将保留。'
              : reasons.includes('busy') ? '学习任务正在运行，请稍后查看。'
              : reasons.includes('model-blocked') ? '学习任务暂不可用，请检查模型与预算。'
              : result.extraction?.skipped && result.review?.skipped ? '当前没有可处理的任务，请检查自动提炼、审核开关或停滞项。'
              : '本次学习处理已完成。')
          }
        } catch (err) { if (resource.active.current) setActionError(requestError(err, true)) }
        finally { if (resource.active.current) await resource.afterChange(); lock.current = false; if (resource.active.current) setWorking(false) }
      }
      return h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-autonomy-panel': kind },
        h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, h('b', {}, learning ? '从阅读里学到东西' : '把旧表情重新看一遍')),
          h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: !canRun, onClick: run }, working ? '正在处理…' : learning ? '处理学习队列' : '补审旧表情')),
        learning ? h('div', { 'data-bd-learning-setup': '' }, learningPicker(),
          typeof paused === 'boolean' ? h('div', { 'data-bd-row': '', 'data-bd-learning-control': '', 'data-paused': paused ? '' : undefined },
          h('div', { 'data-bd-grow': '' },
            h('b', {}, paused ? '学习已暂停' : data.running ? '学习处理中' : '学习已启用'),
            paused ? h('div', { 'data-bd-note': '' }, pauseHint) : null),
          h('button', { type: 'button', 'data-bd-btn': '', 'data-sm': '', 'data-primary': paused ? '' : undefined,
            disabled: working || Boolean(busy) || (paused && (!resource.data || !!resource.error || resumeUnavailable)), onClick: toggleLearning }, paused ? '仅恢复学习' : '暂停学习')) : null) : null,
        h(ToggleRow, { label: learning ? '阅读后自动提炼经验' : '自动补审旧表情', on: learning ? cfg.learningAutoCollect !== false : cfg.stickerAutoReview !== false,
          disabled: working, note: learning ? '从实际字幕和公开互动提炼候选，核对原文后进入待审；不会因为只看见标题就记成知识。'
            : '给旧图补上图意、情绪与适用场景；没有完成视觉审核的图片不冒充新审核结果。',
          onChange: value => patch({ [learning ? 'learningAutoCollect' : 'stickerAutoReview']: value }, learning ? '自动学习提炼' : '旧表情自动补审') }),
        learning ? h('div', { 'data-bd-autonomy-metrics': '' }, autonomyMetric('待提炼', data.queued), data.ready != null ? autonomyMetric('可提炼', data.ready) : null, autonomyMetric('停滞', data.stalled), autonomyMetric('已处理来源', data.completed))
          : h('div', { 'data-bd-note': '', role: 'status' }, !resource.data ? '正在读取补审状态…' : data.running ? '正在补审，一张张核对实际图片。' : `还有 ${Math.max(0, Number(data.pending) || 0)} 张等待视觉补审。`),
        learning && data.todayBudget && data.dailyLimit != null && data.dailyCallsLimit != null ? h('div', { 'data-bd-note': '' },
          '今日学习 · 已预留 ' + Number(data.todayBudget.reservedTokens || 0) + ' / ' + data.dailyLimit + ' token · 已请求 ' + Number(data.todayBudget.calls || 0) + ' / ' + data.dailyCallsLimit + ' 次') : null,
        learning && data.full ? h('div', { 'data-bd-note': '', 'data-bd-full-queue': '' }, '队列已满，仅暂停接收新证据。',
          cfg.learningAutoCollect === false ? '开启自动提炼后再处理积压。' : '提炼成功后会腾出位置。',
          data.refusedSinceStart > 0 ? '本次运行已拒收 ' + data.refusedSinceStart + ' 次。' : '') : null,
        learning && data.stalled > 0 ? h('div', { 'data-bd-row': '' },
          h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: !canRun || learningBlocked || cfg.learningAutoCollect === false,
            onClick: retryStalled }, confirmRetry ? '确认重新排队' : '重新排队停滞项'),
          confirmRetry ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setConfirmRetry(false) }, '取消') : null,
          h('span', { 'data-bd-note': '' }, '仅重置停滞项的重试次数，不释放容量。' + (confirmRetry ? '后续处理可能产生模型费用。' : ''))) : null,
        notice && !paused && !data.running ? h('div', { 'data-bd-note': '', role: 'status' }, notice) : null,
        learning && data.lastResult ? h('div', { 'data-bd-note': '', 'data-bd-learn-history': '' }, '上次提炼' + historyDate(data.lastResult.at) + ' · 新增 ' + Number(data.lastResult.added || 0) + ' 条，合并 ' + Number(data.lastResult.merged || 0) + ' 条') : null,
        learning && data.lastReviewResult ? h('div', { 'data-bd-note': '', 'data-bd-learn-history': '' }, '上次审核' + historyDate(data.lastReviewResult.at) + ' · 批准 ' + Number(data.lastReviewResult.approved || 0) + ' 条，拒绝 ' + Number(data.lastReviewResult.rejected || 0) + ' 条') : null,
        resource.error || actionError || !current || data.lastError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, actionError || resource.error || (!current ? '学习模型已变更，请刷新状态。' : requestError(data.lastError, true)),
          h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: working || resource.loading, onClick: () => { setActionError(''); resource.reload(true) } }, '刷新处理状态')) : null)
    }

    function renderJournalMarkdown(text) {
      const inline = line => {
        const parts = [], pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
        let start = 0
        for (const match of line.matchAll(pattern)) {
          parts.push(line.slice(start, match.index))
          parts.push(h('a', { key: match.index, href: match[2], target: '_blank', rel: 'noopener noreferrer' }, match[1]))
          start = match.index + match[0].length
        }
        parts.push(line.slice(start)); return parts
      }
      return String(text || '').split(/\r?\n/).filter(line => line.trim() && !/^\s*<!--.*-->\s*$/.test(line))
        .map((line, index) => {
          const heading = line.match(/^(#{1,3})\s+(.+)$/)
          if (heading) return h(heading[1].length === 1 ? 'h2' : 'h3', { key: index }, ...inline(heading[2]))
          if (/^>\s?/.test(line)) return h('blockquote', { key: index }, ...inline(line.replace(/^>\s?/, '')))
          return h('p', { key: index }, ...inline(line.replace(/^[-*]\s+/, '• ')))
        })
    }
    function PetDailyJournal({ st, patch, copyText }) {
      const [day, setDay] = React.useState(st?.today || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()))
      const resource = usePageResource('/journal?day=' + encodeURIComponent(day), 0), [working, setWorking] = React.useState(false), [actionError, setActionError] = React.useState('')
      const lock = React.useRef(false), cfg = st?.config || {}, data = resource.data
      const generate = async () => {
        if (lock.current || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return
        lock.current = true; setWorking(true); setActionError('')
        try {
          const result = await jpost('/journal/generate', { day })
          if (!result?.ok) throw new Error(result?.error || '手记暂未生成')
          if (resource.active.current) await resource.reload(true)
        } catch (err) { if (resource.active.current) setActionError(String(err?.message || err)) }
        finally { lock.current = false; if (resource.active.current) setWorking(false) }
      }
      return h('section', { 'data-bd-sec': '', 'data-bd-journal-panel': '' },
        h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, h('b', {}, '大肥鱼的每日手记')),
          h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-note': '' }, '手记日期'), h('input', { 'data-bd-input': '', type: 'date', 'aria-label': '手记日期', value: day, onChange: e => { if (e.target.value) setDay(e.target.value) } }))),
        h(ToggleRow, { label: '每天写一篇手记', on: cfg.journalEnabled !== false, disabled: working,
          note: '记录真正读过的视频、自己的感想和还想追问的事。北京时间 23:30 整理当天手记，重启后补上遗漏日期。', onChange: value => patch({ journalEnabled: value }, '每日手记') }),
        h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, data ? `${Number(data.evidenceCount) || 0} 份阅读依据 · ${Number(data.reflectionCount) || 0} 条已保存感想`
          + (data.finalizedRevision >= 0 ? ' · 已定稿' : data.exists ? ' · 持续补充中' : ' · 尚未生成') : '按日期读取 Markdown 手记'),
          h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: working || resource.loading, onClick: () => resource.reload(true) }, '刷新手记'),
          h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: working || resource.loading, onClick: generate }, working ? '正在整理…' : '整理这一天')),
        resource.error || actionError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, actionError || resource.error) : null,
        data?.text ? h('div', { 'data-bd-journal-paper': '', tabIndex: 0, 'aria-label': '每日手记 Markdown 预览' }, ...renderJournalMarkdown(data.text))
          : h('div', { 'data-bd-note': '', role: 'status' }, resource.loading ? '正在翻开这一天…' : '这一天还没有手记。可以先读几条视频，再回来整理。'),
        data?.text ? h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, data.path || ''),
          h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => copyText(data.text) }, '复制 Markdown')) : null)
    }

    /* 🪞 弹窗头像：角色立绘的脸部特写（/pet/image?name=face，服务端白名单路由）。
       图挂了（路由不在/文件丢了）自动退回原来的线条图标，不留破图框。 */
    // Read the selected workspace without accepting client-provided permissions.
    function newSessionContext(ctx) {
      try {
        const workspace = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
        const sourceSessionId = workspace?.selection?.getSnapshot?.()?.sessionId
        const items = workspace?.workspaces?.list?.getSnapshot?.()?.items || []
        const owner = sourceSessionId ? items.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(sourceSessionId)) : null
        return { ...(sourceSessionId ? { sourceSessionId } : {}), ...(owner?.workspaceId ? { workspaceId: owner.workspaceId } : {}) }
      } catch { return {} }
    }
    // The server exposes only verified studio packages; keep legacy date playback separate.
    function pvGalleryRows(value) {
      const productions = Array.isArray(value?.productions) ? value.productions : []
      const videos = Array.isArray(value?.videos) ? value.videos : []
      return [
        ...productions.filter((item) => item?.id && item.file && (item.stage === 'done' || (!item.stage && item.status === 'done')) && item.verification !== false && item.verification?.ok !== false && item.verified !== false)
          .map((item) => ({ ...item, key: 'studio:' + item.id })),
        ...videos.filter((item) => item?.file && /^\d{4}-\d{2}-\d{2}$/.test(String(item.date || '')))
          .map((item) => ({ ...item, key: 'legacy:' + item.date, legacy: true })),
      ]
    }
    function PetIcon({ name }) {
      const paths = {
        play: ['M8 5l11 7-11 7z'], moon: ['M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13z'],
        list: ['M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01'],
        gear: ['M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z', 'M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0'],
        pulse: ['M3 12h4l3-8 4 16 3-8h4'], hide: ['M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.4 5.3A10.2 10.2 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3 3.7M6.2 6.2A22 22 0 0 0 2 12s4 7 10 7a10.3 10.3 0 0 0 5-1.3'],
        sliders: ['M4 7h16M4 17h16M8 4v6M16 14v6'], spark: ['M12 3l2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4z'],
        compass: ['M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0', 'M16 8l-3 5-5 3 3-5z'],
        film: ['M4 4h16v16H4zM8 4v16M16 4v16M4 8h4M4 16h4M16 8h4M16 16h4'],
        chip: ['M7 7h10v10H7zM9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4'],
        dots: ['M5 12h.01M12 12h.01M19 12h.01'], key: ['M14 7a5 5 0 1 1-10 0 5 5 0 0 1 10 0M13 10l8 8M17 14l-2 2M20 17l-2 2'],
      }
      return h('svg', { 'data-bd-ico': name, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        ...(paths[name] || paths.list).map((d, i) => h('path', { key: i, d })))
    }

    // 插画使用静态路径，独立于按钮与文字，不加载外部素材。
    function Coastline() {
      return h('svg', { 'data-bd-coast': '', viewBox: '0 0 640 88', fill: 'none', 'aria-hidden': true, focusable: 'false' },
        h('circle', { cx: 403, cy: 43, r: 29, fill: '#f5d9ac' }),
        h('path', { fill: '#d9e5dc', d: 'M0 79Q44 72 83 69C145 64 163 29 211 47S278 51 300 45Q318 39 346 52L397 66L467 45Q501 25 541 38T640 15V88H0Z' }),
        h('path', { fill: '#bfd7d1', d: 'M28 82Q90 70 150 66T235 52Q247 46 273 55T355 64L437 70Q474 56 499 57C534 59 564 35 591 38L640 33V88H28Z' }),
        h('path', { fill: '#eaf3eb', d: 'M0 83Q169 61 296 61L640 60V88H0Z' }),
        h('path', { fill: '#bedbd6', d: 'M0 88Q70 74 209 72T371 71Q459 74 521 68T640 65V88Z' }),
        h('path', { fill: '#94bdb9', d: 'M112 88Q139 77 205 76C277 75 296 87 385 82L541 75L640 80V88Z' }),
        h('path', { stroke: '#ffffee', strokeWidth: 2, strokeLinecap: 'round', d: 'M366 64h60m-45 4h54m-40 5h18m-35 4h24m7 1h9m-29 5h16m-125-8h46m11-7h22m105 7h19M191 81h36' }),
        h('path', { fill: '#78a59f', d: 'M469 73Q486 70 504 61T535 54Q551 46 578 54T640 53V75Z' }),
        h('path', { fill: '#568985', d: 'M445 84Q485 83 508 75T554 65Q574 61 589 65T640 57V88H445Z' }),
        h('path', { stroke: '#5f8b88', strokeWidth: 1.6, strokeLinecap: 'round', d: 'M274 28q8-1 12 5 2-7 9-9m12 13q5-1 9 3 2-5 7-6m-75 5q5 0 7 3 2-4 6-5' }),
        h('path', { fill: '#fffbea', d: 'M525 57l3-27h9l3 26zM529 23h7v7h-7z' }),
        h('path', { fill: '#d38561', d: 'M526 23l6.5-5 6.5 5zM527 38h11l1 5h-13z' }),
        h('path', { stroke: '#426c6d', strokeWidth: 1.5, strokeLinecap: 'round', d: 'M532.5 18v-3M526 30h13m-10-6v5m7-5v5m-4 19v5' }),
        h('path', { fill: '#598783', d: 'M541 55l6-15 6 14zm11-1 4-11 5 12zM505 62l4-13 5 10z' }))
    }

    function LaunchIllustration({ night }) {
      return h('svg', { 'data-bd-vignette': '', viewBox: '0 0 144 86', fill: 'none', 'aria-hidden': true, focusable: 'false' },
        night ? h('g', {},
          h('path', { fill: '#e5b473', d: 'M96 10a17 17 0 1 0 19 22A17 17 0 0 1 96 10' }),
          h('path', { fill: '#8096b0', d: 'M59 15l1.6 5.3L66 22l-5.4 1.7L59 29l-1.6-5.3L52 22l5.4-1.7zM123 11l1 3 3 1-3 1-1 3-1-3-3-1 3-1zM34 41l1 3 3 1-3 1-1 3-1-3-3-1 3-1z' }),
          h('path', { fill: '#63829e', d: 'M68 69C71 47 46 54 41 32Q64 30 76 45Q83 31 105 35C101 52 78 49 83 69Z' }),
          h('path', { fill: '#8baac1', d: 'M41 32Q54 47 68 49Q73 50 76 45Q64 30 41 32M76 45Q81 49 88 44L105 35Q83 31 76 45' }),
          h('path', { stroke: '#9cb4c9', strokeWidth: 2, strokeLinecap: 'round', d: 'M56 59l-4-4m39 1 5-4m-35 4-2-4' }))
        : h('g', {},
          h('circle', { cx: 98, cy: 36, r: 18, fill: '#f3c78e' }),
          h('path', { stroke: '#629b91', strokeWidth: 1.6, strokeLinecap: 'round', d: 'M72 13v46M32 29q5 0 8 4 1-5 7-6m-2-7q4 0 6 3 1-4 5-5' }),
          h('path', { fill: '#d08460', d: 'M73 14l14 3-14 4z' }),
          h('path', { fill: '#fffff8', stroke: '#8cb7aa', strokeLinejoin: 'round', d: 'M69 21Q54 34 45 52H69ZM76 27L94 52H76Z' }),
          h('path', { fill: '#437971', d: 'M40 56H103L92 65H49Z' })),
        h('path', { fill: night ? '#afc8dd' : '#a2d2c4', d: 'M0 65Q20 55 43 61T87 60Q110 54 144 60V78Q128 69 99 71T40 70Z' }),
        h('path', { fill: night ? '#88a9c3' : '#72b2a4', d: 'M16 70Q35 61 60 66T101 68Q127 62 145 69V82Q122 72 98 75T52 73Z' }),
        h('path', { stroke: '#fff', strokeWidth: 1.5, strokeLinecap: 'round', d: 'M36 67h13m30 5h20m9-8h16M61 69h6' }))
    }

    function SettingsAvatar() {
      const [imgOk, setImgOk] = React.useState(true)
      if (!imgOk) return h(PetIcon, { name: 'sliders' })
      return h('div', { 'data-bd-settings-mark': '', 'aria-hidden': true },
        h('img', { 'data-bd-settings-avatar': '', src: PET_AVATAR_URL, alt: '', draggable: false, onError: () => setImgOk(false) }))
    }

    function petTabStops(container) {
      if (!container?.querySelectorAll) return []
      return Array.from(container.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],summary,[tabindex="0"]')).filter((el) => {
        if (el.tabIndex < 0 || !el.getClientRects().length) return false
        for (let parent = el.parentElement; parent && parent !== container; parent = parent.parentElement) {
          if (parent.tagName === 'DETAILS' && !parent.open) {
            const summary = Array.from(parent.children).find((child) => child.tagName === 'SUMMARY')
            if (!summary?.contains(el)) return false
          }
        }
        return true
      })
    }

    function PetCompanionSettings({ st, busy, patch, say }) {
      const cfg = st?.config || {}
      const initial = () => ({ chatterFrequency: cfg.chatterFrequency || 'normal', notificationLevel: cfg.notificationLevel || 'normal',
        focusMode: cfg.focusMode === true, quietHoursEnabled: cfg.quietHoursEnabled === true,
        quietHoursStart: cfg.quietHoursStart || '23:00', quietHoursEnd: cfg.quietHoursEnd || '08:00', petReducedMotion: cfg.petReducedMotion === true })
      const [draft, setDraft] = React.useState(initial)
      /* 📌 P3-39：挂载时的初始快照。保存只提交与快照**不同**的键 —— 没动过的键不再
       *   整包重发（以前每次都把七个键原样打回 /config，纯噪音写入）；全没动就提示
       *   「没有改动」。 */
      const [baseline, setBaseline] = React.useState(initial)
      const tell = (text, tone) => { if (typeof say === 'function') say(String(text || ''), tone) }
      const update = (key, value) => setDraft(old => ({ ...old, [key]: value }))
      const toggle = (key, title, note) => ToggleRow({ label: title, note, on: draft[key], disabled: Boolean(busy), onChange: value => update(key, value) })
      return h('div', { 'data-bd-companion-settings': '' },
        h('div', { 'data-bd-h': '' }, h('b', {}, '陪伴节奏')),
        h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '主动闲聊频率'),
          h('select', { 'data-bd-input': '', value: draft.chatterFrequency, disabled: Boolean(busy), onChange: e => update('chatterFrequency', e.target.value) },
            ...[['rare', '低频 · 约 4–6 小时'], ['normal', '标准 · 约 2–3.5 小时'], ['lively', '高频 · 约 45–90 分钟']].map(([value, label]) => h('option', { key: value, value }, label)))),
        h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '主动提醒范围'),
          h('select', { 'data-bd-input': '', value: draft.notificationLevel, disabled: Boolean(busy), onChange: e => update('notificationLevel', e.target.value) },
            ...[['minimal', '重要结果与待办'], ['normal', '标准 · 结果、学习与精选'], ['all', '全部 · 包含运行状态变化']].map(([value, label]) => h('option', { key: value, value }, label)))),
        toggle('focusMode', '工作专注模式', '暂停闲聊与一般提醒。任务继续运行，结果和错误记录保留。'),
        toggle('quietHoursEnabled', '夜间安静时段', '仅限制主动提醒，不影响会话、后台和定时任务。'),
        draft.quietHoursEnabled ? h('div', { 'data-bd-row': '' },
          h('label', { 'data-bd-field': '' }, '安静开始', h('input', { 'data-bd-input': '', type: 'time', value: draft.quietHoursStart, disabled: Boolean(busy), onChange: e => update('quietHoursStart', e.target.value) })),
          h('label', { 'data-bd-field': '' }, '安静结束', h('input', { 'data-bd-input': '', type: 'time', value: draft.quietHoursEnd, disabled: Boolean(busy), onChange: e => update('quietHoursEnd', e.target.value) })),
          h('span', { 'data-bd-note': '' }, draft.quietHoursStart === draft.quietHoursEnd ? '起止时间相同，安静时段不生效。' : '按本地时间执行，支持跨午夜。')) : null,
        toggle('petReducedMotion', '减少桌宠动效', '停用浮动、泡泡和事件动画，并遵循系统的减少动态效果设置。'),
        h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, '当前：' + (st?.companion?.label || '自然陪伴')),
          h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy), onClick: async () => {
            /* P3-39：只提交与初始快照不同的键，没有改动就不发请求 */
            const changed = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== baseline[key]))
            if (!Object.keys(changed).length) { tell('陪伴节奏：没有改动'); return }
            if (await patch(changed, '陪伴节奏')) setBaseline({ ...draft })
          } }, '保存陪伴节奏')))
    }

    function PetBrowseSettings({ st, busy, patch, say }) {
      const cfg = st?.config || {}
      const initial = () => ({ browseTopics: Array.isArray(cfg.browseTopics) ? [...cfg.browseTopics] : [],
        keywords: (Array.isArray(cfg.keywords) ? cfg.keywords : []).join('\n'),
        browseAvoidKeywords: (Array.isArray(cfg.browseAvoidKeywords) ? cfg.browseAvoidKeywords : []).join('\n'),
        browseExplorePercent: String(cfg.browseExplorePercent ?? 25), browseMinMinutes: String(cfg.browseMinMinutes ?? 0),
        browseMaxMinutes: String(cfg.browseMaxMinutes ?? 0), browseRecentDays: String(cfg.browseRecentDays ?? 7), browseSort: cfg.browseSort || 'click',
        browseMinViews: String(cfg.browseMinViews ?? 50000) })
      const [draft, setDraft] = React.useState(initial)
      const [baseline, setBaseline] = React.useState(initial)
      const update = (key, value) => setDraft(old => ({ ...old, [key]: value }))
      const topics = ['科技', '知识', '生活', '美食', '游戏', '动画', '音乐', '影视', '动物', '运动', '旅行']
      const field = (label, control) => h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, label), control)
      const select = (key, label, options) => field(label, h('select', { 'data-bd-input': '', 'aria-label': label, value: draft[key], disabled: Boolean(busy), onChange: e => update(key, e.target.value) },
        ...options.map(([value, text]) => h('option', { key: value, value }, text))))
      const minutes = (key, label) => field(label, h('input', { 'data-bd-input': '', 'aria-label': label, type: 'number', min: 0, max: 1440, step: 1,
        value: draft[key], disabled: Boolean(busy), onChange: e => update(key, e.target.value), style: { width: '100%', boxSizing: 'border-box' } }))
      const save = async () => {
        const integer = (key, max, label) => {
          const value = Number(draft[key])
          if (String(draft[key]).trim() === '' || !Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(label + '需要填写 0 至 ' + max + ' 之间的整数')
          return value
        }
        try {
          const value = { ...draft, keywords: [...new Set(draft.keywords.split('\n').map(word => word.trim()).filter(Boolean))],
            browseAvoidKeywords: [...new Set(draft.browseAvoidKeywords.split('\n').map(word => word.trim()).filter(Boolean))],
            browseExplorePercent: integer('browseExplorePercent', 100, '探索比例'), browseRecentDays: integer('browseRecentDays', 365, '发布时间'),
            browseMinMinutes: integer('browseMinMinutes', 1440, '最短时长'), browseMaxMinutes: integer('browseMaxMinutes', 1440, '最长时长'),
            browseMinViews: integer('browseMinViews', 2_000_000_000, '最低播放量') }
          if (value.browseMaxMinutes > 0 && value.browseMinMinutes > value.browseMaxMinutes) throw new Error('最短时长不能大于最长时长；最长填 0 表示不限')
          if (value.browseAvoidKeywords.length > 30 || value.browseAvoidKeywords.some(word => word.length > 80)) throw new Error('避开关键词最多 30 个，每个不超过 80 字')
          const comparable = { ...draft, keywords: value.keywords.join('\n'), browseAvoidKeywords: value.browseAvoidKeywords.join('\n') }
          const changed = Object.fromEntries(Object.entries(value).filter(([key]) => JSON.stringify(comparable[key]) !== JSON.stringify(baseline[key])))
          if (!Object.keys(changed).length) { say('刷视频偏好：没有改动'); return }
          if (await patch(changed, '刷视频偏好')) setBaseline(comparable)
        } catch (error) { say(String(error?.message || error), 'warn') }
      }
      return h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-browse-settings': '' },
        h('div', { 'data-bd-h': '' }, h(PetIcon, { name: 'compass' }), h('b', {}, '刷视频偏好')),
        h('div', { 'data-bd-note': '' }, '默认优先热门，至少 5 万播放；也可自定热度门槛。类别、关键词、日期和时长继续生效。保存后用于下一次启动。'),
        h('div', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '感兴趣的类别'),
          h('div', { 'data-bd-segments': '', role: 'group', 'aria-label': '感兴趣的类别', style: { flexWrap: 'wrap' } },
            ...topics.map(topic => h('button', { key: topic, 'data-bd-btn': '', 'data-bd-browse-topic': '', 'data-sm': '', type: 'button', disabled: Boolean(busy), 'aria-pressed': draft.browseTopics.includes(topic),
              onClick: () => update('browseTopics', draft.browseTopics.includes(topic) ? draft.browseTopics.filter(value => value !== topic) : [...draft.browseTopics, topic]) }, topic))),
          h('div', { 'data-bd-note': '' }, '可多选，留空随兴趣。')),
        h('div', { 'data-bd-browse-common': '' },
          field('喜欢的关键词', h('textarea', { 'data-bd-input': '', 'aria-label': '长期偏好关键词', rows: 2, placeholder: '一行一个，例如 DeepSeek、手工、做饭',
            value: draft.keywords, disabled: Boolean(busy), onChange: e => update('keywords', e.target.value) })),
          select('browseRecentDays', '视频发布时间', [['0', '不限，旧片也看'], ['1', '最近 1 天'], ['7', '最近 7 天'], ['30', '最近 30 天'], ['90', '最近 90 天'], ['365', '最近一年'],
            ...(!['0', '1', '7', '30', '90', '365'].includes(draft.browseRecentDays) ? [[draft.browseRecentDays, '最近 ' + draft.browseRecentDays + ' 天']] : [])])),
        field('最低播放量', h('input', { 'data-bd-input': '', 'aria-label': '最低播放量', type: 'number', min: 0, max: 2_000_000_000, step: 1000,
          value: draft.browseMinViews, disabled: Boolean(busy), onChange: e => update('browseMinViews', e.target.value) })),
        h('div', { 'data-bd-row': '', 'aria-label': '播放量快捷选择' }, ...[['0', '不限'], ['10000', '1 万'], ['50000', '5 万'], ['100000', '10 万']].map(([value, text]) => h('button', {
          key: value, type: 'button', 'data-bd-btn': '', 'data-sm': '', 'aria-pressed': draft.browseMinViews === value, disabled: Boolean(busy), onClick: () => update('browseMinViews', value) }, text))),
        h('div', { 'data-bd-note': '', 'data-bd-view-threshold': '' }, Number(draft.browseMinViews) > 0 ? '播放门槛草稿：至少 ' + Number(draft.browseMinViews).toLocaleString() + ' 次；保存后用于过滤候选视频。' : '播放门槛草稿：不限播放量。'),
        h('details', { 'data-bd-advanced': '', 'data-bd-browse-refine': '' },
          h('summary', {}, '精细选片', h('span', { 'data-bd-note': '' }, ' · '
            + (Number(draft.browseMinMinutes) || Number(draft.browseMaxMinutes) ? (Number(draft.browseMinMinutes) || 0) + '–' + (Number(draft.browseMaxMinutes) || '不限') + ' 分钟' : '时长不限')
            + ' · 避开 ' + draft.browseAvoidKeywords.split('\n').filter(word => word.trim()).length + ' 个词'
            + ' · ' + ({ mixed: '探索 ' + draft.browseExplorePercent + '%', pubdate: '最新优先', click: '播放量优先', totalrank: '平台综合' }[draft.browseSort])
            + ' · ' + (Number(draft.browseMinViews) > 0 ? '至少 ' + Number(draft.browseMinViews).toLocaleString() + ' 播放' : '播放不限'))),
          h('div', {},
        select('browseSort', '选片顺序', [['mixed', '兴趣与探索兼顾'], ['pubdate', '最新优先'], ['click', '播放量优先'], ['totalrank', '平台综合顺序']]),
        h('div', { 'data-bd-row': '', style: { alignItems: 'stretch' } }, minutes('browseMinMinutes', '最短时长（分钟）'), minutes('browseMaxMinutes', '最长时长（分钟）')),
        h('div', { 'data-bd-note': '' }, '0 表示不限。日期、时长缺失时先读取详情核对，避免误跳过。'),
        field('探索陌生内容的比例', h('div', { 'data-bd-row': '' },
          h('input', { 'data-bd-input': '', 'aria-label': '探索陌生内容的比例', type: 'range', min: 0, max: 100, step: 1, value: draft.browseExplorePercent,
            disabled: Boolean(busy), onChange: e => update('browseExplorePercent', e.target.value), style: { flex: '1 1 180px', minWidth: 0 } }),
          h('output', { 'data-bd-badge': '' }, draft.browseExplorePercent + '%'))),
        h('div', { 'data-bd-note': '' }, '在「兴趣与探索兼顾」时生效。低一些更贴口味，高一些更容易发现新东西；不会要求凑满数量。'),
        field('避开关键词', h('textarea', { 'data-bd-input': '', 'aria-label': '避开关键词', rows: 2, maxLength: 2400, placeholder: '一行一个，例如剧透、营销号或 UP 名称',
          value: draft.browseAvoidKeywords, disabled: Boolean(busy), onChange: e => update('browseAvoidKeywords', e.target.value) })),
        h('div', { 'data-bd-note': '' }, '最多 30 个避开关键词。类别和喜欢词为软偏好，日期、时长与避开词用于筛选。'))),
        h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, '运行时间在「运行方式」中安排。'),
          h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy), onClick: save }, '保存刷视频偏好')))
    }

    function PetCuriosityJournal({ st, busy, onExplore }) {
      const [expanded, setExpanded] = React.useState(false)
      const [pane, setPane] = React.useState('explore')
      const [snapshot, setSnapshot] = React.useState(null)
      const [question, setQuestion] = React.useState('')
      const [error, setError] = React.useState('')
      const [working, setWorking] = React.useState('')
      const [refresh, setRefresh] = React.useState(0)
      const [findIndex, setFindIndex] = React.useState(0)
      const alive = React.useRef(true), visible = React.useRef(false), epoch = React.useRef(0), lock = React.useRef(false)
      visible.current = expanded
      React.useEffect(() => { alive.current = true; return () => { alive.current = false; epoch.current += 1 } }, [])
      const accept = result => {
        if (!result || result.ok === false || !Array.isArray(result.items) || !Array.isArray(result.finds)) throw new Error(result?.error || '手帐没有返回可读记录')
        return result
      }
      React.useEffect(() => {
        const generation = ++epoch.current
        if (!expanded || lock.current) return
        let dead = false
        lock.current = true; setWorking('read')
        ;(async () => {
          try {
            const result = accept(await jget('/curiosity?state=all'))
            if (!dead && alive.current && visible.current && generation === epoch.current) { setSnapshot(result); setError('') }
          } catch (failure) {
            if (!dead && alive.current && visible.current && generation === epoch.current) setError(String(failure?.message || failure))
          } finally {
            lock.current = false
            if (alive.current) {
              setWorking('')
              if (visible.current && generation !== epoch.current) setRefresh(value => value + 1)
            }
          }
        })()
        return () => { dead = true; epoch.current += 1 }
      }, [expanded, refresh])
      const mutate = async (action, item) => {
        if (lock.current || busy || !visible.current) return
        const text = question.trim()
        if (action === 'open' && !text) { setError('先写一个想弄清的问题。'); return }
        if (action === 'forget' && typeof window.confirm === 'function' && !window.confirm('从手帐中忘记这条线索及其拾光笔记？B站内容和浏览判重记录保持不变。\n\n' + item.question)) return
        lock.current = true; setWorking(action === 'open' ? 'open' : item.id)
        const generation = epoch.current
        try {
          const body = action === 'open' ? { action, question: text, query: text } : { action, id: item.id, version: item.version }
          const result = accept(await jpost('/curiosity', body))
          if (alive.current && visible.current && generation === epoch.current) {
            setSnapshot(result); setError(''); if (action === 'open') setQuestion(current => current.trim() === text ? '' : current)
          }
        } catch (failure) {
          if (alive.current && visible.current && generation === epoch.current) {
            const message = String(failure?.message || failure)
            setError(['CURIOSITY_STALE', 'CURIOSITY_CHANGED'].includes(failure?.code) || /CURIOSITY_(?:STALE|CHANGED)|记录已变化|版本/.test(message) ? '这条线索已有更新，请刷新后核对再操作。' : message)
          }
        } finally {
          lock.current = false
          if (alive.current) {
            setWorking('')
            if (visible.current && generation !== epoch.current) setRefresh(value => value + 1)
          }
        }
      }
      const link = value => {
        try { const url = new URL(String(value)); return url.protocol === 'https:' && ['www.bilibili.com', 'bilibili.com'].includes(url.hostname) && /^\/video\/BV[0-9A-Za-z]{10}/.test(url.pathname) ? url.href : '' } catch { return '' }
      }
      const items = Array.isArray(snapshot?.items) ? snapshot.items : [], finds = Array.isArray(snapshot?.finds) ? snapshot.finds : []
      const counts = snapshot?.counts || {}, active = Boolean(st.feiyu?.active || st.bgBusy)
      const disabled = Boolean(busy || working), selectedFind = finds.length ? finds[Math.min(findIndex, finds.length - 1)] : null
      const states = { active: '正在惦记', paused: '先放一放', resolved: '已收起' }
      return h('details', { 'data-bd-curiosity-journal': '', open: expanded, onToggle: event => setExpanded(event.currentTarget.open) },
        h('summary', {}, h('span', { 'data-bd-journal-title': '' }, '好奇心手帐'),
          h('span', { 'data-bd-note': '' }, snapshot ? ` · ${Number(counts.active) || 0} 条在意的线索 · ${finds.length} 段拾光` : '留一个问题，带着它去逛逛')),
        expanded ? h('div', { 'data-bd-journal-content': '' },
          h('div', { 'data-bd-row': '' },
            h('div', { 'data-bd-segments': '', role: 'group', 'aria-label': '手帐内容' },
              ...[['explore', '一起探索'], ['finds', '拾光回看']].map(([key, label]) => h('button', { key, type: 'button', 'data-bd-journal-pane': key, 'aria-pressed': pane === key, onClick: () => setPane(key) }, label))),
            h('span', { 'data-bd-grow': '' }),
            h('button', { 'data-bd-btn': '', 'data-sm': '', disabled, onClick: () => setRefresh(value => value + 1) }, '刷新手帐')),
          error ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, error) : null,
          working === 'read' && !snapshot ? h('div', { 'data-bd-note': '', role: 'status' }, '正在翻开手帐…') : null,
          pane === 'explore' ? h('div', { 'data-bd-journal-explore': '' },
            h('form', { 'data-bd-journal-form': '', onSubmit: event => { event.preventDefault(); mutate('open') } },
              h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, '想和她一起弄清什么？'),
                h('input', { 'data-bd-input': '', 'aria-label': '留一个好奇的问题', maxLength: 80, value: question, placeholder: '例如：老电影里的雨声是怎么做出来的', disabled: Boolean(busy), onChange: event => setQuestion(event.target.value) })),
              h('button', { 'data-bd-btn': '', type: 'submit', disabled: disabled || !question.trim() }, working === 'open' ? '正在记下…' : '留个问题')),
            h('div', { 'data-bd-note': '' }, !canReadPlatform(st) ? '平台探索未开放，已有的问题和收获可继续回看。' : '问题先留在本地。点「带着它去逛逛」会新开会话，沿用运行参数和发送权限。管理手帐只影响之后选题；当前探索请在运行控制中暂停。'),
            active ? h('div', { 'data-bd-note': '' }, '当前任务运行中，结束或暂停后再开启新的探索。') : null,
            !items.length && snapshot ? h('div', { 'data-bd-journal-empty': '' }, '手帐还是空的。有想追问的事，先留下来。') : null,
            ...items.map(item => h('article', { key: item.id, 'data-bd-curiosity-id': item.id },
              h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-badge': '', 'data-live': item.status === 'active' ? '' : undefined }, states[item.status] || item.status),
                h('span', { 'data-bd-note': '' }, item.origin === 'fish' ? '她从看过的内容里想到的' : '你留下的问题'),
                h('span', { 'data-bd-grow': '' }),
                h('details', { 'data-bd-journal-manage': '' }, h('summary', {}, '管理线索'),
                  h('div', { 'data-bd-row': '' }, ...[[item.status === 'active' ? 'pause' : 'resume', item.status === 'active' ? '先放一放' : '接着惦记'],
                    ...(item.status !== 'resolved' ? [['resolve', '这次先到这']] : []), ['forget', '忘记这条']].map(([action, label]) => h('button', { key: action, 'data-bd-btn': '', 'data-sm': '', disabled, onClick: () => mutate(action, item) }, label))))),
              h('h3', {}, String(item.question || '')),
              /^BV[0-9A-Za-z]{10}$/.test(String(item.bvid || '')) ? h('a', { href: 'https://www.bilibili.com/video/' + item.bvid, target: '_blank', rel: 'noopener noreferrer', 'data-bd-journal-source': '' }, '最初看到的那条视频') : null,
              item.notes?.length ? h('p', { 'data-bd-note': '' }, '最近拾光：' + String(item.notes.at(-1)?.text || '')) : null,
              h('div', { 'data-bd-row': '' },
                h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, `${Array.isArray(item.notes) ? item.notes.length : 0} 段有来源的笔记`),
                h('button', { 'data-bd-btn': '', 'data-primary': '', 'data-bd-curiosity-explore': item.id, disabled: disabled || !canReadPlatform(st) || criticalDisk(st) || active || item.status !== 'active' || (st.toolScope?.checked && !st.toolScope.supported),
                  onClick: () => onExplore(item.id) }, '带着它去逛逛')))))
            : h('div', { 'data-bd-journal-finds': '' },
              h('div', { 'data-bd-note': '' }, '这些是她读后写下的理解，带着视频出处；时间点供回看，不代表逐句核验。'),
              selectedFind ? h('article', { 'data-bd-find-id': selectedFind.id },
                h('span', { 'data-bd-journal-eyebrow': '' }, selectedFind.question || '路上捡到的一点光'),
                h('blockquote', {}, String(selectedFind.text || '')),
                link(selectedFind.url) ? h('a', { href: link(selectedFind.url), target: '_blank', rel: 'noopener noreferrer' }, '回到视频' + (Number(selectedFind.seconds) > 0 ? ' · ' + Math.floor(selectedFind.seconds / 60) + ':' + String(Math.floor(selectedFind.seconds % 60)).padStart(2, '0') : '')) : h('span', { 'data-bd-note': '' }, '暂无可回看的视频链接'),
                h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, `${Math.min(findIndex, finds.length - 1) + 1} / ${finds.length} · 只保存在本地`),
                  h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: finds.length < 2, onClick: () => setFindIndex(value => (value + 1) % finds.length) }, '再翻一张')))
                : h('div', { 'data-bd-journal-empty': '' }, '还没有拾光。她读到真实内容、留下一点发现后，会把出处一起夹在这里。')))
          : null)
    }

    /* ⭐ 设置大弹窗（2026-10-26 桌宠化改造）：从桌宠 ⚙️ 进来的居中弹窗。
     * 六组主导航与组内子页，运行方式与日志各有内部分段；图库、学习与视频按所在页读取；
     * 端点与保存语义与旧设置页一致（/config、/feiyu、/pv、/login/*、/install*、/run）。
     * ⭐ 2026-10-27：旧的全页 Panel 已退役删掉 —— 它独有过的活动流水、出手节奏读数、
     *    判重账本概览、一键诊断都搬进了这张弹窗；弹窗现在是设置的**唯一**入口，
     *    回归断言由 devtools/render-modal.cjs 盯（debugParts 只剩 PetSettingsModal / PetRoot / PetFish）。 */
    function PetSendReviewPanel({ st, patch, busy, say, focusUnknown }) {
      const [filter, setFilter] = React.useState(focusUnknown ? 'unknown' : 'pending')
      const [working, setWorking] = React.useState('')
      const [error, setError] = React.useState('')
      const [snapshot, setSnapshot] = React.useState(null)
      const alive = React.useRef(true)
      const lock = React.useRef(false)
      React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
      React.useEffect(() => { refresh() }, [st?.sendReview?.rev])
      const data = snapshot || st?.sendReview || {}
      const rows = Array.isArray(data.items) ? data.items : []
      const labels = { pending: '待审核', approving: '正在发送', sent: '已发送', rejected: '已拒绝', failed: '发送失败', unknown: '结果待核对' }
      const refresh = async () => {
        try { const result = await jget('/send-review'); if (result?.ok === false) throw new Error(result.error || '预览队列读取失败'); if (alive.current) { setSnapshot(result); setError('') } }
        catch (e) { if (alive.current) setError(String(e?.message || e)) }
      }
      const decide = async (row, decision) => {
        if (lock.current || row.state !== 'pending' || decision === 'approve' && !canPublish(st)) return
        lock.current = true; setWorking(row.id); setError('')
        try {
          const result = await jpost('/send-review', { id: row.id, decision, expectedHash: row.hash })
          if (!alive.current) return
          if (result.ok === false) throw new Error(result.error || '审核操作未完成')
          setSnapshot(result)
          say(decision === 'reject' ? '已拒绝，该内容未发送。' : '已发送，其余内容保持待审核状态。', 'good')
        } catch (e) {
          if (alive.current) { await refresh(); setError(String(e?.message || e)) }
        } finally { lock.current = false; if (alive.current) setWorking('') }
      }
      const visible = rows.filter(row => filter === 'all' || row.state === filter)
      return h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-send-review': '' },
        h('div', { 'data-bd-h': '' }, h(PetIcon, { name: 'key' }), h('b', {}, '发送预览与审核'),
          Number(data.pending) > 0 ? h('span', { 'data-bd-badge': '' }, data.pending + ' 条待审') : null),
        ToggleRow({ label: '发送前审核', on: Boolean(st?.config?.sendReview), disabled: !canPublish(st) || Boolean(busy || working),
          note: '开启后，鲸鱼摸鱼模式的评论、回复、私信、动态和成果投递进入待审队列。每次批准仅发送所选内容，发送权限、判重、节奏和风控限制保持生效。',
          onChange: value => patch({ sendReview: value }, '发送预览') }),
        h('div', { 'data-bd-note': '' }, !canPublish(st) ? '已有内容可查看和拒绝。未取得最终回执的发送只供核对，不会自动重试。' : '默认关闭。关闭仅影响后续内容，已有待审内容仍需审核。发送结果不确定时标记为“待核对”，不自动重试。未指定配图的评论按纯文字审核；指定表情时，发送内容绑定预览图片的实际字节。'),
        h('div', { 'data-bd-row': '' },
          h('div', { 'data-bd-segments': '', role: 'group', 'aria-label': '发送预览筛选' },
            ...[['pending', '待审核'], ['unknown', '结果待核对'], ['all', '全部记录']].map(([key, label]) => h('button', { key, type: 'button', 'aria-pressed': filter === key, onClick: () => setFilter(key) }, label))),
          h('span', { 'data-bd-grow': '' }), h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(working), onClick: refresh }, '刷新预览')),
        error || data.error ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, error || data.error) : null,
        h('div', { 'data-bd-send-review-list': '', tabIndex: 0, 'aria-label': '发送预览内容', style: { maxHeight: '380px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px' } },
          visible.length ? visible.map(row => h('article', { key: row.id, 'data-bd-send-review-item': '', style: { padding: '12px', border: '1px solid #dbe5ef', borderRadius: '10px', background: '#f9fbfe' } },
            h('div', { 'data-bd-row': '' }, h('b', { 'data-bd-grow': '' }, row.kind || '发送内容'), h('span', { 'data-bd-badge': '', 'data-warn': row.state === 'unknown' ? '' : undefined }, labels[row.state] || row.state)),
            h('div', { 'data-bd-note': '' }, [row.args?.bvid, row.args?.opus_id && '动态 ' + row.args.opus_id, (row.args?.uid || row.targetUid) && '收件 UID ' + (row.args?.uid || row.targetUid), row.args?.rpid && row.args.rpid !== '0' && '回复 ' + row.args.rpid, row.createdAt && petFmtTime(row.createdAt)].filter(Boolean).join(' · ')),
            h('p', { style: { margin: '8px 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: '1.65', fontSize: '12px' } }, String(row.args?.text || '')),
            Array.isArray(row.attachments) && row.attachments.length ? h('div', { 'data-bd-row': '' }, ...row.attachments.map(item => h('img', { key: item.hash, src: item.imageUrl, alt: '待发送表情：' + item.name, style: { width: '80px', height: '80px', objectFit: 'contain', border: '1px solid #dbe5ef', borderRadius: '8px' } }))) : null,
            Array.isArray(row.args?.images) && row.args.images.length ? h('div', { 'data-bd-note': '' }, '动态附图：' + row.args.images.join('、')) : null,
            row.result?.error || row.result?.hint || row.error ? h('div', { 'data-bd-msg': '', 'data-warn': '' }, String(row.error || row.result?.hint || row.result?.error)) : null,
            row.state === 'pending' ? h('div', { 'data-bd-row': '' },
              h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(working) || !canPublish(st), onClick: () => decide(row, 'approve'), 'aria-label': '批准并发送：' + row.id }, working === row.id ? '正在处理…' : '批准并发送'),
              h('button', { 'data-bd-btn': '', disabled: Boolean(working), onClick: () => decide(row, 'reject'), 'aria-label': '拒绝发送：' + row.id }, '拒绝')) : row.state === 'unknown' ? h('div', { 'data-bd-note': '' }, '发送结果不确定。请在 B站核对；系统不自动重试。') : null))
            : h('div', { 'data-bd-empty': '' }, filter === 'pending' ? '暂无待审核内容。启用发送前审核后，新内容将进入此队列。' : '暂无发送审核记录。')))
    }

function PetOtherSettings({ view = 'environment', st, setSt, busy, setBusy, say, patch, login, loginState, loginTone, onLoginStart, onInstall, onCheck, onInstallAsr, copyText, sw }) {
  const cfg = (st && st.config) || {}
  const [asrModelDraft, setAsrModelDraft] = React.useState(null)
  const [pythonPathDraft, setPythonPathDraft] = React.useState(null)
  const [mirrorDirDraft, setMirrorDirDraft] = React.useState(null)
  const [learnState, setLearnState] = React.useState('pending')
  const [learnKind, setLearnKind] = React.useState('')
  const [learnFilter, setLearnFilter] = React.useState('')
  const [learnOffset, setLearnOffset] = React.useState(0)
  const [learnQ, setLearnQ] = React.useState(null)
  const [learnError, setLearnError] = React.useState('')
  const [learnBusy, setLearnBusy] = React.useState({})
  const [learnRefresh, setLearnRefresh] = React.useState(0)
  const [learningWorkspace, setLearningWorkspace] = React.useState('learned')
  const learningWorkspaceRef = React.useRef(learningWorkspace)
  learningWorkspaceRef.current = learningWorkspace
  const [mirrorNote, setMirrorNote] = React.useState('')
  const [soulBusy, setSoulBusy] = React.useState('')
  const [memoryQuery, setMemoryQuery] = React.useState('')
  const [memorySource, setMemorySource] = React.useState('all')
  const [memoryOffset, setMemoryOffset] = React.useState(0)
  const [memoryData, setMemoryData] = React.useState(null)
  const [memoryError, setMemoryError] = React.useState('')
  const [memoryRefresh, setMemoryRefresh] = React.useState(0)
  const [memoryWorking, setMemoryWorking] = React.useState('')
  const memoryRequest = React.useRef(0)
  const memoryActionLock = React.useRef(false)
  const soulRef = React.useRef(null)
  const tasteRef = React.useRef(null)
  const learnQueueRef = React.useRef(null)
  const alive = React.useRef(true)
  const learnInFlight = React.useRef(new Set())
  const learnPulling = React.useRef(false)
  const learnRequest = React.useRef(0)
   const [reviewBatchDraft, setReviewBatchDraft] = React.useState(null)
   const [reviewMinutesDraft, setReviewMinutesDraft] = React.useState(null)
   const [reviewBudgetDraft, setReviewBudgetDraft] = React.useState(null)
   const learnViewRef = React.useRef(null)

  React.useEffect(() => {
    if (asrModelDraft === null) setAsrModelDraft(String(cfg.asrModel || 'small'))
    if (pythonPathDraft === null) setPythonPathDraft(String(cfg.pythonPath || 'python'))
    if (mirrorDirDraft === null) setMirrorDirDraft(String(cfg.mirrorDir || ''))
     if (reviewBatchDraft === null) setReviewBatchDraft(String(cfg.learnReviewBatchSize ?? 20))
     if (reviewMinutesDraft === null) setReviewMinutesDraft(String(cfg.learnReviewMinutes ?? 10))
     if (reviewBudgetDraft === null) setReviewBudgetDraft(String(cfg.learnReviewTokenBudget ?? 12000))
  }, [cfg, asrModelDraft, pythonPathDraft, mirrorDirDraft, reviewBatchDraft, reviewMinutesDraft, reviewBudgetDraft])

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      learnRequest.current += 1
      learnInFlight.current.clear()
    }
  }, [])

  const learnView = {
    state: learningWorkspace === 'learned' ? 'approved' : learnState,
    kind: learnKind,
    filter: learnFilter,
    limit: 20,
    offset: learnOffset,
  }
  learnViewRef.current = learnView

  React.useEffect(() => {
    if (view !== 'learning' || learningWorkspace === 'memory') return
    let dead = false
    let missing = false
    let timer = null
    const queryView = { ...learnView }
    const request = async () => {
      if (dead || missing || !alive.current || learnInFlight.current.size || learnPulling.current) return
      const seq = ++learnRequest.current
      learnPulling.current = true
      const query = '?state=' + encodeURIComponent(queryView.state)
        + '&kind=' + encodeURIComponent(queryView.kind)
        + '&filter=' + encodeURIComponent(queryView.filter)
        + '&limit=' + queryView.limit + '&offset=' + queryView.offset
      try {
        const r = await jget('/learn' + query)
        if (!r || r.ok === false || !Array.isArray(r.items)) throw new Error((r && r.error) || '学习记录接口尚未加载，完整重启 DSH 后重试')
        const current = learnViewRef.current || {}
        const same = current.state === queryView.state && current.kind === queryView.kind
          && current.filter === queryView.filter && Number(current.offset) === Number(queryView.offset)
        if (!dead && alive.current && seq === learnRequest.current && same && !learnInFlight.current.size) {
          setLearnQ(r)
          setLearnError('')
        }
      } catch (e) {
        if (!dead && alive.current && seq === learnRequest.current) {
          if (e?.status === 404) { missing = true; if (timer) clearInterval(timer) }
          setLearnError(e?.status === 404 ? '学习记录接口不存在，请完整重启 DSH 后手动重新读取。' : requestError(e))
        }
      } finally {
        learnPulling.current = false
        // A view switch can finish while its predecessor is still in flight. Resume the selected view promptly.
        if (alive.current && learningWorkspaceRef.current !== 'memory' && (dead || seq !== learnRequest.current)) setLearnRefresh(n => n + 1)
      }
    }
    request()
    timer = setInterval(request, 15000)
    return () => {
      dead = true
      learnRequest.current += 1
      if (timer) clearInterval(timer)
    }
  }, [view, learningWorkspace, learnState, learnKind, learnFilter, learnOffset, learnRefresh])

  React.useEffect(() => {
    if (view !== 'learning' || learningWorkspace !== 'memory') return
    let dead = false
    const seq = ++memoryRequest.current
    const timer = setTimeout(async () => {
      try {
        const r = await jget('/memory?source=' + encodeURIComponent(memorySource) + '&filter=' + encodeURIComponent(memoryQuery) + '&offset=' + memoryOffset + '&limit=20')
        if (!r || r.ok === false || !Array.isArray(r.items)) throw new Error(r?.error || '记忆中心接口尚未加载，完整重启 DSH 后重试')
        if (!dead && alive.current && seq === memoryRequest.current) { setMemoryData(r); setMemoryError('') }
      } catch (e) { if (!dead && alive.current && seq === memoryRequest.current) setMemoryError(requestError(e)) }
    }, memoryQuery ? 220 : 0)
    return () => { dead = true; clearTimeout(timer); memoryRequest.current += 1 }
  }, [view, learningWorkspace, memorySource, memoryQuery, memoryOffset, memoryRefresh, st?.rev])

  const icon = (name) => h(PetIcon, { name })
  const sectionHead = (_name, title, extra) => h('div', { 'data-bd-h': '' }, h('b', {}, title), extra || null)
  const safeSay = (text, tone) => { if (typeof say === 'function') say(String(text || ''), tone) }
  const check = (r, fallback) => {
    if (!r || r.ok === false) throw new Error((r && r.error) || fallback)
    return r
  }
  const readSwitch = (key) => typeof sw === 'function' ? Boolean(sw(key)) : Boolean(cfg[key])
  const formatTime = (value) => {
    if (!value) return ''
    try {
      const d = new Date(value)
      if (Number.isNaN(d.getTime())) return String(value)
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    } catch { return String(value) }
  }
  const switchControl = (on, disabled, onChange) => h('button', {
    'data-bd-sw': '', 'data-on': on ? '' : undefined, disabled: Boolean(disabled),
    'aria-label': view === 'learning' ? '自动审核待审内容' : '启用本地转写',
    type: 'button', 'aria-pressed': Boolean(on), onClick: () => onChange(!on),
  }, h('i', {}))
  const saveConfig = async (values, label) => {
    try {
      const result = await patch(values, label)
      if (result === false) throw new Error(label + '保存失败')
      return true
    } catch (e) {
      safeSay(String(e && e.message || e), 'warn')
      return false
    }
  }

  const clearSoul = async (section) => {
    const label = (SOUL_SECTION_LABELS || []).find((x) => x[0] === section)
    const title = label ? label[1] : section
    if (typeof window !== 'undefined' && typeof window.confirm === 'function'
      && !window.confirm(`确认清空「${title}」？\n\n仅清空所选章节，其他内容保留。`)) return
    if (soulBusy) return
    setSoulBusy(section)
    setBusy('soul')
    try {
      const r = check(await jpost('/soul', { section }), '清除 soul 失败')
      if (alive.current) {
        setSt((old) => ({ ...old, soul: r }))
        safeSay(`「${title}」已清空`, 'good')
      }
    } catch (e) {
      if (alive.current) safeSay(String(e && e.message || e), 'warn')
    } finally {
      if (alive.current) { setSoulBusy(''); setBusy('') }
    }
  }

  const sameLearnView = (view) => {
    const now = learnViewRef.current || {}
    return now.state === view.state && now.kind === view.kind && now.filter === view.filter
      && Number(now.offset) === Number(view.offset)
  }
  const decideLearn = async (id, decision) => {
    const key = String(id || '')
    if (!key || learnInFlight.current.has(key)) return
    const view = { ...(learnViewRef.current || learnView) }
    learnInFlight.current.add(key)
    setLearnBusy((old) => ({ ...old, [key]: true }))
    try {
      const r = check(await jpost('/learn', { decision, id: key, ...view }), '学习队列操作失败')
      if (!alive.current) return
      if (sameLearnView(view)) setLearnQ(r)
      setLearnError('')
      const text = decision === 'approve' ? '已批准，该记录将作为后续参考'
        : decision === 'reject' ? '已拒绝，审计记录保留' : '已移除该学习记录，审计记录保留'
      safeSay(text, 'good')
    } catch (e) {
      if (alive.current) { setLearnError(requestError(e, true)); safeSay(requestError(e, true), 'warn') }
    } finally {
      learnInFlight.current.delete(key)
      if (alive.current) {
        setLearnBusy((old) => { const next = { ...old }; delete next[key]; return next })
        setLearnRefresh((n) => n + 1)
      }
    }
  }

  const syncMirror = async () => {
    setBusy('mirror')
    try {
      const r = check(await jpost('/mirror', {}), '记录镜像同步失败')
      const m = r.mirror || {}
      const copied = Array.isArray(m.copied) ? m.copied : []
      setMirrorNote(copied.length ? `已同步 ${copied.length} 个文件：${copied.join('、')}` : '没有变化，不需要重复复制')
      if (alive.current && m && typeof m === 'object') setSt((old) => ({ ...old, mirror: { ...(old.mirror || {}), ...m } }))
    } catch (e) {
      setMirrorNote('同步失败：' + String(e && e.message || e))
    } finally { setBusy('') }
  }
  const openMirror = async () => {
    setBusy('mirror-open')
    try {
      const r = check(await jpost('/open', { what: 'mirror' }), '打开记录镜像失败')
      safeSay('已请求系统打开记录镜像目录：' + (r.opened || r.dir || ''), 'good')
    } catch (e) { safeSay(String(e && e.message || e), 'warn') }
    finally { setBusy('') }
  }
  const openFolder = async (what, label) => {
    setBusy('open-' + what)
    try {
      const r = check(await jpost('/open', { what }), '打开' + label + '失败')
      safeSay('已请求系统打开' + label + '：' + (r.opened || r.dir || ''), 'good')
    } catch (e) { safeSay(String(e && e.message || e), 'warn') }
    finally { setBusy('') }
  }
  const verifySpeech = async () => {
    setBusy('verify')
    try {
      const r = check(await jpost('/verify', {}), '复核发言失败')
      const rows = Array.isArray(r.checked) ? r.checked : []
      const visible = rows.filter((x) => x && x.visible === true).length
      safeSay(rows.length ? `复核 ${rows.length} 条发言：公开可见 ${visible} 条，其余可能仍在审核` : (r.text || '没有需要复核的发言'), rows.length && !visible ? 'warn' : 'good')
    } catch (e) { safeSay(String(e && e.message || e), 'warn') }
    finally { setBusy('') }
  }

  /* 🩺 一键诊断（2026-10-27）：把版本/环境/最近错误/日志尾部拼成一段文本复制走。
   * 出问题让使用者点一下、把剪贴板贴过来 —— 比教人翻 duty.log 有用一个量级。 */
  const onDiag = async () => {
    setBusy('diag')
    try {
      const r = check(await jget('/diag'), '诊断信息读取失败')
      const text = String(r.text || '')
      try {
        await navigator.clipboard.writeText(text)
        safeSay(`诊断信息已复制到剪贴板（${text.length} 字），不包含登录凭证。`, 'good')
      } catch {
        try { console.log('[dsh-deepmoyu] 诊断包\n' + text) } catch { /* 无所谓 */ }
        safeSay(`剪贴板写入失败。诊断信息（${text.length} 字）已输出至浏览器控制台（F12）。`, 'warn')
      }
    } catch (e) { safeSay(String(e && e.message || e), 'warn') }
    finally { setBusy('') }
  }

  const so = st && st.soul
  const filled = so && Array.isArray(so.filled) ? so.filled : []
  const soulCard = h('details', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-memory': '', ref: soulRef },
    h('summary', {}, 'soul · 角色记忆'),
    h('div', { 'data-bd-note': '' }, so
      ? (so.empty ? '暂无角色记忆。记录由鲸鱼摸鱼模式生成，此处可按章节清除。'
        : `${Number(so.chars) || 0}/${Number(so.budget) || 900} 字${so.updatedAt ? '，上次更新 ' + formatTime(so.updatedAt) : ''}`)
      : '正在读取 soul 状态…'),
    so && so.text ? h('pre', { 'data-bd-pre': '', 'data-bd-soul': '' }, String(so.text)) : null,
    h('div', { 'data-bd-pet-grid': '' },
      ...(SOUL_SECTION_LABELS || []).map(([key, label]) => h('div', { key, 'data-bd-sec': '' },
        h('div', { 'data-bd-row': '' },
          h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, label),
          h('span', { 'data-bd-badge': '', 'data-live': filled.includes(key) ? '' : undefined }, filled.includes(key) ? '有记录' : '空')),
        h('button', {
          'data-bd-btn': '', 'data-sm': '', disabled: Boolean(busy) || soulBusy === key || !filled.includes(key),
          onClick: () => clearSoul(key),
        }, icon('spark'), soulBusy === key ? '清除中…' : '清除章节')))),
    so && so.file ? h('div', { 'data-bd-note': '' }, '文件：' + String(so.file)) : null
  )

  const learnInfo = (st && st.learn) || {}
  const tasteInfo = (st && st.taste) || {}
  const kinds = Array.isArray(learnInfo.kinds) ? learnInfo.kinds : []
  const labels = learnInfo.labels && typeof learnInfo.labels === 'object' ? learnInfo.labels : {}
  const tasteRows = Array.isArray(tasteInfo.rows) ? tasteInfo.rows : []
  const tasteTop = Array.isArray(tasteInfo.top) ? tasteInfo.top : []
  const tasteLines = Array.isArray(tasteInfo.lines) ? tasteInfo.lines : []
  const focusLearning = (state) => {
    setLearningWorkspace(state === 'approved' ? 'learned' : 'review')
    setLearnState(state); setLearnFilter(''); setLearnKind(''); setLearnOffset(0); setLearnQ(null)
    learnQueueRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }
  const memoryOverviewCard = h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-memory-overview': '' },
    h('div', { 'data-bd-row': '' },
      sectionHead('spark', '记忆中心'),
      h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, '记录概览')),
    h('div', { 'data-bd-note': '' }, '学习经验经审核后作为参考；soul 保存角色记忆；口味统计基于已发送内容；判重历史用于识别重复操作。各类记录分别管理。'),
    h('div', { 'data-bd-kpi': '' },
      h('div', {}, h('b', {}, String(Number(learnInfo.approved) || 0)), h('span', {}, '已批准经验')),
      h('div', {}, h('b', {}, String(Number(learnInfo.pending) || 0)), h('span', {}, '待审经验')),
      h('div', {}, h('b', {}, String((so && so.filled || []).length)), h('span', {}, '已记录章节'))),
    h('div', { 'data-bd-memory-grid': '' },
      h('div', { 'data-bd-memory-tile': 'learning' },
        h('strong', {}, '学习'),
        h('span', {}, `共 ${Number(learnInfo.total) || 0} 条 · 批准 ${Number(learnInfo.approved) || 0} · 待审 ${Number(learnInfo.pending) || 0}`),
        h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => focusLearning('pending') }, '待审记录')),
      h('div', { 'data-bd-memory-tile': 'soul' },
        h('strong', {}, 'soul'),
        h('span', {}, so ? (so.empty ? '暂无记录' : `${Number(so.chars) || 0}/${Number(so.budget) || 900} 字 · ${String(so.updatedAt || '').trim() ? '已更新' : '暂无更新记录'}`) : '状态读取中'),
        h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => { if (soulRef.current) { soulRef.current.open = true; soulRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }) } } }, '心情记录')),
      h('div', { 'data-bd-memory-tile': 'taste' },
        h('strong', {}, '口味'),
        h('span', {}, `样本 ${Number(tasteInfo.sample) || 0} · 已核对赞数 ${Number(tasteInfo.checked) || 0}`),
        h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => { if (tasteRef.current) tasteRef.current.open = !tasteRef.current.open } }, '口味统计')),
      h('div', { 'data-bd-memory-tile': 'seen' },
        h('strong', {}, '判重'),
        h('span', {}, `已浏览 ${Number(st?.seen?.videos) || 0} 个视频 · 已回复 ${Number(st?.seen?.replied) || 0} 条评论`),
        h('span', { 'data-bd-note': '' }, '用于识别重复操作'))),
    h('details', { 'data-bd-memory-detail': '', 'data-bd-taste-detail': '', ref: tasteRef },
      h('summary', {}, tasteInfo.enough ? '口味趋势' : '口味趋势（暂不满足分析条件）'),
      tasteLines.length ? h('div', { 'data-bd-memory-lines': '' }, ...tasteLines.map((line, i) => h('div', { key: i, 'data-bd-note': '' }, line))) : null,
      tasteRows.length ? h('div', { 'data-bd-memory-trends': '' }, ...tasteRows.slice(0, 5).map((row) => {
        const marker = row.skew || row.low ? h('em', {}, row.skew ? '单条样本偏斜' : '赞数较少') : null
        return h('div', { key: row.key, 'data-bd-memory-trend': '' },
          h('span', {}, row.label || row.key), h('b', {}, `${row.n} 次 · 平均 ${row.avg} 赞`), marker)
      })) : h('div', { 'data-bd-note': '' }, '暂无满足分析条件的样本。'),
      tasteTop.length ? h('div', { 'data-bd-memory-quotes': '' }, h('div', { 'data-bd-h': '' }, h('b', {}, '已获赞的自身发言')), ...tasteTop.map((row) => h('blockquote', { key: row.rpid }, `“${String(row.text || '').slice(0, 100)}” · ${Number(row.likes) || 0} 赞`))) : null),
    h('div', { 'data-bd-row': '' },
      h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, tasteInfo.updatedAt ? '口味统计更新时间：' + formatTime(tasteInfo.updatedAt) : '口味统计暂无更新记录。'),
      h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => focusLearning('all') }, '查看完整学习记录')))
  const changeMemory = async (row, action) => {
    if (memoryActionLock.current || memoryWorking || busy) return
    const note = action === 'revoke' ? '确认撤销该记录的批准？状态将改为拒绝，并从下一轮提示词中移除。'
      : row.source === 'taste' ? '确认从口味统计中移除该样本？已发送的评论、判重记录和历史审计保留。'
        : '确认从当前记忆中移除该记录？历史版本、审计、B站内容和判重记录保留。'
    if (typeof window.confirm === 'function' && !window.confirm(note + '\n\n' + String(row.text || '').slice(0, 160))) return
    const key = row.source + ':' + row.id
    memoryActionLock.current = true
    setMemoryWorking(key)
    try {
      const result = await jpost('/memory', { source: row.source, id: row.id, version: row.version, action })
      if (!result || result.ok === false) throw new Error(result?.error || '记忆操作未完成')
      if (!alive.current) return
      safeSay(result.auditRetained === false ? (result.warning || '当前记忆已更新，但操作审计归档失败，请查看运行日志。')
        : action === 'revoke' ? '已撤销批准，该记录不再注入后续提示词，审计保留。' : '已从当前记忆移除，历史审计保留。', result.auditRetained === false ? 'warn' : 'good')
      setMemoryRefresh((n) => n + 1); setLearnRefresh((n) => n + 1)
      const fresh = await jget('/status')
      if (alive.current && fresh?.ok) setSt(fresh)
    } catch (e) { if (alive.current) {
      const text = requestError(e, true)
      safeSay(text.includes('MEMORY_CHANGED_REFRESH_REQUIRED') ? '记录已发生变化，正在重新读取。请核对更新后的内容。' : text, 'warn')
      setMemoryError(text.includes('MEMORY_CHANGED_REFRESH_REQUIRED') ? '记录已变化，本次操作未执行。正在重新读取。' : text)
      setMemoryRefresh((n) => n + 1)
    } }
    finally { memoryActionLock.current = false; if (alive.current) setMemoryWorking('') }
  }
  const learningUseNote = (row) => {
    const practice = row.practice && typeof row.practice === 'object' ? row.practice : {}
    const reported = Number.isSafeInteger(practice.reported) && practice.reported > 0 ? practice.reported : 0
    const evidence = Array.isArray(row.evidence) ? row.evidence : []
    const effective = ({ 'evidence-linked': '有原文依据 · 情境匹配时可用', 'legacy-needs-context': '历史经验 · 需补充原文或适用情境',
      'not-approved': '尚未批准 · 不参与回复', 'disabled': '已停用', 'version-changed': '内容已变化 · 需重新审核' })[row.effectiveness]
    if (!row.when && !reported && !effective && !evidence.length) return null
    return h('div', { 'data-bd-learning-application': '' },
      effective ? h('div', { 'data-bd-note': '', 'data-bd-memory-effectiveness': row.effectiveness }, effective) : null,
      row.when ? h('div', { 'data-bd-note': '' }, '适用场景：' + String(row.when)) : null,
      ...evidence.slice(0, 2).map((item, index) => h('div', { 'data-bd-evidence': '', key: index },
        h('div', {}, String(item.quote || '')),
        /^BV[0-9A-Za-z]{10}$/.test(item.bvid || '') ? h('a', { href: 'https://www.bilibili.com/video/' + item.bvid + (Number.isFinite(item.seconds) ? '?t=' + Math.floor(item.seconds) : ''), target: '_blank', rel: 'noopener noreferrer' }, '查看原文来源 · ' + item.bvid) : null)),
      row.quality?.conflicts?.length ? h('div', { 'data-bd-note': '', 'data-warn': '' }, '与已有知识可能冲突，保留待审，需核对来源。') : null,
      reported ? h('div', { 'data-bd-note': '' }, '实践记录（角色自报）：' + reported + ' 次 · '
        + ({ tried: '已经尝试', helpful: '自评有帮助', unhelpful: '自评需调整' }[practice.lastOutcome] || '已记录'),
        practice.lastNote ? h('div', {}, String(practice.lastNote)) : null) : null)
  }
  const memoryLabels = { all: '全部记忆', learning: '学习经验', soul: '心情记录', voice: '语气札记', taste: '口味样本', seen: '浏览历史', history: '版本与审计' }
  const memoryItems = Array.isArray(memoryData?.items) ? memoryData.items : []
  const memoryExplorerCard = h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-memory-explorer': '' },
    sectionHead('list', '记忆检索'),
    h('div', { 'data-bd-note': '' }, '支持检索学习、心情、语气、口味、浏览记录和近期版本审计。浏览判重与历史版本为只读；撤销批准或移除记录均保留审计，公开内容保持不变。'),
    h('div', { 'data-bd-row': '' },
      h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, '记忆搜索'),
        h('input', { 'data-bd-input': '', 'aria-label': '搜索所有记忆', placeholder: '按正文、BV号、来源或决定理由搜索', value: memoryQuery, maxLength: 160,
          onChange: (e) => { setMemoryQuery(e.target.value); setMemoryOffset(0); setMemoryData(null) } })),
      h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '记忆来源'),
        h('select', { 'data-bd-input': '', value: memorySource, 'aria-label': '记忆来源', onChange: (e) => { setMemorySource(e.target.value); setMemoryOffset(0); setMemoryData(null) } },
          ...Object.entries(memoryLabels).map(([key, label]) => h('option', { key, value: key }, label))))),
    memoryError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, memoryError) : null,
    h('div', { 'data-bd-memory-results': '', tabIndex: 0, 'aria-label': '统一记忆搜索结果' },
      !memoryData ? h('div', { 'data-bd-empty': '', role: 'status' }, memoryError ? '记忆读取失败，可重新读取。' : '正在读取记忆记录…')
        : !memoryItems.length ? h('div', { 'data-bd-empty': '' }, memoryQuery ? '无匹配的记忆记录。' : '该来源暂无记录。')
          : memoryItems.map((row) => h('article', { key: row.source + ':' + row.id, 'data-bd-memory-result': '' },
            h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-badge': '' }, memoryLabels[row.source] || row.source),
              row.label ? h('strong', { 'data-bd-label': '', 'data-bd-grow': '' }, row.label) : null,
              h('time', { 'data-bd-note': '' }, formatTime(row.at) || '时间未记录')),
            h('p', {}, row.text),
            learningUseNote(row),
            row.example ? h('blockquote', { 'data-bd-example': '' }, h('span', { 'data-bd-note': '' }, '参考例句（理解用法，不照搬）'), h('div', {}, String(row.example))) : null,
            row.from ? h('div', { 'data-bd-note': '' }, '来源：' + row.from) : null,
            row.why ? h('div', { 'data-bd-note': '' }, '决定理由：' + row.why) : null,
            row.state ? h('span', { 'data-bd-note': '' }, '当前状态：' + ({ pending: '待审', approved: '已批准', rejected: '已拒绝' }[row.state] || row.state)) : null,
            Array.isArray(row.actions) && row.actions.length ? h('div', { 'data-bd-row': '' },
              row.actions.includes('revoke') ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(memoryWorking) || Boolean(busy), onClick: () => changeMemory(row, 'revoke') }, '撤销批准') : null,
              row.actions.includes('forget') ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(memoryWorking) || Boolean(busy), onClick: () => changeMemory(row, 'forget') }, memoryWorking === row.source + ':' + row.id ? '正在移除…' : '从当前记忆移除') : null)
              : h('span', { 'data-bd-note': '' }, '只读历史记录')))),
    h('div', { 'data-bd-row': '' },
      h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, memoryData ? `匹配 ${Number(memoryData.matched ?? memoryData.total) || 0} 条 · 当前 ${memoryItems.length ? memoryOffset + 1 : 0}–${memoryOffset + memoryItems.length}；审计范围为最近 100 条` : '按需读取，离页停止'),
      h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: memoryOffset <= 0 || Boolean(memoryWorking), onClick: () => { setMemoryOffset(Math.max(0, memoryOffset - 20)); setMemoryData(null) } }, '前 20 条'),
      h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: !(memoryData?.hasMore ?? memoryData?.more) || Boolean(memoryWorking), onClick: () => { setMemoryOffset(Number.isSafeInteger(memoryData?.nextOffset) ? memoryData.nextOffset : memoryOffset + 20); setMemoryData(null) } }, '后 20 条'),
      h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(memoryWorking), onClick: () => setMemoryRefresh((n) => n + 1) }, '重新读取记忆')))
  const q = learnQ && sameLearnView(learnView) ? learnQ : null
  const items = q && Array.isArray(q.items) ? q.items : []
  const sourceLinks = (one) => {
    const raw = []
    if (Array.isArray(one && one.sources)) raw.push(...one.sources)
    if (one && one.from) raw.push(String(one.from))
    const found = []
    for (const text of raw) {
      for (const bvid of String(text || '').match(/BV[0-9A-Za-z]{10}/g) || []) if (!found.includes(bvid)) found.push(bvid)
    }
    return found
  }
  const learnRows = q && items.length ? items.map((one) => {
    const stateLabel = ({ pending: '待审', approved: '已批准', rejected: '已拒绝' })[one.state] || one.state || ''
    const links = sourceLinks(one)
    const canApprove = one.state !== 'approved'
    const canReject = one.state !== 'rejected'
    const pending = Boolean(learnBusy[one.id]) || Boolean(busy)
    return h('div', { key: one.id, 'data-bd-sec': '', 'data-bd-learn-id': one.id },
      h('div', { 'data-bd-row': '' },
        h('span', { 'data-bd-badge': '' }, String(one.label || labels[one.kind] || one.kind || '未分类')),
        h('span', { 'data-bd-badge': '', 'data-live': one.state === 'approved' ? '' : undefined }, stateLabel),
        one.decidedAt ? h('span', { 'data-bd-note': '' }, '决定于 ' + formatTime(one.decidedAt)) : null,
        learnBusy[one.id] ? h('span', { 'data-bd-note': '', role: 'status' }, '处理中…') : null),
      h('div', { 'data-bd-label': '' }, String(one.text || '')),
      learningUseNote(one),
      one.example ? h('blockquote', { 'data-bd-example': '' },
        h('span', { 'data-bd-note': '' }, '参考例句（理解用法，不照搬）'), h('div', {}, String(one.example))) : null,
      one.from || Array.isArray(one.sources) && one.sources.length ? h('div', { 'data-bd-note': '', 'data-bd-source': '' },
        '来源：' + String(one.from || one.sources.join('；')),
        ...links.map((bvid) => h('a', { key: bvid, href: 'https://www.bilibili.com/video/' + bvid, target: '_blank', rel: 'noopener noreferrer' }, '打开 ' + bvid))) : null,
      one.why ? h('div', { 'data-bd-note': '' }, '决定理由：' + String(one.why)) : null,
      h('div', { 'data-bd-note': '' }, `审计：记录于 ${formatTime(one.at) || '未知'} · 版本 ${Number(one.version) || 1}`),
      h('div', { 'data-bd-row': '' },
        canApprove ? h('button', { 'data-bd-btn': '', 'data-sm': '', 'data-primary': '', disabled: pending, onClick: () => decideLearn(one.id, 'approve') }, icon('spark'), one.state === 'rejected' ? '重新批准' : '批准') : null,
        canReject ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: pending, onClick: () => decideLearn(one.id, 'reject') }, icon('dots'), one.state === 'approved' ? '改为拒绝' : '拒绝') : null,
        h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: pending, onClick: () => decideLearn(one.id, 'forget') }, icon('gear'), '移除记录')))
  }) : null
  const learnCard = () => h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-learning-queue': '', 'data-bd-learned': learningWorkspace === 'learned' ? '' : undefined, ref: learnQueueRef },
    h('div', { 'data-bd-row': '' }, sectionHead('list', learningWorkspace === 'learned' ? '已学会 · 已批准经验' : '学习审核与历史'),
      h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, `待审 ${Number(learnInfo.pending) || 0} · 已批准 ${Number(learnInfo.approved) || 0} · 已拒绝 ${Number(learnInfo.rejected) || 0}`)),
    learningWorkspace === 'review' ? reviewCard : null,
    /* 判重账本概览（2026-10-27 从旧设置页搬进来）：「刷过不再刷、回过不再回」记了多少得有地方看 */
    (() => {
      const sn = st && st.seen
      if (!sn) return null
      return h('div', { 'data-bd-note': '' },
        `判重账本：已浏览 ${Number(sn.videos) || 0} 个视频（今日新增 ${Number(sn.videosToday) || 0} 个）· `
        + `已回复 ${Number(sn.replied) || 0} 条评论`)
    })(),
    h('div', { 'data-bd-note': '' }, '已批准经验按当前情境选入后续提示词。适用情境和实践记录帮助她下次用上；实践为角色自报，不代表效果已核实。移除当前记录后仍保留审计。'),
    h('div', { 'data-bd-row': '' },
      ...(learningWorkspace === 'review' ? [['pending', '待审'], ['rejected', '已拒绝'], ['all', '全部']] : []).map(([value, label]) => h('button', {
        key: value, 'data-bd-btn': '', 'data-sm': '', 'data-primary': learnState === value ? '' : undefined,
        onClick: () => { setLearnState(value); setLearnOffset(0); setLearnQ(null) },
      }, label)),
      h('select', { 'data-bd-input': '', 'aria-label': '学习记录类别', style: { width: '130px', flex: '0 1 130px' }, value: learnKind, onChange: (e) => { setLearnKind(e.target.value); setLearnOffset(0); setLearnQ(null) } },
        h('option', { value: '' }, '全部类别'), ...kinds.map((kind) => h('option', { key: kind, value: kind }, labels[kind] || kind)))),
    h('input', {
      'data-bd-input': '', value: learnFilter, maxLength: 160, placeholder: '按正文、适用场景、例句、来源或决定理由筛选',
      'aria-label': '筛选学习记录', onChange: (e) => { setLearnFilter(e.target.value); setLearnOffset(0); setLearnQ(null) },
    }),
    learnError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, '学习记录读取失败：' + learnError) : null,
    !q ? h('div', { 'data-bd-list-empty': '', role: 'status' }, learnError ? '读取失败，已保存的经验未被删除。请重新读取。' : '正在读取学习记录…')
      : !items.length ? h('div', { 'data-bd-list-empty': '' }, learnFilter ? '无匹配的学习记录，可清空关键词或更换类别。'
        : learningWorkspace === 'learned' ? '暂无已批准经验。待审内容通过审核后会出现在这里。' : '该状态暂无学习记录；已批准的内容可在“已学会”查看。')
        : h('div', { 'data-bd-learn-list': '', tabIndex: 0, 'aria-label': '学习记录列表' }, ...learnRows),
    h('div', { 'data-bd-row' : '' },
      h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, q ? `显示 ${items.length ? learnOffset + 1 : 0}–${learnOffset + items.length} / ${q.matched ?? q.total ?? items.length} 条` : '按需读取，切到记忆检索后停止刷新'),
      h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: learnOffset <= 0 || Boolean(busy), onClick: () => { setLearnOffset(Math.max(0, learnOffset - 20)); setLearnQ(null) } }, '上一页'),
      h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: !(q?.hasMore ?? q?.more) || Boolean(busy), onClick: () => { setLearnOffset(Number.isSafeInteger(q?.nextOffset) ? q.nextOffset : learnOffset + 20); setLearnQ(null) } }, '下一页'),
      h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(busy), onClick: () => setLearnRefresh(n => n + 1) }, '重新读取学习'))
  )

  const reviewStatus = (st && st.learnReview) || {}
  const hasReviewBatch = Boolean(reviewStatus.id || reviewStatus.batchKey || reviewStatus.lastStartedAt || reviewStatus.lastFinishedAt
    || reviewStatus.running || reviewStatus.complete || reviewStatus.lastError || Number(reviewStatus.count) > 0 || Number(reviewStatus.approved) > 0 || Number(reviewStatus.rejected) > 0)
  const reviewCard = h('div', { 'data-bd-review-controls': '' },
    h('div', { 'data-bd-row': '', 'data-bd-toggle': '' },
      h('div', { 'data-bd-grow': '' },
        h('div', { 'data-bd-label': '' }, '自动审核待审内容'),
        h('div', { 'data-bd-note': '' }, '模型逐条审核学习记录，证据不足时拒绝或保留待审。此过程不发送 B站内容。')),
      switchControl(readSwitch('learnAutoReview'), Boolean(busy), (v) => saveConfig({ learnAutoReview: v }, '自动审核学习队列'))),
    h('details', { 'data-bd-advanced': '' }, h('summary', {}, '批量审核参数'), h('div', {},
    h('div', { 'data-bd-row': '' },
      h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '每批最多'), h('input', { 'data-bd-input': '', type: 'number', min: 1, max: 50, value: reviewBatchDraft ?? '20', onChange: (e) => setReviewBatchDraft(e.target.value) })),
      h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '最长分钟'), h('input', { 'data-bd-input': '', type: 'number', min: 1, max: 60, value: reviewMinutesDraft ?? '10', onChange: (e) => setReviewMinutesDraft(e.target.value) })),
      h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, 'token 预算'), h('input', { 'data-bd-input': '', type: 'number', min: 0, max: 5000000, step: 1000, value: reviewBudgetDraft ?? '12000', onChange: (e) => setReviewBudgetDraft(e.target.value) }))),
    h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => saveConfig({
        learnReviewBatchSize: Math.max(1, Math.min(50, Number(reviewBatchDraft) || 20)),
        learnReviewMinutes: Math.max(1, Math.min(60, Number(reviewMinutesDraft) || 10)),
        learnReviewTokenBudget: Math.max(0, Math.min(5000000, Number(reviewBudgetDraft) || 0)),
      }, '模型审核设置') }, '保存审核设置'))) ,
    h('div', { 'data-bd-row': '' },
      h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy) || Boolean(reviewStatus.running) || Boolean(st?.health?.learning?.paused ?? st?.health?.paused) || !Number(reviewStatus.pending || learnInfo.pending), onClick: async () => {
        setBusy('learn-review')
        try {
          const r = check(await jpost('/learn/review', {}), '启动模型审核失败')
          if (r.learnReview) setSt((old) => ({ ...old, learnReview: r.learnReview }))
          safeSay(r.started ? '模型审核已开始，完成后会写入运行日志。' : (r.message || '当前没有待审核内容。'), r.started ? 'good' : '')
        } catch (e) { safeSay(requestError(e, true), 'warn') }
        finally { setBusy('') }
      } }, reviewStatus.running ? '审核中…' : '开始批量审核'),
      reviewStatus.running ? h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: async () => {
        setBusy('learn-review-stop')
        try { const r = check(await jpost('/learn/review', { action: 'stop' }), '停止模型审核失败'); if (r.learnReview) setSt((old) => ({ ...old, learnReview: r.learnReview })); safeSay('模型审核已请求停止。', 'good') }
        catch (e) { safeSay(requestError(e, true), 'warn') } finally { setBusy('') }
      } }, '停止审核') : null),
    hasReviewBatch ? h('div', { 'data-bd-row': '', 'data-bd-review-receipt': '' },
      h('span', { 'data-bd-badge': '', 'data-live': reviewStatus.running ? '' : undefined }, reviewStatus.running ? '审核中' : reviewStatus.complete ? '本批完成' : reviewStatus.lastError ? '本批未完成' : '未运行'),
      h('span', { 'data-bd-badge': '' }, '本批批准 ' + Number(reviewStatus.approved || 0)),
      h('span', { 'data-bd-badge': '' }, '本批拒绝 ' + Number(reviewStatus.rejected || 0)),
      reviewStatus.remaining != null ? h('span', { 'data-bd-badge': '' }, '本批剩余 ' + Number(reviewStatus.remaining)) : null) : null,
    hasReviewBatch && reviewStatus.model ? h('div', { 'data-bd-note': '' }, (reviewStatus.running ? '正在使用：' : '最近使用：') + reviewStatus.model) : null,
    reviewStatus.lastError ? h('div', { 'data-bd-msg': '', 'data-warn': '' }, '审核提示：' + requestError(reviewStatus.lastError, true)) : null,
    !reviewStatus.running && Number(reviewStatus.nextRetryAt) > 0 ? h('div', { 'data-bd-note': '' }, '自动重试最早：' + formatTime(reviewStatus.nextRetryAt) + (reviewStatus.enabled ? '' : '（自动审核未开启）')) : null,
    h('div', { 'data-bd-note': '' }, reviewStatus.lastFinishedAt ? '上次结束：' + formatTime(reviewStatus.lastFinishedAt) : '后台自动审核：开启后处理待审队列，也可手动批量审核。'))

  /* 🔄 更新通道（2026-10-30 使用者「加一个更新通道，方便及时更新」）
   * 只在这里查/升级；普通鱼工具拿不到升级能力（换版本要重启宿主，不能让会话模型自己决定）。
   * 状态只在展开这一卡时按需拉取，不并进 /status 轮询。 */
  const [updateState, setUpdateState] = React.useState(null)
  const [updateError, setUpdateError] = React.useState('')
  const [updateBusy, setUpdateBusy] = React.useState('')
  const updateAlive = React.useRef(true)
  React.useEffect(() => () => { updateAlive.current = false }, [])
  const pullUpdate = async (force = false) => {
    try {
      const r = await jget('/update' + (force ? '?force=1' : ''))
      if (!updateAlive.current) return
      if (!r || r.ok === false && !r.current) throw new Error((r && r.error) || '检查更新失败')
      setUpdateState(r)
      setUpdateError(r.error || '')
    } catch (e) { if (updateAlive.current) setUpdateError(String(e && e.message || e)) }
  }
  /* ⭐ P3-36：updateCard 只在「账号与环境」页渲染（learning 页不挂这张卡），
     预取也只在该页跑 —— learning 页挂载时白跑一次 /update 徒增一次接口往返。 */
  React.useEffect(() => { if (view !== 'learning') pullUpdate() }, [view])
  const updateCard = (() => {
    const u = updateState || {}
    const install = u.install || {}
    const checking = updateBusy === 'check'
    const upgrading = u.upgrading || updateBusy === 'upgrade'
    const canUpgrade = Boolean(u.canUpgrade) && !u.blocker && !upgrading
    const badges = []
    if (u.current) badges.push(h('span', { key: 'cur', 'data-bd-badge': '' }, 'v' + u.current))
    if (u.latest && u.latest !== u.current) badges.push(h('span', { key: 'latest', 'data-bd-badge': '', 'data-live': '' }, '最新 v' + u.latest))
    if (install.mode) badges.push(h('span', { key: 'mode', 'data-bd-badge': '' }, { registry: 'registry 安装', link: '目录联接', source: '源码检出', unknown: '未知安装' }[install.mode] || install.mode))
    return h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-update': '' },
      sectionHead('pulse', '检查更新'),
      h('div', { 'data-bd-row': '' }, ...badges),
      h('div', { 'data-bd-note': '' }, u.ok === false
        ? '暂时查不到最新版本：' + (u.error || updateError || '稍后再试')
        : (u.hint || '点「检查更新」问一下 registry 上有没有新版本。')),
      u.upgrading ? h('div', { 'data-bd-msg': '', role: 'status' }, '正在安装新版本…完成后需要完全重启 DSH。') : null,
      u.blocker ? h('div', { 'data-bd-note': '' }, '升级暂不可用：' + u.blocker) : null,
      h('div', { 'data-bd-row': '' },
        h('button', { 'data-bd-btn': '', disabled: Boolean(busy) || checking || upgrading, onClick: async () => {
          setUpdateBusy('check')
          try { await pullUpdate(true); safeSay('已检查更新。', 'good') }
          catch (e) { safeSay(String(e && e.message || e), 'warn') }
          finally { if (updateAlive.current) setUpdateBusy('') }
        } }, checking ? '正在检查…' : '检查更新'),
        h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy) || !canUpgrade, title: !canUpgrade && install.reason ? install.reason : '从 registry 安装新版本（会重启宿主后生效）', onClick: async () => {
          if (typeof window.confirm === 'function' && !window.confirm('从 registry 安装 ' + (u.latest || '新版本') + '？\n\n升级完成后需要完全重启 DSH 才生效。运行数据（凭证、日报、图库、账本）都在家目录，不受影响。')) return
          setUpdateBusy('upgrade')
          try {
            const r = check(await jpost('/upgrade', { confirm: true }), '升级失败')
            if (r.ok === false) { safeSay(r.error || '升级没有开始', 'warn'); if (r.install) setUpdateState(r) }
            else { safeSay('已开始升级到 ' + (r.to || '新版本') + '，完成后完全重启 DSH。', 'good'); setUpdateState((old) => ({ ...(old || {}), upgrading: true })) }
          } catch (e) { safeSay(String(e && e.message || e), 'warn') }
          finally { if (updateAlive.current) setUpdateBusy('') }
        } }, upgrading ? '正在升级…' : '升级到最新版')),
      h('div', { 'data-bd-note': '' }, '只对「registry 安装」开放一键升级。本机分叉（目录联接）、源码检出或不在 profile 里的安装会锁定按钮并说明手动升级办法——2026-10-21 的自动升级曾把本机分叉整包换掉。'))
  })()

  const mirror = (st && st.mirror) || {}
  const mirrorCard = h('section', { 'data-bd-sec': '' },
    sectionHead('dots', '记录镜像'),
    h('div', { 'data-bd-note': '' }, mirror.error ? '镜像出错：' + mirror.error
      : mirror.dir ? `复制到：${mirror.dir}${mirror.lastAt ? ' · 上次 ' + formatTime(mirror.lastAt) + '（' + ((mirror.lastCopied || []).length) + ' 个）' : ''}`
        : '镜像目录未配置。可指定目录，或根据 out/digest 目录联接自动推断。'),
    h('div', { 'data-bd-row': '' },
      h('input', { 'data-bd-input': '', 'aria-label': '记录镜像目录', value: mirrorDirDraft === null ? '' : mirrorDirDraft, placeholder: '留空 = 自动推断镜像目录', onChange: (e) => setMirrorDirDraft(e.target.value) }),
      h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(busy), onClick: () => saveConfig({ mirrorDir: String(mirrorDirDraft || '').trim() }, '镜像目录') }, '保存目录')),
    h('div', { 'data-bd-row': '' },
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy) || !mirror.dir, onClick: syncMirror }, icon('dots'), '同步记录'),
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy) || !mirror.dir, onClick: openMirror }, icon('gear'), '打开目录'),
      mirror.dir ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(busy), onClick: () => copyText(mirror.dir) }, '复制路径') : null),
    mirrorNote ? h('div', { 'data-bd-msg': '' }, mirrorNote) : null,
    h('div', { 'data-bd-note': '' }, '镜像保存脱敏记录快照，不包含登录凭证。'))

  const accountCard = h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
    sectionHead('key', '账号与环境'),
    h('div', { 'data-bd-row': '' },
      h('span', { 'data-bd-badge': '', 'data-live': st && st.loggedIn ? '' : undefined }, st && st.loggedIn ? 'B站已登录' : 'B站未登录'),
      h('span', { 'data-bd-badge': '', 'data-live': st && st.venvReady ? '' : undefined }, st && st.venvReady ? '主环境就绪' : '主环境未就绪'),
      h('span', { 'data-bd-badge': '', 'data-live': st && st.dshCli && st.dshCli.ok ? '' : undefined }, st && st.dshCli && st.dshCli.ok ? 'dsh命令正常' : 'dsh命令待检查'),
      h('span', { 'data-bd-badge': '' }, 'v' + String((st && st.version) || '?'))),
    typeof st?.environment?.upgradeHint === 'string' && st.environment.upgradeHint.trim()
      ? h('div', { 'data-bd-msg': '', 'data-warn': '', 'data-bd-environment-upgrade': '', role: 'status', 'aria-live': 'polite', 'aria-label': '环境升级说明' }, st.environment.upgradeHint)
      : null,
    h('div', { 'data-bd-note': '' }, canReadPlatform(st) ? '请先安装主依赖，再扫码登录并检查连接。仅在平台许可范围内使用。' : '缺少平台连接组件，请检查安装包并重启 DSH。本地共读无需登录。'),
    h('div', { 'data-bd-row': '' },
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy) || lowDisk(st), onClick: onInstall }, icon('gear'), '安装主依赖'),
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy) || !canReadPlatform(st), onClick: onCheck }, icon('pulse'), '检查连接'),
      h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy) || !canReadPlatform(st), onClick: onLoginStart }, icon('key'), '扫码登录'),
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy), title: '复制版本、环境、近期错误和日志摘要，用于故障排查', onClick: onDiag }, icon('dots'), busy === 'diag' ? '正在生成…' : '生成诊断信息')),
    login ? h('div', { 'data-bd-qr': '' },
      login.qr ? h('img', { src: login.qr, alt: 'B站扫码登录二维码' }) : h('div', { 'data-bd-msg': '', 'data-warn': '' }, '二维码没有生成，请先安装主依赖。'),
      h('div', { 'data-bd-grow': '' },
        h('div', { 'data-bd-note': '' }, '使用手机 B站扫码，并确认登录；可选择记住登录状态。'),
        h('div', { 'data-bd-msg': '', 'data-warn': loginTone === 'warn' ? '' : undefined, 'data-good': loginTone === 'good' ? '' : undefined }, loginState || '等待扫码…'))) : null,
    loginState && !login ? h('div', { 'data-bd-msg': '', 'data-warn': loginTone === 'warn' ? '' : undefined, 'data-good': loginTone === 'good' ? '' : undefined }, loginState) : null,
    st && st.installLog ? h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, '主依赖日志：' + st.installLog), h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => copyText(st.installLog) }, '复制路径')) : null,
    st && st.installTail ? h('pre', { 'data-bd-pre': '' }, String(st.installTail).slice(-1800)) : null)

  const asrCard = h('section', { 'data-bd-sec': '' },
    sectionHead('gear', '本地转写与 ASR'),
    h('div', { 'data-bd-row': '', 'data-bd-toggle': '' },
      h('div', { 'data-bd-grow': '' }, h('div', { 'data-bd-label': '' }, '启用本地转写'), h('div', { 'data-bd-note': '' }, '只有视频没有字幕时才使用，会下载独立环境和 Whisper 模型。')),
      switchControl(readSwitch('transcribe'), Boolean(busy), (v) => saveConfig({ transcribe: v }, '本地转写'))),
    h('div', { 'data-bd-row': '' },
      h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, 'Whisper 模型'),
      h('select', { 'data-bd-input': '', 'aria-label': 'Whisper 模型', style: { width: '140px' }, value: asrModelDraft === null ? 'small' : asrModelDraft, onChange: (e) => setAsrModelDraft(e.target.value) },
        ...['tiny', 'base', 'small', 'medium'].map((name) => h('option', { key: name, value: name }, name)))),
    h('div', { 'data-bd-row': '' },
      h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '主 Python 路径'),
      h('input', { 'data-bd-input': '', 'aria-label': '主 Python 路径', value: pythonPathDraft === null ? '' : pythonPathDraft, onChange: (e) => setPythonPathDraft(e.target.value), placeholder: 'python 或 venv/python.exe' })),
    h('div', { 'data-bd-row': '' },
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => saveConfig({ asrModel: String(asrModelDraft || 'small'), pythonPath: String(pythonPathDraft || '').trim() }, 'ASR参数') }, '保存 ASR 参数'),
      h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy) || lowDisk(st), onClick: onInstallAsr }, icon('gear'), st && st.asrReady ? '转写已安装' : '安装转写')),
    h('div', { 'data-bd-row': '' },
      h('span', { 'data-bd-badge': '', 'data-live': st && st.asrReady ? '' : undefined }, st && st.asrReady ? '转写环境就绪' : '转写环境未就绪'),
      h('span', { 'data-bd-badge': '', 'data-live': st && st.asrModelReady ? '' : undefined }, st && st.asrModelReady ? '模型已下载' : '模型未下载'),
      st && st.asrInstalling ? h('span', { 'data-bd-badge': '', 'data-live': '' }, '安装中') : null),
    st && st.asrLog ? h('div', { 'data-bd-row' : '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, 'ASR日志：' + st.asrLog), h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => copyText(st.asrLog) }, '复制路径')) : null,
    st && st.asrTail ? h('pre', { 'data-bd-pre': '' }, String(st.asrTail).slice(-1600)) : null)

  const groundCard = h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
    sectionHead('pulse', '本地数据'),
    h('div', { 'data-bd-kv': '' }, '数据目录：' + String((st && st.home) || '')),
    h('div', { 'data-bd-kv': '' }, '报告路径：' + String((st && st.report) || '')), 
    h('div', { 'data-bd-row' : '' },
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => openFolder('home', '数据目录') }, icon('pulse'), '打开数据目录'),
      h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => openFolder('out', '产物目录') }, icon('gear'), '打开产物目录'),
      st && st.home ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(busy), onClick: () => copyText(st.home) }, '复制数据目录路径') : null,
      st && st.report ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(busy), onClick: () => copyText(st.report) }, '复制报告路径') : null),
    h('div', { 'data-bd-note': '' }, '管理插件数据和输出目录。登录凭证保持独立存储。'))

  return h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': view === 'learning' ? 'learning' : 'other' },
    h('div', { 'data-bd-pghead': '' }, h('div', {}, h('b', {}, view === 'learning' ? '学习与记忆' : '账号与环境'),
      h('p', {}, view === 'learning' ? '管理学习审核、角色记忆、口味统计和历史记录。' : '管理账号登录、运行依赖和本地数据。'))),
    view === 'learning' ? h('div', { 'data-bd-segments': '', role: 'group', 'aria-label': '学习工作区' },
      ...[['learned', '已学会'], ['review', '待审学习'], ['memory', '记忆检索']].map(([key, label]) => h('button', { key, type: 'button', 'data-bd-learning-workspace': key,
        'aria-pressed': learningWorkspace === key, onClick: () => { setLearningWorkspace(key); setLearnQ(null); setLearnOffset(0); setLearnError('') } }, label,
        key !== 'memory' ? h('span', { 'data-bd-note': '' }, ' · ' + Number(learnInfo[key === 'learned' ? 'approved' : 'pending'] || 0)) : null))) : null,
    view === 'learning' ? h(PetAutonomyStatus, { kind: 'learning', st, setSt, patch, busy }) : null,
    h('div', { 'data-bd-pet-grid': '', 'data-bd-other': '' },
      ...(view === 'learning' ? learningWorkspace !== 'memory' ? [learnCard()] : [memoryOverviewCard, memoryExplorerCard, soulCard] : [accountCard, updateCard, asrCard, mirrorCard, groundCard])))
}


    /* 独立账本：总量只读宿主累计数；任务明细与日图只做展示，不反推总量。 */
    function PetTokenLedger({ st, budgetDraft, setBudgetDraft, busy, saveBudget, resetTokens }) {
      const [focus, setFocus] = React.useState(false)
      const known = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0
      const fmt = (v) => known(v) ? Number(v).toLocaleString('zh-CN') : '—'
      const total = st.tokensTotal
      const today = st.tokensToday
      const cap = Number((st.config || {}).totalTokenBudget ?? st.totalTokenBudget) || 0
      const ratio = cap > 0 && known(total) ? Math.round(Number(total) / cap * 100) : null
      const rounds = Array.isArray(st.tokenRounds && st.tokenRounds.entries) ? st.tokenRounds.entries : []
      const unmetered = (r) => Boolean(r.tokensUnknown) || !r.tokens || !known(r.tokens.total)
      const unknownCount = rounds.filter(unmetered).length
      const partial = (r) => !unmetered(r) && Number(r.unknownRequests) > 0
      const partialCount = rounds.filter(partial).length
      const background = st.backgroundRun || {}
      const current = background.active ? background.usage?.total : st.feiyu?.active ? st.feiyu.tokens?.thisRun : undefined
      const currentLabel = background.active ? (background.task === 'learn-review' ? '本次审核' : '本次后台') : st.feiyu?.active ? '本次会话' : '当前任务'
      const endLabels = { user: '手动结束', exit: '已结束', error: '错误退出', 'token-budget': '已达单次预算', 'total-budget': '已达累计上限', 'time-limit': '到达时限', 'spawn-error': '启动失败' }
      const warnEnds = ['error', 'token-budget', 'total-budget', 'time-limit', 'spawn-error']
      const cols = []
      const dayValues = st.tokenDays && typeof st.tokenDays === 'object' ? st.tokenDays : {}
      for (let i = 13; i >= 0; i--) {
        const d = new Date()
        d.setDate(d.getDate() - i)
        const pad = (v) => String(v).padStart(2, '0')
        const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
        cols.push({ key, label: `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, value: Number(dayValues[key]) || 0 })
      }
      const dayMax = Math.max(1, ...cols.map((c) => c.value))
      const shownRounds = focus ? rounds.slice(0, 4) : rounds
      const clear = async () => {
        if (busy || typeof window.confirm !== 'function') return
        if (!window.confirm('清零累计 token 和任务明细？\n\n累计上限不会改变，此操作不可撤销。')) return
        await resetTokens()
      }
      return h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'ledger', 'data-bd-ledger': '', 'data-bd-ledger-focus': focus ? '' : undefined },
        h('div', { 'data-bd-ledger-heading': '' },
          h('div', {}, h('span', { 'data-bd-eyebrow': '' }, 'DAFEIYU / TOKEN JOURNAL'),
            h('h2', {}, 'token 账本'), h('p', {}, '查看累计用量、每日趋势和任务明细。')),
          h('button', { 'data-bd-btn': '', type: 'button', 'aria-pressed': focus, onClick: () => setFocus((old) => !old) }, focus ? '退出截图视图' : '截图视图')),
        h('section', { 'data-bd-ledger-summary': '', 'aria-label': 'token 用量总览' },
          h('div', { 'data-bd-ledger-hero': '' },
            h('span', { 'data-bd-ledger-label': '' }, '累计用量'),
            h('div', { 'data-bd-ledger-number': '' }, h('b', { 'data-bd-ledger-total': '' }, fmt(total)), h('span', {}, 'tokens')),
            h('div', { 'data-bd-ledger-meta': '' },
              known(total) ? h('span', { 'data-bd-tok-chip': '', title: '称号仅用于显示，不影响运行行为' }, '称号 · ' + tokTitle(total)) : null,
              Number(st.activeDays) > 0 ? h('span', {}, '连续运行 ' + st.activeDays + ' 天') : null),
            h('p', {}, '已记录的真实用量，不含未计量任务。')),
          h('div', { 'data-bd-tok-kpis': '' },
            h('div', {}, h('span', {}, '今日用量'), h('b', {}, fmt(today)), h('small', {}, '本地时间 00:00 起')),
            h('div', {}, h('span', {}, currentLabel), h('b', {}, fmt(current)), h('small', {}, background.active && Number(background.unknownRequests) > 0 ? '另有 ' + background.unknownRequests + ' 次响应用量缺失' : background.active || st.feiyu?.active ? '正在记录中' : '当前没有运行任务')),
            h('div', {}, h('span', {}, '累计上限'), h('b', {}, cap > 0 ? fmt(cap) : '不限'), h('small', {}, '已保存的累计限额'))),
          cap > 0 ? h('div', { 'data-bd-ledger-budget': '' },
            h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-grow': '' }, '累计上限进度'), h('b', {}, ratio === null ? '—' : ratio + '%')),
            h('div', { 'data-bd-tok-bar': '', role: 'progressbar', 'aria-label': '累计 token 上限使用比例', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': ratio === null ? undefined : Math.min(100, ratio) },
              h('i', { style: { width: (ratio === null ? 0 : Math.min(100, ratio)) + '%' } })),
            h('p', {}, '达到累计上限后暂停会话刷。后台单次预算在运行方式中单独设置。')) : null),
        h('section', { 'data-bd-ledger-trend': '', 'aria-label': '最近 14 天 token 用量' },
          h('div', { 'data-bd-ledger-sectionhead': '' }, h('h3', {}, '最近 14 天'), h('span', {}, '每日已计量用量 · tokens')),
          cols.some((c) => c.value > 0) ? h('div', { 'data-bd-tok-days': '' }, cols.map((c) => h('div', { key: c.key, 'data-zero': c.value > 0 ? undefined : '', title: `${c.key} · ${fmt(c.value)} tokens` },
            h('div', { 'data-bd-tok-daytrack': '' }, h('i', { style: { height: Math.max(3, Math.round(c.value / dayMax * 100)) + '%' } })),
            h('span', {}, c.label)))) : h('div', { 'data-bd-tok-empty': '' }, '最近 14 天还没有已计量用量。')),
        h('section', { 'data-bd-ledger-tasks': '', 'aria-label': '任务用量明细' },
          h('div', { 'data-bd-ledger-sectionhead': '' }, h('h3', {}, '任务明细'),
            h('span', {}, `${rounds.length} 条记录${unknownCount ? ' · ' + unknownCount + ' 条未计量' : ''}${partialCount ? ' · ' + partialCount + ' 条部分计量' : ''}`)),
          h('div', { 'data-bd-tok-list': '' }, shownRounds.length ? shownRounds.map((r) => h('div', { 'data-bd-tokrow': '', key: r.id },
            h('time', { title: r.startedAt || '' }, petFmtTime(r.startedAt) || '—'),
            h('div', { 'data-bd-tok-task': '' },
              h('strong', {}, r.label || '任务'),
              h('span', { title: r.model || '' }, [r.model || '默认模型', Number(r.rounds) ? r.rounds + ' 轮' : '', Number(r.durationSec) ? fmtDurSec(r.durationSec) : ''].filter(Boolean).join(' · '))),
            h('div', { 'data-bd-tok-amount': '' },
              h('em', { 'data-unknown': unmetered(r) ? '' : undefined }, unmetered(r) ? '未计量' : fmt(r.tokens.total)),
              !unmetered(r) ? h('small', {}, partial(r) ? '部分计量 · 另有 ' + r.unknownRequests + ' 次缺失' : '输入 ' + fmt(r.tokens.input) + ' / 输出 ' + fmt(r.tokens.output)) : h('small', {}, '不按 0 计算')),
            r.stopReason ? h('i', { 'data-bd-tok-chip': '', 'data-warn': warnEnds.includes(String(r.stopReason)) ? '' : undefined, title: String(r.stopReason) }, endLabels[r.stopReason] || String(r.stopReason)) : null))
            : h('div', { 'data-bd-tok-empty': '' }, '暂无任务记录。会话和后台任务运行后将记录用量。')),
          focus && rounds.length > shownRounds.length ? h('p', { 'data-bd-note': '' }, '截图视图展示最近 4 条；退出后查看全部 ' + rounds.length + ' 条记录。') : null),
        h('p', { 'data-bd-ledger-footnote': '' }, '计量说明：累计数只含已知用量，任务明细独立记账。部分计量保留已知数及缺失次数；未计量不等于没有消耗。'),
        !focus ? h('section', { 'data-bd-ledger-controls': '' },
          h('div', { 'data-bd-ledger-sectionhead': '' }, h('h3', {}, '预算与计数'), h('span', {}, '仅保存后生效')),
          h('div', { 'data-bd-row': '' },
            h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, '累计 token 上限（0 = 不限）'),
              h('input', { 'data-bd-input': '', type: 'number', min: 0, max: 50000000, step: 100000, value: budgetDraft ?? '0', onChange: (e) => setBudgetDraft(e.target.value) })),
            h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: saveBudget }, '保存上限'),
            h('button', { 'data-bd-btn': '', 'data-bd-danger': '', disabled: Boolean(busy), title: '清零累计用量和任务明细，保留累计上限；操作需确认', onClick: clear }, '清零计数'))) : null)
    }

    function PetStickerThumb({ item, large = false }) {
      const [failed, setFailed] = React.useState(false)
      const url = String(item.imageUrl || '')
      React.useEffect(() => setFailed(false), [url])
      return h('div', { 'data-bd-sticker-thumb': '', 'data-large': large ? '' : undefined },
        !failed && url.startsWith(API + '/stickers/image?')
          ? h('img', { src: url, alt: item.name || '表情', loading: large ? 'eager' : 'lazy', decoding: 'async', onError: () => setFailed(true) })
          : h('span', {}, failed ? '图片暂时读不到' : '暂无预览'))
    }

    /* 图库按需读取；不会进入 /status，也不会在打开别的设置页时下载图片。 */
    function PetStickersPanel({ st, patch, busy, say }) {
      const cfg = st?.config || {}
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [working, setWorking] = React.useState('')
      const [draft, setDraft] = React.useState({})
      const [query, setQuery] = React.useState('')
      const [source, setSource] = React.useState('all')
      const [review, setReview] = React.useState('approved')
      const [name, setName] = React.useState('')
      const [url, setUrl] = React.useState('')
      const [description, setDescription] = React.useState('')
      const [selected, setSelected] = React.useState('')
      const [uploadFile, setUploadFile] = React.useState(null)
      const [uploadName, setUploadName] = React.useState('')
      const [uploadDescription, setUploadDescription] = React.useState('')
      const [uploadPreview, setUploadPreview] = React.useState('')
      const [uploadError, setUploadError] = React.useState('')
      const [routeMissing, setRouteMissing] = React.useState(false)
      const fileInput = React.useRef(null)
      const fileReader = React.useRef(null)
      const fileVersion = React.useRef(0)
      const routeMissingRef = React.useRef(false)
      const alive = React.useRef(true)
      const reading = React.useRef(false)
      const writing = React.useRef(false)
      const [loading, setLoading] = React.useState(false)
      const defaults = { stickerCollectProbability: 35, stickerCollectCooldown: 60, stickerSendProbability: 30, stickerSendCooldown: 180, stickerCapacity: 150, stickerVisionModelId: '' }
      const field = (key) => draft[key] ?? cfg[key] ?? data?.settings?.[key] ?? defaults[key]
      const pull = async () => {
        if (reading.current || writing.current) return
        reading.current = true; setLoading(true)
        try {
          const r = await jget('/stickers?status=all')
          if (!r?.ok) throw new Error(r?.error || '图库读取失败')
          if (alive.current) { setData(r); setError(''); routeMissingRef.current = false; setRouteMissing(false) }
        } catch (e) {
          if (alive.current) {
            const missing = e?.status === 404 || /^HTTP 404\b/.test(String(e?.message || ''))
            routeMissingRef.current = missing; setRouteMissing(missing)
            setError(missing ? '当前 DSH 后端尚未加载图库接口。请完全退出并重新打开 DSH，再点「重试」；只刷新页面不会加载后端。' : String(e?.message ?? e))
          }
        }
        finally { reading.current = false; if (alive.current) setLoading(false) }
      }
      React.useEffect(() => {
        alive.current = true
        pull()
        const timer = setInterval(() => { if (!document.hidden && !routeMissingRef.current) pull() }, 20000)
        return () => { alive.current = false; clearInterval(timer); fileVersion.current++; fileReader.current?.abort?.() }
      }, [])
      const integer = (key, min, max) => {
        const v = field(key)
        const n = Number(v)
        if (String(v ?? '').trim() === '' || !Number.isSafeInteger(n) || n < min || n > max) throw new Error('请填写 ' + min + '–' + max + ' 之间的整数')
        return n
      }
      const save = async (kind) => {
        try {
          const p = kind === 'collect' ? {
            stickerCollectProbability: integer('stickerCollectProbability', 0, 100), stickerCollectCooldown: integer('stickerCollectCooldown', 0, 86400), stickerCapacity: integer('stickerCapacity', 1, 150),
          } : kind === 'vision' ? { stickerVisionModelId: String(field('stickerVisionModelId') || '').trim() }
            : { stickerSendProbability: integer('stickerSendProbability', 0, 100), stickerSendCooldown: integer('stickerSendCooldown', 0, 86400) }
          if (await patch(p, kind === 'collect' ? '自动收集参数' : kind === 'vision' ? '视觉审核模型' : '自动配图参数')) setDraft((old) => Object.fromEntries(Object.entries(old).filter(([key]) => !(key in p))))
        } catch (e) { say(String(e?.message ?? e), 'warn') }
      }
      const clearUpload = () => {
        fileVersion.current++; fileReader.current?.abort?.(); fileReader.current = null
        setUploadFile(null); setUploadPreview(''); setUploadError('')
        if (fileInput.current) fileInput.current.value = ''
      }
      const chooseFile = (event) => {
        const file = event.target.files?.[0]
        if (!file) return
        clearUpload()
        if (!file.size || file.size > 5 * 1024 * 1024) { setUploadError('请选择不超过 5 MB 的图片文件。'); return }
        const mime = String(file.type || '').toLowerCase()
        if (!(mime ? /^image\/(png|jpeg|webp)$/.test(mime) : /\.(png|jpe?g|webp)$/i.test(file.name))) {
          setUploadError('只支持静态 PNG、JPEG、WebP 图片，不收 GIF 动图。'); return
        }
        const version = fileVersion.current
        const reader = new FileReader()
        fileReader.current = reader; setWorking('read-file')
        reader.onload = () => {
          if (!alive.current || fileVersion.current !== version) return
          fileReader.current = null; setWorking('')
          const result = String(reader.result || '')
          const comma = result.indexOf(',')
          if (comma < 0 || !result.slice(0, comma).endsWith(';base64')) { setUploadError('图片读取失败，请重新选择。'); return }
          setUploadFile({ name: file.name, size: file.size, dataBase64: result.slice(comma + 1) })
          // Preview only a browser-read image; the host independently checks the actual bytes.
          setUploadPreview(result)
          setUploadName((old) => old.trim() ? old : file.name.replace(/\.[^.]+$/, '').slice(0, 40))
        }
        reader.onerror = () => {
          if (alive.current && fileVersion.current === version) { fileReader.current = null; setWorking(''); setUploadError('文件读取失败，请重新选择图片。') }
        }
        try { reader.readAsDataURL(file) }
        catch { fileReader.current = null; setWorking(''); setUploadError('文件读取失败，请重新选择图片。') }
      }
      const mutate = async (kind, body) => {
        if (writing.current || reading.current) return
        writing.current = true; setWorking(kind)
        if (kind === 'upload') setUploadError('')
        try {
          const r = await jpost('/stickers/' + kind, body)
          if (!r?.ok) throw new Error(r?.error || '操作未完成')
          if (!alive.current) return
          say(kind === 'approve' ? '已批准，表情已加入可用图库。' : kind === 'reject' ? '已拒绝并移除该待审表情。'
            : r.status === 'pending' ? '已加入待审队列，批准后可使用。'
              : kind === 'collect' ? '已加入表情库。' : kind === 'upload' ? '已上传至表情库。' : '已从收集区移除。', 'good')
          if (kind === 'collect') { setName(''); setUrl(''); setDescription('') }
          if (kind === 'upload') { clearUpload(); setUploadName(''); setUploadDescription('') }
          if (kind === 'upload' || kind === 'collect') { setSource('collected'); setReview(r.status === 'pending' ? 'pending' : 'approved'); setQuery(''); setSelected('collected:' + (r.name || body.name)) }
          if (kind === 'approve') setReview('approved')
          if ((kind === 'forget' || kind === 'reject') && selected === 'collected:' + body.name) setSelected('')
        } catch (e) {
          if (alive.current) {
            const message = e?.status === 404 && e?.code !== 'STICKER_NOT_FOUND' ? '当前 DSH 后端尚未加载对应的图库接口。请完全退出并重新打开 DSH 后重试。' : String(e?.message ?? e)
            if (kind === 'upload') setUploadError(message)
            say(message, 'warn')
          }
        }
        finally { writing.current = false; if (alive.current) { setWorking(''); pull() } }
      }
      const upload = (event) => {
        event?.preventDefault?.()
        if (working || !uploadFile) return
        if (!uploadName.trim()) { setUploadError('请输入表情名称。'); return }
        mutate('upload', { name: uploadName.trim(), filename: uploadFile.name, dataBase64: uploadFile.dataBase64, description: uploadDescription.trim() })
      }
      const collect = (event) => {
        event?.preventDefault?.()
        if (!name.trim() || !/^https?:\/\//i.test(url.trim())) { say('请输入表情名称和 http(s) 图片链接。', 'warn'); return }
        mutate('collect', { name: name.trim(), url: url.trim(), description: description.trim() })
      }
      const forget = (item) => {
        if (!item.removable || item.source !== 'collected') return
        if (typeof window.confirm !== 'function' || !window.confirm('从收集区移除「' + item.name + '」？内置表情不会改变。')) return
        mutate('forget', { name: item.name })
      }
      const decide = (kind, item) => {
        if (item.source !== 'collected' || item.status !== 'pending' || !/^[a-f0-9]{64}$/.test(item.hash || '')) return
        mutate(kind, { name: item.name, expectedHash: item.hash })
      }
      const rows = Array.isArray(data?.stickers) ? data.stickers : []
      const pendingCount = data?.counts?.pending ?? rows.filter((item) => item.status === 'pending').length
      const q = query.trim().toLowerCase()
      const shown = rows.filter((item) => (review === 'all' || (item.status || 'approved') === review) && (source === 'all' || item.source === source) && (!q || [item.name, item.description, item.meaning, ...(item.contexts || []), ...(item.emotions || []), ...(Array.isArray(item.tags) ? item.tags : [])].some((v) => String(v || '').toLowerCase().includes(q))))
      const current = rows.find((item) => item.source + ':' + item.name === selected)
      const visualState = item => item.fmt === 'gif' ? '旧 GIF · 不可发送' : item.status === 'pending' ? '待审核 · 暂不发送'
        : item.needsVisualReview || !item.meaning || item.judged !== 'model' ? '历史图片 · 待视觉补审' : item.source === 'builtin' ? '内置 · 视觉已审核' : '视觉审核通过 · 可用'
      const disabled = Boolean(busy || working || loading)
      const input = (label, key, max, suffix, min = 0) => h('label', { 'data-bd-sticker-number': '' }, h('span', {}, label),
        h('span', {}, h('input', { 'data-bd-input': '', type: 'number', min, max, step: 1, 'aria-label': label, value: field(key), onChange: (e) => setDraft((old) => ({ ...old, [key]: e.target.value })) }), h('small', {}, suffix)))
      const reviewActions = (item) => item.source === 'collected' && item.status === 'pending' ? h('div', { 'data-bd-sticker-reviewactions': '' },
        h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: disabled || !/^[a-f0-9]{64}$/.test(item.hash || ''), 'aria-label': '批准表情：' + item.name, onClick: () => decide('approve', item) }, '批准使用'),
        h('button', { 'data-bd-btn': '', disabled: disabled || !/^[a-f0-9]{64}$/.test(item.hash || ''), 'aria-label': '拒绝表情：' + item.name, onClick: () => decide('reject', item) }, '拒绝并移除')) : null
      return h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'stickers' },
        h('div', { 'data-bd-pghead': '' }, h('div', {}, h('b', {}, '表情收藏'), h('p', {}, '管理表情收集、上传、审核和评论配图。'))),
        h('div', { 'data-bd-pet-grid': '', 'data-bd-sticker-controls': '' },
          h('section', { 'data-bd-sec': '' }, h('div', { 'data-bd-h': '' }, h('b', {}, '表情收集')),
            ToggleRow({ label: '从评论区自动收集', on: canReadPlatform(st) && Boolean(cfg.stickerAutoCollect), disabled: disabled || !canReadPlatform(st), note: '读取评论时，按设定概率收集附图。相同图片不重复收集；收满后，关掉人工审核时新图分数更高会顶掉最低分的那张。', onChange: (v) => patch({ stickerAutoCollect: v }, '自动收集表情') }),
            h('div', { 'data-bd-note': '' }, '先看实际图片，再判断清晰度、图意和适用场景。视觉模型不可用时保留原因，不把图片当成审核通过。'),
            h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '视觉审核模型'),
              h('input', { 'data-bd-input': '', 'aria-label': '视觉审核模型', value: field('stickerVisionModelId'), placeholder: 'provider/model；留空跟随后台模型', onChange: e => setDraft(old => ({ ...old, stickerVisionModelId: e.target.value })) })),
            h('button', { 'data-bd-btn': '', disabled, onClick: () => save('vision') }, '保存视觉模型'),
            ToggleRow({ label: '新表情人工审核', on: Boolean(cfg.stickerReview), disabled, note: '新收集和上传的图片经批准后方可配图。关闭仅影响后续新增图片，已有待审图片仍需审核。', onChange: (v) => patch({ stickerReview: v }, '表情人工审核') }),
            input('收集概率', 'stickerCollectProbability', 100, '%'), input('收集冷却（秒）', 'stickerCollectCooldown', 86400, '秒'), input('收集容量', 'stickerCapacity', 150, '张', 1),
            h('button', { 'data-bd-btn': '', disabled, onClick: () => save('collect') }, '保存收集参数')),
          h('section', { 'data-bd-sec': '' }, h('div', { 'data-bd-h': '' }, h('b', {}, '评论配图')),
            ToggleRow({ label: '新评论自动配图', on: Boolean(cfg.stickerAutoSend) && canPublish(st), disabled: disabled || !canPublish(st), note: '评论权限已开启时，从可用图库选择配图。仅适用于支持图片的新评论。', onChange: (v) => patch({ stickerAutoSend: v }, '自动配图') }),
            input('配图概率', 'stickerSendProbability', 100, '%'), input('配图冷却（秒）', 'stickerSendCooldown', 86400, '秒'),
            h('p', { 'data-bd-note': '' }, '0% 表示不自动配图，100% 表示每次符合条件时尝试配图。指定表情优先，评论和私信权限独立控制。动图（gif）不参与自动配图，显式选 gif 也会被拦 —— 账号没有评论动图权限（49044）。'),
            h('button', { 'data-bd-btn': '', disabled: disabled || !canPublish(st), onClick: () => save('send') }, '保存配图参数'))),
        h(PetAutonomyStatus, { kind: 'stickers', st, patch }),
        h('section', { 'data-bd-sec': '', 'data-bd-sticker-upload-card': '' },
          h('div', { 'data-bd-h': '' }, h('b', {}, '上传本地表情')),
          h('p', { 'data-bd-note': '', style: { margin: 0 } }, '只支持静态 PNG、JPEG、WebP，单张不超过 5 MB。先由所选视觉模型审核图意、适用情境与情绪；通过后，如启用人工审核，还需你批准才能配图。'),
          h('form', { 'data-bd-sticker-upload': '', onSubmit: upload },
            h('div', { 'data-bd-sticker-upload-preview': '', 'aria-label': '待上传图片预览' }, uploadPreview ? h('img', { src: uploadPreview, alt: uploadName || '待上传表情' }) : h('span', {}, '图片预览')),
            h('div', { 'data-bd-sticker-upload-fields': '' },
              h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '选择本地图片'),
                h('input', { ref: fileInput, type: 'file', accept: 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp', 'aria-label': '本地表情图片', disabled: Boolean(busy || working), onChange: chooseFile })),
              routeMissing ? h('div', { 'data-bd-note': '', role: 'status' }, '图库接口尚未加载。请重启 DSH 后重试连接。') : null,
              uploadFile ? h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-sticker-fileinfo': '', 'data-bd-grow': '' }, uploadFile.name + ' · ' + (uploadFile.size < 1024 * 1024 ? Math.max(1, Math.round(uploadFile.size / 1024)) + ' KB' : (uploadFile.size / 1024 / 1024).toFixed(2) + ' MB')),
                h('button', { 'data-bd-btn': '', type: 'button', disabled: Boolean(working), onClick: clearUpload }, '取消选择')) : null,
              h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '表情名称'), h('input', { 'data-bd-input': '', 'aria-label': '上传表情名称', value: uploadName, maxLength: 40, placeholder: '默认使用文件名，可自定义', onChange: (e) => setUploadName(e.target.value) })),
              h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '使用场景（可选）'), h('input', { 'data-bd-input': '', 'aria-label': '上传表情描述', value: uploadDescription, maxLength: 160, placeholder: '例如：表达好奇、赞同或祝贺', onChange: (e) => setUploadDescription(e.target.value) })),
              uploadError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, uploadError) : null,
              h('div', { 'data-bd-row': '' }, h('button', { 'data-bd-btn': '', 'data-primary': '', type: 'submit', disabled: disabled || routeMissing || !uploadFile || !uploadName.trim() }, working === 'upload' ? '正在上传…' : working === 'read-file' ? '正在读取…' : '上传到表情库'))))),
        h('section', { 'data-bd-sec': '' },
          h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, h('b', {}, '表情库')),
            h('span', { 'data-bd-sticker-count': '' }, data ? '内置 ' + (data.counts?.builtin ?? rows.filter((x) => x.source === 'builtin').length) + ' · 收集 ' + (data.counts?.collected ?? rows.filter((x) => x.source === 'collected').length) + ' / ' + (data.capacity ?? field('stickerCapacity')) + ' · 待审 ' + pendingCount : error ? '未连接' : '读取中'),
            h('button', { 'data-bd-btn': '', disabled, onClick: pull }, '刷新图库')),
          pendingCount ? h('div', { 'data-bd-sticker-reviewbar': '', role: 'status' }, h('span', {}, pendingCount + ' 张表情待审核。批准前不可用于发送，待审图片占用收集容量。'),
            h('button', { 'data-bd-btn': '', disabled, onClick: () => { setReview('pending'); setSource('all'); setQuery(''); setSelected('') } }, '查看待审核')) : null,
          h('div', { 'data-bd-row': '' }, h('input', { 'data-bd-input': '', 'data-bd-grow': '', placeholder: '按名称、描述或标签搜索', 'aria-label': '搜索表情', value: query, onChange: (e) => setQuery(e.target.value) }),
            h('select', { 'data-bd-input': '', 'aria-label': '表情审核状态', value: review, onChange: (e) => { setReview(e.target.value); setSelected('') } }, h('option', { value: 'approved' }, '可用图库'), h('option', { value: 'pending' }, '待审核（' + pendingCount + '）'), h('option', { value: 'all' }, '全部状态')),
            h('select', { 'data-bd-input': '', 'aria-label': '表情来源', value: source, onChange: (e) => setSource(e.target.value) }, h('option', { value: 'all' }, '全部来源'), h('option', { value: 'builtin' }, '内置表情'), h('option', { value: 'collected' }, '收集表情'))),
          error ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, '图库读取失败：' + error, h('button', { 'data-bd-btn': '', onClick: pull }, '重试')) : null,
          !data && error ? null : h('div', { 'data-bd-sticker-list': '', role: 'region', 'aria-label': '已有表情', tabIndex: 0 },
            shown.length ? h('div', { 'data-bd-sticker-grid': '' }, shown.map((item) => h('article', { 'data-bd-sticker-item': item.source, 'data-pending': item.status === 'pending' ? '' : undefined, key: item.source + ':' + item.name },
              h('button', { 'data-bd-sticker-open': '', 'aria-label': '查看表情：' + item.name, onClick: () => setSelected(item.source + ':' + item.name) }, h(PetStickerThumb, { item })),
              h('div', { 'data-bd-sticker-caption': '' }, h('b', { title: item.name }, item.name), h('small', { 'data-bd-sticker-status': item.status === 'pending' || item.fmt === 'gif' || item.needsVisualReview || !item.meaning ? '' : undefined }, visualState(item))),
              h('div', { 'data-bd-sticker-itemfoot': '' }, h('span', {}, [item.meaning, ...(item.emotions || [])].filter(Boolean).slice(0, 2).join(' · ') || (Array.isArray(item.tags) ? item.tags.slice(0, 2).join(' · ') : '')),
                item.removable && item.source === 'collected' && item.status !== 'pending' ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled, 'aria-label': '移除表情：' + item.name, onClick: () => forget(item) }, '移除') : null),
              reviewActions(item))))
              : h('div', { 'data-bd-sticker-empty': '' }, data ? q || source !== 'all' ? '无匹配的表情。' : review === 'pending' ? '暂无待审核表情。' : '暂无可用表情。可上传图片、手动收集或启用自动收集。' : '正在读取表情库…')),
          current ? h('div', { 'data-bd-sticker-detail': '' }, h(PetStickerThumb, { item: current, large: true }),
            h('div', {}, h('div', { 'data-bd-row': '' }, h('b', { 'data-bd-grow': '' }, current.name), h('button', { 'data-bd-btn': '', onClick: () => setSelected('') }, '收起预览')),
              h('p', {}, current.meaning || current.description || '暂无图意说明'),
              current.contexts?.length ? h('p', {}, '适用情境：' + current.contexts.join('、')) : null,
              current.emotions?.length ? h('p', {}, '情绪：' + current.emotions.join('、')) : null,
              current.fmt === 'gif' ? h('p', { 'data-bd-note': '', 'data-warn': '' }, 'GIF 是旧版遗留条目，不会发送；移除后不能再重新收藏。') : null,
              h('p', {}, '来源：' + (current.from || (current.source === 'builtin' ? '内置表情库' : '手动收集'))),
              current.addedAt ? h('p', {}, '收集时间：' + petFmtTime(current.addedAt)) : null,
              Array.isArray(current.tags) && current.tags.length ? h('p', {}, current.tags.join(' · ')) : null,
              h('p', { 'data-bd-note': '' }, visualState(current)),
              reviewActions(current))) : null,
          h('div', { 'data-bd-note': '' }, data?.automation?.collectPending ? '正在收取 ' + data.automation.collectPending + ' 张，稍后刷新可查看。' : '自动收集先下载图片，再由已配置的视觉模型审核；审核失败不会入库。内置区只读，移除只影响自己收集的表情。')),
          h('details', { 'data-bd-sec': '', 'data-bd-advanced': '' }, h('summary', {}, '手动收集'),
          h('form', { 'data-bd-sticker-form': '', onSubmit: collect },
            h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '表情名称'), h('input', { 'data-bd-input': '', 'aria-label': '表情名称', value: name, maxLength: 40, placeholder: '例如：好奇', onChange: (e) => setName(e.target.value) })),
            h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '图片链接'), h('input', { 'data-bd-input': '', 'aria-label': '图片链接', type: 'url', value: url, placeholder: 'https://…', onChange: (e) => setUrl(e.target.value) })),
            h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '使用场景'), h('input', { 'data-bd-input': '', 'aria-label': '表情描述', value: description, maxLength: 160, placeholder: '例如：表达对细节的兴趣', onChange: (e) => setDescription(e.target.value) })),
            h('button', { 'data-bd-btn': '', 'data-primary': '', type: 'submit', disabled }, working === 'collect' ? '正在收集…' : '加入表情库'))))
    }

    function PetSettingsModal({ onClose, toast, ctx, status, initialTab = 'run', initialRunMode = 'session' }) {
      const [tab, setTab] = React.useState(initialTab)
      const activeGroup = ({ stickers: 'learning', reading: 'learning', ledger: 'logs', review: 'logs', other: 'basic' })[tab] || tab
      React.useEffect(() => {
        const body = modalRef.current?.querySelector('[data-bd-pet-body]')
        if (body) body.scrollTop = 0
      }, [tab])
       const [runMode, setRunMode] = React.useState(initialRunMode === 'background' ? 'background' : 'session')
       const [logMode, setLogMode] = React.useState('events')
      const [runDrafts, setRunDrafts] = React.useState({})
      const runLock = React.useRef(false)
      const modalRef = React.useRef(null)
      const [reviewFocus, setReviewFocus] = React.useState(false)
      const openReview = () => { setReviewFocus(true); setTab('speech') }
      React.useEffect(() => {
        if (tab === 'speech' && reviewFocus) {
          const card = modalRef.current?.querySelector('[data-bd-send-review]')
          card?.querySelector('[aria-pressed="true"]')?.focus?.()
          card?.scrollIntoView?.({ block: 'start' })
        }
        if (tab !== 'speech') setReviewFocus(false)
      }, [tab, reviewFocus])
      /* ⭐ 2026-10-27：桌宠根（PetRoot）本来就在 5 秒轮一次 /status ⇒ 弹窗直接吃同一份，
       *    弹窗开着时的 /status 请求从两条并成一条。单独渲染（devtools 预检）没有 status prop
       *    ⇒ 自己轮询，行为跟以前完全一样（useStatus 内部 paused 挡住的是轮询，不是渲染）。 */
      const ownStatus = useStatus(5000, Boolean(status))
      const [st, setSt, fails] = status || ownStatus
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const [msgTone, setMsgTone] = React.useState('')
      /* 输入一律绑本地草稿：5 秒轮询会把正在打的字冲掉 */
      const [wsDir, setWsDir] = React.useState(null)      // 跟 uiWorkspace 服务的名字区分开
      const [rl, setRl] = React.useState(null)
      const [perDay, setPerDay] = React.useState(null)
      const [dmUid, setDmUid] = React.useState(null)
      const [dmMode, setDmMode] = React.useState(null)
      const [persona, setPersona] = React.useState(null)
      const [momentStyle, setMomentStyle] = React.useState(null)
      const [interactionStyle, setInteractionStyle] = React.useState(null)
      const [momentPerDay, setMomentPerDay] = React.useState(null)
      const [modelId, setModelId] = React.useState(null)
      const [tokenBudget, setTokenBudget] = React.useState(null)
      const [totalTokenBudget, setTotalTokenBudget] = React.useState(null)
      const [maxRounds, setMaxRounds] = React.useState(null)
      const [paceFactor, setPaceFactor] = React.useState(null)
      const [scheduleAllDay, setScheduleAllDay] = React.useState(null)
      const [scheduleStart, setScheduleStart] = React.useState(null)
      const [scheduleEnd, setScheduleEnd] = React.useState(null)
      const [login, setLogin] = React.useState(null)
      const [loginState, setLoginState] = React.useState('')
      const [loginTone, setLoginTone] = React.useState('')
      const loginTimer = React.useRef(null)
      const loginGeneration = React.useRef(0)
      const loginPolling = React.useRef(false)
      const alive = React.useRef(true)
      /* 🎬 视频那一卡的独立轮询：跑起来 3 秒、闲着 15 秒 */
      const [pv, setPv] = React.useState(null)
      const [pvDown, setPvDown] = React.useState('')
      const [pvBusy, setPvBusy] = React.useState('')
      const [pvDay, setPvDay] = React.useState('')
      const [pvMode, setPvMode] = React.useState('daily')
      const [pvBrief, setPvBrief] = React.useState('')
      const [pvError, setPvError] = React.useState('')
      const [pvSelection, setPvSelection] = React.useState('')
      const [pvTargetDurationSec, setPvTargetDurationSec] = React.useState(60)
      const [videoModelId, setVideoModelId] = React.useState(null)
      const [pvFailOpen, setPvFailOpen] = React.useState(false)
      const [pvPollEpoch, setPvPollEpoch] = React.useState(0)
      const pvRouteMissing = React.useRef(false)
      const pvCreateLock = React.useRef(false)
      const [settingLogs, setSettingLogs] = React.useState(null)
      const [settingLogError, setSettingLogError] = React.useState('')
       const [settingLogFilter, setSettingLogFilter] = React.useState('')
       const [settingLogOpen, setSettingLogOpen] = React.useState({})
      const localDateKey = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      const [videoHistoryDate, setVideoHistoryDate] = React.useState(() => localDateKey())
      const [videoHistory, setVideoHistory] = React.useState(null)
      const [videoHistoryError, setVideoHistoryError] = React.useState('')
      const [videoHistoryLoading, setVideoHistoryLoading] = React.useState(false)
      const [videoHistoryRefresh, setVideoHistoryRefresh] = React.useState(0)
      /* 📡 活动流水（2026-10-27 从旧设置页搬进来 —— 桌宠化时它是唯一没跟进弹窗的主力功能）：
         单独 2.5 秒增量轮询，跟 5 秒的 /status 分开，不然那条流会一顿一顿的。 */
      const [acts, setActs] = React.useState([])
      const [actLive, setActLive] = React.useState(null)
      /* ⚠️ P3-37：/activity 404（宿主还没加载这版接口）不是抖动 —— 停轮询 + 出提示条，
         不然每 2.5s 打一次必 404 的接口，网络面板和日志里全是噪音。 */
      const [actRouteMissing, setActRouteMissing] = React.useState(false)
      const pvRunning = Boolean(pv && pv.running)
      React.useEffect(() => {
        if (tab !== 'logs' || logMode !== 'videos') return
        let dead = false
        setVideoHistoryLoading(true)
        jget('/video-history?date=' + encodeURIComponent(videoHistoryDate)).then(result => {
          if (dead) return
          if (!result || result.ok === false) throw new Error(result?.error || '读不到视频回顾')
          setVideoHistory(result)
          setVideoHistoryError('')
        }).catch(error => {
          if (dead) return
          setVideoHistoryError(String(error?.message || error))
        }).finally(() => { if (!dead) setVideoHistoryLoading(false) })
        return () => { dead = true }
      }, [tab, logMode, videoHistoryDate, videoHistoryRefresh])
      React.useEffect(() => {
        if (tab !== 'video' || pvRouteMissing.current) return
        let dead = false
        let timer = null
        let failures = 0
        const pull = async () => {
          let running = pvRunning
          try {
            const r = await jget('/pv')
            if (dead) return
            if (!r || r.ok === false) throw new Error(r?.error || '视频服务没有返回有效状态')
            failures = 0
            running = Boolean(r.running)
            setPvDown('')
            setPv(r)
            setVideoModelId((old) => old === null ? String(r.modelId || '') : old)
            setPvSelection((old) => old || pvGalleryRows(r)[0]?.key || '')
          } catch (e) {
            if (dead) return
            failures++
            if (Number(e?.status) === 404) {
              pvRouteMissing.current = true
              setPvDown('视频接口尚未加载。请完全重启 DSH 后点「重新读取」；已暂停自动重试。')
            } else setPvDown(String(e?.message ?? e))
          }
          if (dead || pvRouteMissing.current) return
          timer = setTimeout(pull, failures ? Math.min(60000, 5000 * 2 ** (failures - 1)) : running ? 3000 : 15000)
        }
        pull()
        return () => { dead = true; if (timer) clearTimeout(timer) }
      }, [tab, pvPollEpoch])
      /* ⭐ 活动流水轮询：只拉增量（sinceUid = 已收到的最后一条 uid），报文一直很小。
         同一次工具调用先 call 后 done（共用一个 id）⇒ 原地改写那一行，不是再追加一条。 */
      const activityCursor = React.useRef('')
      const activityEpoch = React.useRef(0)
      const activityRequest = React.useRef(null)
      React.useEffect(() => {
        if (tab !== 'logs') return
        let dead = false
        let timer = null
        let sinceUid = activityCursor.current
        const pull = async () => {
          if (dead || activityRequest.current) return
          if (sinceUid !== activityCursor.current) sinceUid = activityCursor.current
          const token = { epoch: activityEpoch.current }
          activityRequest.current = token
          try {
            const r = await jget('/activity?sinceUid=' + encodeURIComponent(sinceUid))
            if (dead || activityRequest.current !== token || token.epoch !== activityEpoch.current || !r) return
            // 「此刻在不在想」不跟增量走，是当场的状态 —— 每趟都要更新
            if (r.live) setActLive(r.live)
            if (Array.isArray(r.rows) && r.rows.length) {
              sinceUid = String(r.last || sinceUid)
               activityCursor.current = sinceUid
              setActs((old) => {
                const next = old.slice()
                const byUid = new Map(next.map((x) => [x && (x.uid || x.id), x]))
                for (const row of r.rows) {
                  if (!row) continue
                  const key = row.uid || row.id
                  // 同一个 id 的是「同一次调用的后续状态」：原地改写，别追加成两行
                  const at = row.id ? next.findIndex((x) => x && x.id === row.id) : -1
                  if (at >= 0) next[at] = { ...next[at], ...row, t: next[at].t || row.t }
                  else if (!key || !byUid.has(key)) next.push(row)
                }
                return next.length > 200 ? next.slice(next.length - 200) : next
              })
            }
          } catch (e) {
            /* ⚠️ P3-37：404 不是抖动 —— 接口压根不存在（宿主较旧 / 没热加载），
               停掉这条轮询并提示用户重启；超时等其他失败仍按「抖一下」处理。 */
            if (e?.status === 404) {
              if (!dead) setActRouteMissing(true)
              if (timer) { clearInterval(timer); timer = null }
              return
            }
          }
          finally { if (activityRequest.current === token) activityRequest.current = null }
        }
        pull()
        timer = setInterval(pull, 2500)
        return () => { dead = true; activityEpoch.current += 1; activityRequest.current = null; if (timer) clearInterval(timer) }
      }, [tab])

      const onClearAct = async () => {
        try {
          await jpost('/activity', { clear: true })
          activityEpoch.current += 1; activityCursor.current = ''
          setActs([]); setActLive(null)
        } catch (e) { say(String(e?.message ?? e), 'warn') }
      }

      const logRev = React.useRef('')
      React.useEffect(() => {
        if (tab !== 'logs') return
        let dead = false
        let timer = null
        const pull = async () => {
          try {
            const r = await jget('/pet/log?n=60' + (logRev.current ? '&rev=' + encodeURIComponent(logRev.current) : ''))
            if (dead) return
            if (!r || r.ok === false) { setSettingLogError((r && r.error) || '读不到'); return }
            if (r.unchanged) return          // ⭐ 没新增行就不重渲染
            if (r.rev) logRev.current = String(r.rev)
            setSettingLogs(Array.isArray(r.entries) ? r.entries.slice(-60) : [])
            setSettingLogError('')
          } catch (e) { if (!dead) setSettingLogError(String(e?.message ?? e)) }
          finally { if (!dead) timer = setTimeout(pull, 7000) }
        }
        pull()
        return () => { dead = true; if (timer) clearTimeout(timer) }
      }, [tab])
      /* ⚠️ 扫码轮询的 timer 必须能停（切走/关弹窗后还跑会在已卸载组件上 setState） */
      React.useEffect(() => () => {
        alive.current = false
        loginGeneration.current += 1
        loginPolling.current = false
        if (loginTimer.current) { clearInterval(loginTimer.current); loginTimer.current = null }
      }, [])

      const cfg = st && st.config
      React.useEffect(() => {
        const previous = document.activeElement
        const node = modalRef.current
        if (node?.querySelector) (node.querySelector('[data-bd-pet-tab][data-on]') || node.querySelector('[data-bd-pet-close]'))?.focus()
        return () => { if (previous?.isConnected && previous.focus) previous.focus() }
      }, [Boolean(cfg)])
      const lim = (st && st.limits) || {}
      const numLim = (key, lo, hi) => {
        const v = lim[key]
        return Array.isArray(v) && v.length === 2 ? v : [lo, hi]
      }
      const clampField = (key, val, lo, hi) => {
        const [a, b] = numLim(key, lo, hi)
        const n = Number(val)
        return Math.max(a, Math.min(Number.isFinite(n) ? n : a, b))
      }
      React.useEffect(() => {
        if (!cfg) return
        if (wsDir === null) setWsDir(cfg.workspace || '')
        if (rl === null) setRl(cfg.reportLevel || 'full')
        if (perDay === null) setPerDay(String(cfg.perDay ?? 20))
        if (dmUid === null) setDmUid(cfg.dmUid ? String(cfg.dmUid) : '')
        if (dmMode === null) setDmMode(cfg.dmMode || 'off')
        if (persona === null) setPersona(cfg.persona || '')
        if (momentStyle === null) setMomentStyle(cfg.momentStyle || '随心情')
        if (interactionStyle === null) setInteractionStyle(cfg.interactionStyle || 'companion')
        if (momentPerDay === null) setMomentPerDay(String(cfg.momentPerDay ?? 3))
        if (modelId === null) setModelId(cfg.modelId || '')
        if (tokenBudget === null) setTokenBudget(String(cfg.tokenBudget ?? 0))
        if (totalTokenBudget === null) setTotalTokenBudget(String(cfg.totalTokenBudget ?? 0))
        if (maxRounds === null) setMaxRounds(String(cfg.maxRounds ?? 128))
                 if (paceFactor === null) setPaceFactor(String(cfg.paceFactor ?? 1))
         if (scheduleAllDay === null) setScheduleAllDay(Boolean(cfg.scheduleAllDay))
         if (scheduleStart === null) setScheduleStart(String(cfg.scheduleStart || '18:00'))
         if (scheduleEnd === null) setScheduleEnd(String(cfg.scheduleEnd || '09:00'))
      }, [cfg])

      const say = (text, tone) => { setMsg(text); setMsgTone(tone || '') }
      const patch = async (p, what) => {
        setBusy(JSON.stringify(p))
        try {
          const r = await jpost('/config', p)
          if (!r || r.ok === false) throw new Error(r?.error || '设置保存失败')
          if ('persona' in p && typeof r.config?.persona !== 'string') throw new Error('未收到人格保存回执，请重新读取设置后重试。')
          if (r?.config) setSt((old) => ({ ...old, config: r.config }))
          const clamped = Array.isArray(r?.clamped) ? r.clamped : []
          const clampTxt = clamped.map((c) => `${c.key} 想要 ${c.want}，最多只能 ${c.got}`).join('；')
          if (r?.host && r.host.ok === false) say(`${what || '设置'}：插件自己那份存了，但宿主那份配置没写进去（${r.host.error}）`, 'warn')
          else if (clamped.length) say(`${what || '设置'}：存下了，但有项目超出允许范围被改了 —— ${clampTxt}`, 'warn')
          else say(what ? `${what}：已保存` : '已保存', 'good')
          /* 数字框回填成真存下来的值（不然界面显示 100、实际存 50） */
          if (clamped.length) {
            for (const c of clamped) {
              if (c.key === 'perDay') setPerDay(String(c.got))
              else if (c.key === 'momentPerDay') setMomentPerDay(String(c.got))
              else if (c.key === 'maxRounds') setMaxRounds(String(c.got))
              else if (c.key === 'tokenBudget') setTokenBudget(String(c.got))
              else if (c.key === 'totalTokenBudget') setTotalTokenBudget(String(c.got))
              else if (c.key === 'paceFactor') setPaceFactor(String(c.got))
            }
          }
          return true
        } catch (e) { say(requestError(e, true), 'warn'); return false }
        finally { setBusy('') }
      }
      /* 🔐 P2-15：patch 的单飞包装（见 useLatestPatch 注释）。时间/下拉这类没有 disabled
       *   挡板的控件连改两下时会并发 PATCH，走它串行化。 */
      const patchLatest = useLatestPatch(patch)
      const sw = (k) => Boolean(cfg && cfg[k])

      const onLoginStart = async () => {
        const generation = ++loginGeneration.current
        loginPolling.current = false
        if (loginTimer.current) { clearInterval(loginTimer.current); loginTimer.current = null }
        setBusy('login')
        setLoginTone('')
        setLoginState('正在出码…')
        try {
          const r = await jpost('/login/start', {})
          if (!alive.current || generation !== loginGeneration.current) return
          if (!r?.ok) { setLoginTone('warn'); setLoginState(r?.error || '出码失败'); return }
          setLogin({ key: r.key, qr: r.qr })
          if (!r.qr) { setLoginTone('warn'); setLoginState('没画出二维码 —— 先点上面的「装主依赖」（venv 里要有 qrcode）') }
          else setLoginState('用手机 B站 扫这张码')
          let n = 0
          const stop = () => { clearInterval(timer); if (loginTimer.current === timer) loginTimer.current = null; loginPolling.current = false }
          const timer = setInterval(async () => {
            if (!alive.current || generation !== loginGeneration.current || loginTimer.current !== timer) { stop(); return }
            if (loginPolling.current) return
            loginPolling.current = true
            n += 1
            try {
              const p = await jpost('/login/poll', { key: r.key })
              if (!alive.current || generation !== loginGeneration.current || loginTimer.current !== timer) return
              if (p?.state === 'ok') {
                stop(); setLogin(null); setLoginTone('good'); setLoginState('登录成功')
                setSt((old) => ({ ...old, loggedIn: true }))
              } else if (p?.state === 'scanned') { setLoginTone(''); setLoginState('扫到了，请在手机上确认') }
              else if (p?.state === 'expired') { stop(); setLogin(null); setLoginTone('warn'); setLoginState('二维码过期了，再点一次「扫码登录」') }
              else if (p?.state === 'unknown') {
                stop(); setLogin(null); setLoginTone('warn')
                setLoginState('没登上：' + (p?.message || '响应里没有 SESSDATA —— 再点一次「扫码登录」'))
              } else { setLoginTone(''); setLoginState('等扫码…') }
            } catch { /* 抖动就下次再问 */ }
            finally { if (generation === loginGeneration.current && loginTimer.current === timer) loginPolling.current = false }
            if (n > 90) { stop(); setLogin(null); setLoginTone('warn'); setLoginState('超时了，再点一次「扫码登录」') }
          }, 2000)
          loginTimer.current = timer
        } catch (e) { if (alive.current && generation === loginGeneration.current) { setLoginTone('warn'); setLoginState(String(e?.message ?? e)) } }
        finally { if (generation === loginGeneration.current) setBusy('') }
      }
      const onInstall = async () => {
        setBusy('install'); say('')
        try {
          const r = await jpost('/install', {})
          if (!r || r.ok === false) throw new Error(r?.error || '依赖安装请求失败')
          say(r.hint || '依赖安装请求已接受。', 'good')
        } catch (e) { say(String(e?.message ?? e), 'warn') }
        finally { setBusy('') }
      }
      const onCheck = async () => {
        setBusy('check'); say('')
        try {
          const r = await jpost('/check', {})
          if (!r?.ok) throw new Error(r?.error || '连接检查未返回有效结果')
          say('连接检查通过。' + (r.steps || []).join('、'), 'good')
        } catch (e) { say(String(e?.message ?? e), 'warn') } finally { setBusy('') }
      }
      const onInstallAsr = async () => {
        setBusy('asr'); say('')
        try {
          const r = await jpost('/install-asr', {})
          if (!r || r.ok === false) throw new Error(r?.error || '转写依赖安装请求失败')
          say(r.started ? '转写依赖安装已开始，进度显示在环境日志中。' : (r.hint || '转写依赖未启动安装。'),
            r?.started ? 'good' : 'warn')
        } catch (e) { say(String(e?.message ?? e), 'warn') } finally { setBusy('') }
      }
      const openPvSession = async (sessionId) => {
        if (!alive.current) return false
        try {
          const workspace = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
          if (!workspace || typeof workspace.openSession !== 'function') throw new Error('当前 DSH 没有可用的会话工作区')
          await workspace.openSession(sessionId)
          return alive.current
        } catch (e) {
          if (!alive.current) return false
          setPvError('制作会话已创建（' + sessionId + '），但无法自动打开：' + String(e?.message ?? e))
          return false
        }
      }
      const onPvMake = async () => {
        if (pvCreateLock.current) return
        const date = (pvDay || (pv && pv.yesterday) || '').trim()
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { setPvError('请选择有效日期（YYYY-MM-DD）'); return }
        pvCreateLock.current = true
        setPvBusy('make')
        setPvError('')
        try {
          const r = await jpost('/pv/session-new', {
            ...newSessionContext(ctx), date, mode: pvMode, brief: pvBrief.trim(),
            targetDurationSec: Number(pvTargetDurationSec), model: String(videoModelId ?? pv?.modelId ?? cfg?.videoModelId ?? '').trim(),
          })
          if (!alive.current) return
          if (!r?.ok || !r.sessionId) {
            const error = String(r?.error || '制作会话创建失败')
            if (r?.sessionId) {
              setPvError(error + '。正在打开已部分创建的会话。')
              toast(error, 'warn')
              if (await openPvSession(r.sessionId)) onClose()
            } else setPvError(error)
            return
          }
          const createdSession = { date, mode: pvMode, brief: pvBrief.trim(), createdAt: new Date().toISOString(), stage: 'authoring', ...r }
          setPv((old) => ({ ...(old || {}), sessions: [createdSession, ...(old?.sessions || []).filter((item) => item.sessionId !== r.sessionId)] }))
          if (await openPvSession(r.sessionId)) onClose()
        } catch (e) {
          if (!alive.current) return
          const error = String(e?.message ?? e)
          if (e?.sessionId) {
            setPvError(error + '。正在打开已部分创建的会话。')
            toast(error, 'warn')
            if (await openPvSession(e.sessionId)) onClose()
          } else setPvError(error)
        } finally { pvCreateLock.current = false; if (alive.current) setPvBusy('') }
      }
      const onPvStop = async (sessionId) => {
        if (!sessionId || pvCreateLock.current) return
        setPvBusy('stop')
        setPvError('')
        try {
          const r = await jpost('/pv', { action: 'stop', sessionId })
          if (!alive.current) return
          if (!r?.ok) throw new Error(r?.error || '没能停止制作')
          if (r.stopped) setPv((old) => ({ ...(old || {}), sessions: (old?.sessions || []).map((item) => item.sessionId === sessionId ? { ...item, stage: 'stopped', error: '' } : item) }))
          say(r.stopped ? '已停止这条制作会话。' : (r.hint || '这条会话当前没有运行中的制作。'), r.stopped ? 'warn' : '')
        } catch (e) { if (alive.current) setPvError(String(e?.message ?? e)) } finally { if (alive.current) setPvBusy('') }
      }
      const onPvRefresh = async () => {
        try {
          const result = await jget('/pv')
          if (!alive.current) return
          if (!result || result.ok === false) throw new Error(result?.error || '视频服务没有返回有效状态')
          setPv(result)
          setPvDown('')
          setVideoModelId((old) => old === null ? String(result.modelId || '') : old)
          setPvSelection((old) => old || pvGalleryRows(result)[0]?.key || '')
          if (pvRouteMissing.current) {
            pvRouteMissing.current = false
            setPvPollEpoch((old) => old + 1)
          }
        } catch (e) {
          if (!alive.current) return
          if (Number(e?.status) === 404) {
            pvRouteMissing.current = true
            setPvDown('视频接口尚未加载。请完全重启 DSH 后点「重新读取」；已暂停自动重试。')
          } else setPvDown(String(e?.message ?? e))
        }
      }
      const onPvOpenFolder = async () => {
        try {
          const r = await jpost('/open', { what: 'pv' })
          if (!alive.current) return
          say(r?.ok === false ? (r.error || '打开成片目录失败') : '已请求系统打开成片目录。', r?.ok === false ? 'warn' : 'good')
        } catch (e) { if (alive.current) say(String(e?.message ?? e), 'warn') }
      }
      const copyText = async (text) => {
        const v = String(text || '')
        try { await navigator.clipboard.writeText(v); toast('已复制：' + v, 'good') }
        catch { toast('复制失败 —— 路径是：' + v) }
      }

      const tabDefs = [['run', '运行方式', '会话 / 后台 / 定时'], ['speech', '互动与投递', '权限 / 发送审核'],
        ['learning', '记忆与素材', '学习记忆 / 表情收藏'], ['video', '视频工作室', '制作 / 成片'],
        ['logs', '记录与用量', '日志 / 用量 / 回顾'], ['basic', '偏好与设置', '桌宠 / 账号 / 环境']]
      const subTabs = {
        learning: [['learning', '学习与记忆'], ['stickers', '表情收藏'], ...(st?.health ? [['reading', '本地共读']] : [])],
        logs: [['logs', '运行日志'], ['ledger', 'token 账本'], ['review', '数据回顾']],
        basic: [['basic', '偏好与桌宠'], ['other', '账号与环境']],
      }
      const modalShell = (body) => h('div', { 'data-bd-pet-mask': '', 'data-reduced-motion': cfg?.petReducedMotion ? '' : undefined, onPointerDown: (e) => { if (e.target === e.currentTarget) onClose() } },
        h('div', { 'data-bd-pet-modal': '', role: 'dialog', 'aria-modal': true, 'aria-label': '鲸鱼摸鱼设置', ref: modalRef,
          onKeyDown: (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); onClose() }
            if (e.key === 'Tab' && e.currentTarget.querySelectorAll) {
              const nodes = petTabStops(e.currentTarget)
              const first = nodes[0], last = nodes[nodes.length - 1]
              if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus() }
              else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus() }
            }
          } },
          h('header', { 'data-bd-settings-head': '' }, h(Coastline), h(SettingsAvatar),
            h('div', { 'data-bd-settings-title': '' }, h('b', {}, 'DeepMoYu'), h('p', {}, '鲸鱼摸鱼工作台')),
            h('button', { 'data-bd-pet-close': '', onClick: onClose, title: '关闭（ESC）', 'aria-label': '关闭设置' }, '×')),
          h('div', { 'data-bd-settings-layout': '' },
            h('nav', { 'data-bd-pet-tabs': '', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': '设置分类', onKeyDown: (e) => {
              if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
              e.preventDefault()
              const current = tabDefs.findIndex(([key]) => key === activeGroup)
              const forward = e.key === 'ArrowRight' || e.key === 'ArrowDown'
              const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabDefs.length - 1 : (current + (forward ? 1 : -1) + tabDefs.length) % tabDefs.length
              setTab(tabDefs[next][0]); e.currentTarget.querySelectorAll('[role="tab"]')[next]?.focus()
            } }, ...tabDefs.flatMap(([key, label, note], i) => [
              i === 0 || i === 2 || i === 4 ? h('div', { key: 'group-' + key, 'data-bd-nav-group': '', role: 'presentation' }, i === 0 ? '运行与互动' : i === 2 ? '内容管理' : '记录与配置') : null,
              h('button', { key, id: 'bd-tab-' + key, 'data-bd-pet-tab': '', role: 'tab', 'aria-selected': activeGroup === key, 'aria-controls': 'bd-settings-content', tabIndex: activeGroup === key ? 0 : -1,
                'data-on': activeGroup === key ? '' : undefined, onClick: () => setTab(key) }, label, h('small', {}, note)),
            ]), h('div', { 'data-bd-nav-foot': '', 'aria-hidden': true }, h('svg', { viewBox: '0 0 86 24', fill: 'none', stroke: 'currentColor', strokeLinecap: 'round' }, h('path', { d: 'M1 16q9-6 21 0t21 0t21 0t21 0M14 21q5-2 14 0t15-1t17 0t13 0M32 7l4 2 4-3M44 3l4 1 3-3' })), 'DeepMoYu')),
            h('main', { 'data-bd-settings-main': '' },
              msg ? h('div', { style: { margin: '14px 26px 0' }, role: msgTone === 'warn' ? 'alert' : 'status' },
                h('div', { 'data-bd-msg': '', 'data-warn': msgTone === 'warn' ? '' : undefined, 'data-good': msgTone === 'good' ? '' : undefined }, msg)) : null,
              h('div', { 'data-bd-pet-body': '', id: 'bd-settings-content', role: 'tabpanel', 'aria-labelledby': 'bd-tab-' + activeGroup },
                subTabs[activeGroup] ? h('div', { 'data-bd-workbench-subnav': '', 'data-bd-segments': '', role: 'group', 'aria-label': tabDefs.find(([key]) => key === activeGroup)?.[1] + '分类' },
                  ...subTabs[activeGroup].map(([key, label]) => h('button', { key, type: 'button', 'data-bd-page-target': key, 'aria-pressed': tab === key, onClick: () => setTab(key) }, label))) : null,
                body)))))

      if (!cfg) {
        return h('div', { 'data-bd-pet-mask': '' },
          h('div', { 'data-bd-pet-modal': '', role: 'dialog', 'aria-modal': true, 'aria-label': '鲸鱼摸鱼设置', ref: modalRef,
            onKeyDown: (e) => {
              if (e.key === 'Escape') { e.stopPropagation(); onClose() }
              if (e.key === 'Tab') { e.preventDefault(); e.currentTarget.querySelector('[data-bd-pet-close]')?.focus() }
            } },
            h('div', { 'data-bd-pet-tabs': '' },
              h('span', { 'data-bd-pet-tab': '', style: { cursor: 'default' } }, '鲸鱼摸鱼设置'),
              h('button', { 'data-bd-pet-close': '', 'aria-label': '关闭设置', onClick: onClose }, '✕')),
            h('div', { 'data-bd-pet-body': '' },
              h('div', { 'data-bd-note': '', role: fails >= 3 ? 'alert' : 'status' }, fails >= 3
                ? '插件配置读取失败（重试 ' + fails + ' 次）。请检查 DSH 运行状态。'
                : '正在读取配置…'))))
      }

      /* 每项只在一页出现；旧 Panel 仅供历史回归工具使用，不挂入弹窗。 */
      const icon = (name) => h(PetIcon, { name })
      const heading = (_name, title) => h('div', { 'data-bd-h': '' }, h('b', {}, title))
      const pvCard = () => {
        const deps = pv?.deps
        const sessions = Array.isArray(pv?.sessions) ? pv.sessions : []
        const gallery = pvGalleryRows(pv)
        const selected = gallery.find((item) => item.key === pvSelection)
        const modeLabels = { daily: '冲浪日报', rant: '有话想说', highlights: '精选安利', custom: '自定主题' }
        const stageLabels = { starting: '正在创建会话', authoring: '正在编排视频', plan: '整理分镜', cover: '制作封面', render: '渲染画面', verify: '校验音视频', publish: '整理成片', done: '制作完成', failed: '制作失败', interrupted: '制作中断', stopped: '已停止' }
        const stageName = (stage) => stageLabels[stage] || '等待制作'
        const currentModel = videoModelId === null ? String(pv?.modelId || cfg.videoModelId || '') : videoModelId
        const models = Array.isArray(st?.models) ? st.models : []
        const saveModel = async (value) => {
          const previous = currentModel
          setVideoModelId(value)
          /* 🔐 P2-15：走单飞 —— 在飞期间再改，新值只记 pending（本地 select 已更新、
           *   不回弹），当前请求结束后补发；直接发送失败才回弹旧值。 */
          if (!(await patchLatest({ videoModelId: value }, '制作模型'))) setVideoModelId(previous)
        }
        const selectedSession = selected && (selected.sessionId || sessions.find((item) => item.productionId === selected.id)?.sessionId)
        return h('div', { 'data-bd-pet-grid': '', 'data-bd-video-studio': '' },
          h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-video-intro': '' },
            heading('film', '开始一条新视频'),
            h('div', { 'data-bd-note': '' }, '基于主题或日报素材生成本地视频，包含配音、字幕与角色口型动画。'),
            pvDown ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, '视频状态读取失败：' + (typeof pvDown === 'string' ? pvDown : '服务暂时不可用') + '。可点「刷新」重试。') : null,
            pvError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, pvError) : null,
            deps === false ? h('div', { 'data-bd-msg': '', 'data-warn': '' }, '渲染依赖尚未装齐（edge-tts / imageio-ffmpeg / Pillow）。到「账号与环境」点「装主依赖」，完成后回来刷新。') : null,
            h('div', { 'data-bd-field': '' },
              h('span', { 'data-bd-label': '', id: 'bd-video-mode-label' }, '视频形式'),
              h('div', { 'data-bd-segments': '', role: 'group', 'aria-labelledby': 'bd-video-mode-label', style: { flexWrap: 'wrap' } },
                ...Object.entries(modeLabels).map(([value, label]) => h('button', { key: value, type: 'button', 'aria-pressed': pvMode === value, disabled: pvBusy === 'make', onClick: () => setPvMode(value) }, label)))),
            h('label', { 'data-bd-field': '' },
              h('span', { 'data-bd-label': '' }, '创作要求'),
              h('textarea', { 'data-bd-input': '', rows: 3, maxLength: 2000, value: pvBrief, placeholder: pvMode === 'daily' ? '留空会从当天公开素材里挑一条主线；也可以指定重点和偏好的画风…' : '例如：为什么收藏了那么多教程，还是没学会？用30秒做个反差小实验，纸张朱红风…', onChange: (e) => setPvBrief(e.target.value), style: { width: '100%', resize: 'vertical', minHeight: '82px' } })),
            h('div', { 'data-bd-row': '', style: { flexWrap: 'wrap' } },
              h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, '日期'),
                h('input', { 'data-bd-input': '', type: 'date', value: pvDay || pv?.yesterday || '', onChange: (e) => setPvDay(e.target.value) })),
              h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, '目标时长'),
                h('select', { 'data-bd-input': '', value: pvTargetDurationSec, onChange: (e) => setPvTargetDurationSec(Number(e.target.value)) },
                  ...[30, 60, 90, 150].map((seconds) => h('option', { key: seconds, value: seconds }, seconds + ' 秒')))),
              h('label', { 'data-bd-field': '', 'data-bd-grow': '', style: { minWidth: '200px' } }, h('span', { 'data-bd-label': '' }, '制作模型'),
                models.length ? h('select', { 'data-bd-input': '', value: currentModel, disabled: pvBusy === 'make', onChange: (e) => saveModel(e.target.value) },
                  h('option', { value: '' }, '使用当前会话 / 宿主默认模型'),
                  currentModel && !models.some((model) => model.id === currentModel) ? h('option', { value: currentModel }, currentModel + '（当前清单外）') : null,
                  ...models.map((model) => h('option', { key: model.id, value: model.id }, model.label || model.id)))
                  : h('input', { 'data-bd-input': '', value: currentModel, disabled: pvBusy === 'make', placeholder: 'provider/model；留空使用默认模型', onChange: (e) => setVideoModelId(e.target.value), onBlur: (e) => saveModel(e.target.value.trim()) }))),
            h('div', { 'data-bd-note': '' }, '制作模型会保存为下次默认值。制作由当前会话中的模型调用工具异步完成；提交后会保持可见并等待封面、画面和音视频校验全部完成，再在原会话里反馈结果。'),
            h('div', { 'data-bd-row': '' },
              h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(pvBusy) || !pv || Boolean(pvDown) || deps === false, onClick: onPvMake }, pvBusy === 'make' ? '正在创建制作会话…' : '新开会话制作'),
              h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(pvBusy), onClick: onPvRefresh }, '刷新'))),
          h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
            h('div', { 'data-bd-h': '' }, icon('film'), h('b', {}, '成片放映室'), gallery.length ? h('span', { 'data-bd-badge': '' }, gallery.length + ' 条成品') : null),
            gallery.length ? h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '选择成片'),
              h('select', { 'data-bd-input': '', value: pvSelection, onChange: (e) => setPvSelection(e.target.value) },
                !selected ? h('option', { value: pvSelection }, '请选择一条成片') : null,
                ...gallery.map((item) => h('option', { key: item.key, value: item.key }, item.date + ' · ' + (item.title || (item.legacy ? '历史日报' : modeLabels[item.mode] || '视频')))))) : null,
            selected ? h('div', { 'data-bd-field': '' },
              h('video', { key: selected.key, src: selected.legacy ? API + '/pv/video?day=' + encodeURIComponent(selected.date) : API + '/pv/video?id=' + encodeURIComponent(selected.id), controls: true, preload: 'metadata', style: { width: '100%', borderRadius: '12px', background: '#f3f6fb', border: '1px solid #d7e1eb', display: 'block' } }),
              h('div', { 'data-bd-row': '', style: { flexWrap: 'wrap' } },
                h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, selected.date + ' · ' + (selected.legacy ? '历史成片' : '校验通过') + (selected.size ? ' · ' + (selected.size / 1048576).toFixed(1) + ' MB' : '')),
                selectedSession ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: async () => { if (await openPvSession(selectedSession)) onClose() } }, '回到制作会话') : null,
                h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => copyText(selected.file) }, '复制成片路径'),
                h('a', { 'data-bd-btn': '', 'data-sm': '', href: selected.legacy ? API + '/pv/video?day=' + encodeURIComponent(selected.date) : API + '/pv/video?id=' + encodeURIComponent(selected.id) + '&download=1', download: 'DeepMoYu-' + selected.date + '.mp4', style: { textDecoration: 'none' } }, '下载成片'),
                pv?.out ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: onPvOpenFolder }, '打开成片目录') : null))
              : h('div', { 'data-bd-empty': '' }, gallery.length ? '尚未选择成片。' : '暂无已通过音视频校验的成片。')),
          h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
            heading('film', '最近的制作会话'),
            pvRunning ? h('div', { 'data-bd-msg': '', 'data-bd-video-progress': '', role: 'status' }, '制作进行中 · ' + (pv?.date || '') + ' · ' + stageName(pv?.stage) + ' · 已运行 ' + Math.round((Number(pv?.ms) || 0) / 1000) + ' 秒。完成并通过校验后，会回到当前制作会话反馈；对话不会提前结束。') : null,
            sessions.length ? h('div', { 'data-bd-field': '', style: { maxHeight: '320px', overflowY: 'auto' } },
              ...sessions.slice(0, 12).map((session) => h('div', { key: session.sessionId, 'data-bd-field': '', style: { padding: '10px 0', borderBottom: '1px solid #e1e9e8' } },
                h('div', { 'data-bd-row': '' },
                  h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, session.date + ' · ' + (modeLabels[session.mode] || '视频')),
                  h('span', { 'data-bd-badge': '', 'data-bd-video-stage': session.stage, 'data-warn': ['failed', 'interrupted'].includes(session.stage) ? '' : undefined }, stageName(session.stage)),
                  ['starting', 'authoring', 'plan', 'cover', 'render', 'verify', 'publish'].includes(session.stage) ? h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(pvBusy), 'aria-label': '停止制作会话：' + session.sessionId, onClick: () => onPvStop(session.sessionId) }, '停止制作') : null,
                  h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(pvBusy), 'aria-label': '沿用制作参数：' + session.sessionId, onClick: () => {
                    if (session.date) setPvDay(String(session.date))
                    if (session.mode) setPvMode(String(session.mode))
                    setPvBrief(String(session.brief || ''))
                    setPvTargetDurationSec(Number(session.targetDurationSec) || 60)
                    say('已把这条的日期、形式、要求和时长填回上面的草稿。', 'good')
                  } }, '沿用参数'),
                  h('button', { 'data-bd-btn': '', 'data-sm': '', 'aria-label': '回到制作会话：' + session.sessionId, onClick: async () => { if (await openPvSession(session.sessionId)) onClose() } }, '回到会话')),
                h('div', { 'data-bd-note': '' }, (session.brief ? session.brief + ' · ' : '') + (session.model || '默认模型') + (session.createdAt ? ' · ' + petFmtTime(session.createdAt) : '')),
                session.error ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, String(session.error)) : null)))
              : h('div', { 'data-bd-empty': '' }, '开始制作后，新会话会记在这里，随时可以回去接着聊。'),
            !pvRunning && pv?.stage === 'failed' ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, '上一次制作失败：' + (pv.error || '未知原因')) : null,
            (() => {
              const failures = Array.isArray(pv?.failures) ? pv.failures : []
              if (!failures.length) return null
              return h('div', { 'data-bd-field': '' },
                h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '未完成的记录（' + failures.length + '）'),
                  h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setPvFailOpen(!pvFailOpen) }, pvFailOpen ? '收起' : '看详情')),
                pvFailOpen ? failures.slice(0, 12).map((item, i) => h('div', { key: String(item.at || '') + ':' + i, 'data-bd-field': '' },
                  h('div', { 'data-bd-note': '' }, (item.date || '—') + ' · ' + stageName(item.stage) + ' · ' + String(item.error || '未知原因')),
                  item.log ? h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => copyText(item.log) }, '复制日志路径') : null)) : null)
            })()),
          h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
            heading('clock', '每天的制作安排'),
            h('div', { 'data-bd-row': '', 'data-bd-toggle': '' },
              h('div', { 'data-bd-grow': '' }, h('div', { 'data-bd-label': '' }, '每天自动做「昨天」的'),
                h('div', { 'data-bd-note': '' }, '到点后，使用所选制作模型创建可见的制作会话，整理昨天的公开记录并完成视频；已有成品时跳过。')),
              h(Switch, { on: Boolean(pv?.auto), label: '每天自动制作视频', disabled: Boolean(pvBusy), onChange: async (value) => {
                setPv((old) => ({ ...(old || {}), auto: value }))
                if (!(await patch({ pvAuto: value }, '每天自动做视频'))) setPv((old) => ({ ...(old || {}), auto: !value }))
              } })),
            h('label', { 'data-bd-row': '' }, h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '每天几点做'),
              h('input', { 'data-bd-input': '', type: 'time', style: { width: '110px' }, value: pv?.at || '10:30', onChange: (e) => {
                const value = e.target.value
                if (!/^\d{2}:\d{2}$/.test(value)) return
                setPv((old) => ({ ...(old || {}), at: value }))
                /* 🔐 P2-15：单飞防并发 PATCH 乱序回写（见 useLatestPatch） */
                patchLatest({ pvAt: value }, '自动做视频的时间')
              } }))),
          h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
            heading('film', '配音与本地环境'),
            h('label', { 'data-bd-row': '' }, h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '配音音色'),
              h('select', { 'data-bd-input': '', style: { width: '230px' }, value: pv?.voice || 'zh-CN-XiaoyiNeural', onChange: (e) => patchLatest({ pvVoice: e.target.value }, '配音音色') },
                h('option', { value: 'zh-CN-XiaoyiNeural' }, '晓伊（默认 · 偏软）'), h('option', { value: 'zh-CN-XiaoxiaoNeural' }, '晓晓（更清亮）'), h('option', { value: 'zh-CN-XiaochenNeural' }, '晓辰（偏成熟）'))),
            ...[
              ['GPT-SoVITS 目录', 'gsvRepo', 'pvGsvRepo', 'D:\\...\\GPT-SoVITS'],
              ['参考音频（3~10 秒）', 'gsvRef', 'pvGsvRef', 'D:\\...\\voice-ds\\ref\\dwg_0031_ref.wav'],
              ['参考音频的原话', 'gsvPrompt', 'pvGsvPrompt', '那段音频里说的那句话（逐字）'],
              ['跑 GPT-SoVITS 的 Python', 'gsvPython', 'pvGsvPython', '留空 = 使用账号与环境中的 Python'],
            ].map(([label, key, configKey, placeholder]) => h('div', { key, 'data-bd-row': '' }, h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, label),
              h(DraftInput, { width: '300px', type: 'text', label, placeholder, value: pv?.[key] || '', onCommit: (value) => patch({ [configKey]: value }, label) }))),
            h('div', { 'data-bd-note': '' }, '默认走 edge-tts（需联网）；参考音色配置齐全后使用本地 GPT-SoVITS，速度取决于设备。')))
      }
      const settingLogRows = tab === 'logs' && logMode === 'events' && Array.isArray(settingLogs) ? settingLogs.filter((e) => {
        const q = String(settingLogFilter || '').trim().toLowerCase()
        if (!q) return true
        return [e && e.type, e && e.event, e && e.text, e && e.raw ? JSON.stringify(e.raw) : ''].some((v) => String(v || '').toLowerCase().includes(q))
      }).slice(-60) : []
      const settingLogView = () => settingLogs === null
        ? h('div', { 'data-bd-note': '', 'data-bd-settings-log': '' }, '正在读取运行日志…')
        : settingLogRows.length
          ? h('div', { 'data-bd-settings-log': '' }, settingLogRows.map((e) => { const key = String(e.eventId || e.uid || e.id || [e.at, e.type, petEntrySummary(e)].join(':')); return h('div', { 'data-bd-logrow': '', 'data-t': petEntryTone(e), key },
            h('div', { 'data-bd-row': '' },
              h('time', { 'data-bd-note': '' }, petFmtTime(e && e.at)),
              h('span', { 'data-bd-logevent': '', 'data-bd-grow': '' }, petEntrySummary(e)),
              h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setSettingLogOpen((old) => ({ ...old, [key]: !old[key] })) }, settingLogOpen[key] ? '收起' : '详情')),
            settingLogOpen[key] ? h('pre', { 'data-bd-pre': '' }, petEntryRaw(e)) : null) }))
          : h('div', { 'data-bd-empty': '' }, settingLogFilter ? '没有匹配的运行日志。' : '还没有运行记录。启动一次会话或后台任务后，这里会显示过程。')
      const settingLogCard = () => h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
        heading('list', '近期运行日志'),
        h('div', { 'data-bd-row': '' },
          h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, '保留最近 60 条：启动、暂停、后台完成和错误都会写在这里。可按事件筛选，点击详情查看原始字段。'),
          h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: Boolean(busy), onClick: async () => {
            try {
              const r = await jget('/pet/log?n=60')
              if (!r || r.ok === false) throw new Error((r && r.error) || '读不到日志')
              setSettingLogs(Array.isArray(r.entries) ? r.entries.slice(-60) : [])
              setSettingLogError('')
              say('运行日志已刷新', 'good')
            } catch (e) { setSettingLogError(String(e?.message ?? e)); say('日志刷新失败：' + String(e?.message ?? e), 'warn') }
          } }, '刷新'),
           h('input', { 'data-bd-input': '', 'data-sm': '', value: settingLogFilter, placeholder: '筛事件、结果或错误', 'aria-label': '筛选运行日志', onChange: (e) => setSettingLogFilter(e.target.value) })),
        settingLogError ? h('div', { 'data-bd-msg': '', 'data-warn': '' }, '日志读取失败：' + settingLogError) : null,
        settingLogView())
      const videoHistoryCard = () => {
        const items = Array.isArray(videoHistory?.items) ? videoHistory.items : []
        const labels = { read: '已读字幕', skipped: '已跳过', deferred: '稍后再试', unread: '尚未读字幕' }
        return h('section', { 'data-bd-sec': '', 'data-bd-span': '2', 'data-bd-video-history': '' },
          h('div', { 'data-bd-row': '' },
            h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, icon('film'), h('b', {}, '按视频回看')),
            h('input', { 'data-bd-input': '', type: 'date', 'aria-label': '视频记录日期', value: videoHistoryDate,
              onChange: event => setVideoHistoryDate(event.target.value) }),
            h('button', { 'data-bd-btn': '', 'data-sm': '', disabled: videoHistoryLoading,
              onClick: () => setVideoHistoryRefresh(value => value + 1) }, videoHistoryLoading ? '正在读取…' : '刷新')),
          h('div', { 'data-bd-note': '' }, '从本机活动记录整理来源、字幕状态、跳过或延后原因，以及最后动作；不保存字幕正文。'),
          videoHistoryError ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, '视频记录读取失败：' + videoHistoryError) : null,
          !videoHistoryError && !items.length ? h('div', { 'data-bd-empty': '' }, videoHistoryLoading ? '正在读取视频记录…' : '这一天还没有可回看的视频卡片。') : null,
          ...items.map(item => h('article', { key: item.bvid, 'data-bd-video-history-card': '' },
            h('div', { 'data-bd-row': '' }, h('b', { 'data-bd-grow': '' }, item.title || item.bvid),
              h('a', { 'data-bd-btn': '', 'data-sm': '', href: item.url, target: '_blank', rel: 'noopener noreferrer' }, '打开视频')),
            h('div', { 'data-bd-video-history-meta': '' },
              h('span', {}, '来源：' + (item.source || '来源未记录')),
              h('span', {}, '字幕：' + (labels[item.subtitleStatus] || '状态未知') + (item.subtitleReason ? ' · ' + item.subtitleReason : '')),
              h('span', {}, 'UP：' + (item.author || '未记录')),
              item.lastAction ? h('span', {}, '最后动作：' + item.lastAction + (item.lastActionAt ? ' · ' + petFmtTime(item.lastActionAt) : '')) : null),
            ...(Array.isArray(item.observations) ? item.observations.map((note, index) => h('p', { key: item.bvid + ':note:' + index, 'data-bd-note': '' },
              '观察：' + note.text + (note.at ? ' · ' + petFmtTime(note.at) : ''))) : []))))
      }
      const runSettings = (mode) => {
        const prefix = mode === 'session' ? 'session' : 'background'
        const saved = {
          model: cfg[prefix + 'ModelId'] ?? cfg.modelId ?? '',
          tokenBudget: cfg[prefix + 'TokenBudget'] ?? cfg.tokenBudget ?? 0,
          maxRounds: cfg.sessionMaxRounds ?? cfg.maxRounds ?? 128,
          durationMinutes: cfg[prefix + 'Minutes'] ?? (mode === 'session' ? 0 : 60),
          /* ⭐ 后台「时段」任务：填了 start–end 就在段内一直刷（跨午夜算到次日），留空才退回刷一轮 */
          windowStart: cfg.backgroundWindowStart ?? '',
          windowEnd: cfg.backgroundWindowEnd ?? '',
        }
        return { ...saved, ...(runDrafts[mode] || {}) }
      }
      const updateRun = (mode, field, value) => setRunDrafts((old) => ({
        ...old, [mode]: { ...(old[mode] || {}), [field]: value },
      }))
      const readRun = (mode) => {
        const draft = runSettings(mode)
        const integer = (value, lo, hi, label) => {
          const n = Number(value)
          if (String(value).trim() === '' || !Number.isSafeInteger(n) || n < lo || n > hi) {
            throw new Error(label + '需要填写 ' + lo + '–' + hi + ' 之间的整数')
          }
          return n
        }
        /* ⭐ 后台时段（2026-10-28）：两个要么都填、要么都空；填了就得是 HH:MM 且不能相等 */
        if (mode === 'background') {
          const start = String(draft.windowStart ?? '').trim(), end = String(draft.windowEnd ?? '').trim()
          const hm = (v) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(v)
          if ((start && !end) || (!start && end)) throw new Error('后台时段的「开始」和「结束」要一起填（或都留空，退回刷一轮）')
          if (start && !hm(start)) throw new Error('后台时段的开始时间要写成 时:分（例如 20:00）')
          if (end && !hm(end)) throw new Error('后台时段的结束时间要写成 时:分（例如 23:00）')
          if (start && start === end) throw new Error('后台时段的开始和结束不能是同一分钟')
        }
        return {
          model: String(draft.model || '').trim(),
          tokenBudget: integer(draft.tokenBudget, 0, 5_000_000, 'token 预算'),
          durationMinutes: integer(draft.durationMinutes, mode === 'session' ? 0 : 1, mode === 'session' ? 1440 : 180, '运行时长'),
          ...(mode === 'session' ? { maxRounds: integer(draft.maxRounds, 1, numLim('maxRounds', 1, 1000)[1], '轮数') } : {}),
          /* ⭐ 时段只走 /config 持久化（常设指令），**不进 /pet/start 请求体**——那条契约被 E2E 严格钉死 */
          ...(mode === 'background' ? { windowStart: String(draft.windowStart ?? '').trim(), windowEnd: String(draft.windowEnd ?? '').trim() } : {}),
        }
      }
      const runConfig = (mode, options) => {
        const prefix = mode === 'session' ? 'session' : 'background'
        return {
          [prefix + 'ModelId']: options.model,
          [prefix + 'TokenBudget']: options.tokenBudget,
          [prefix + 'Minutes']: options.durationMinutes,
          ...(mode === 'session' ? { sessionMaxRounds: options.maxRounds } : {}),
          /* ⭐ 后台时段落 config：常设指令，DSH 重启后 automationTick 自己把它捞起来 */
          ...(mode === 'background' ? { backgroundWindowStart: options.windowStart, backgroundWindowEnd: options.windowEnd } : {}),
        }
      }
      const saveRun = async (mode) => {
        try {
          const options = readRun(mode)
          if (await patch(runConfig(mode, options), mode === 'session' ? '新会话默认设置' : '后台默认设置')) {
            setRunDrafts((old) => ({ ...old, [mode]: options }))
          }
        } catch (e) { say(String(e?.message ?? e), 'warn') }
      }
      const startRun = async (mode, { curiosityId = '' } = {}) => {
        if (runLock.current) return false
        if (!canReadPlatform(st) || criticalDisk(st) || fails >= 3) { say('当前无法启动平台浏览。请先检查运行概况。', 'warn'); return false }
        if (mode === 'session' && st.toolScope?.checked && !st.toolScope.supported) { say('当前 DSH 不支持会话工具隔离，无法启动会话运行。', 'warn'); return false }
        let options
        try { options = readRun(mode) } catch (e) { say(String(e?.message ?? e), 'warn'); return false }
        runLock.current = true
        setBusy('start-' + mode)
        say('')
        let sessionId
        try {
          if (mode === 'session') {
            const created = await jpost('/pet/session-new', newSessionContext(ctx))
            if (!created?.ok || !created.sessionId) throw Object.assign(new Error((created?.error || '没能创建会话') + (created?.hint ? '；' + created.hint : '')), { sessionId: created?.sessionId })
            sessionId = created.sessionId
          }
          /* ⭐ 时段不走请求体：host 从 config 里读常设时段，手动开始只负责"现在就跑" */
          const body = mode === 'session'
            ? { mode, model: options.model, tokenBudget: options.tokenBudget, durationMinutes: options.durationMinutes, maxRounds: options.maxRounds }
            : { mode, model: options.model, tokenBudget: options.tokenBudget, durationMinutes: options.durationMinutes }
          const r = await jpost('/pet/start', { ...body, ...(sessionId ? { sessionId } : {}), ...(mode === 'session' && curiosityId ? { curiosityId } : {}) })
          if (!r?.ok || r.started === false) throw new Error((r?.error || r?.hint || '没有启动') + (r?.error && r?.hint ? '；' + r.hint : ''))
          if (sessionId) {
            try {
              const workspace = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
              if (workspace && typeof workspace.openSession === 'function') await workspace.openSession(sessionId)
            } catch { /* 已启动的会话仍可从侧栏打开 */ }
            say('会话任务已启动。', 'good')
          } else say('后台任务已启动。', 'good')
          try { const fresh = await jget('/status'); if (fresh?.ok) setSt(fresh) } catch { /* 下次轮询补上 */ }
          return true
        } catch (e) { const retainedSessionId = sessionId || e?.sessionId; say(String(e?.message ?? e) + (retainedSessionId ? '；已创建的会话仍保留：' + retainedSessionId : ''), 'warn'); return false }
        finally { runLock.current = false; setBusy('') }
      }
      const controlRun = async (action) => {
        if (runLock.current) return
        runLock.current = true
        setBusy('control')
        try {
          const r = await jpost('/feiyu', { action, ...(st.feiyu?.sessionId ? { sessionId: st.feiyu.sessionId } : {}) })
          if (!r?.ok) throw new Error(r?.error || r?.hint || '操作没有完成')
          say(action === 'stop' ? '任务已暂停。' : action === 'resume' ? '任务已继续。' : '任务已清除。', 'good')
          const fresh = await jget('/status')
          if (fresh?.ok) setSt(fresh)
        } catch (e) { say(String(e?.message ?? e), 'warn') }
        finally { runLock.current = false; setBusy('') }
      }
      const modelField = (mode) => {
        const current = String(runSettings(mode).model || '')
        const models = Array.isArray(st.models) ? st.models : []
        const props = { 'data-bd-input': '', 'aria-label': '运行模型', value: current, onChange: (e) => updateRun(mode, 'model', e.target.value) }
        return models.length ? h('select', props,
          h('option', { value: '' }, mode === 'session' ? '使用当前会话的模型' : '使用宿主默认模型'),
          current && !models.some((m) => m.id === current) ? h('option', { value: current }, current + '（当前清单外）') : null,
          models.map((m) => h('option', { key: m.id, value: m.id }, m.label || m.id)))
          : h('input', { ...props, placeholder: 'provider/model；留空使用默认模型' })
      }
      const stopLabel = reason => ({ user: '手动停止', exit: '本段已结束', 'round-limit': '已达本趟轮数上限', 'token-budget': '本趟 token 预算已用完',
        'total-budget': '累计 token 上限已到', 'time-limit': '已到运行时限', 'max-tokens': '输出达到本次上限', 'model-error': '模型请求失败',
        interrupted: '任务被中断', 'mode-exit': '已切出鲸鱼摸鱼模式', error: '执行出错', 'spawn-error': '后台启动失败' }[reason] || String(reason || ''))
      const runState = mode => {
        const f = st.feiyu || {}, bg = st.backgroundRun || {}, hold = st.bgWindow || {}, continuation = f.continuation || {}
        if (mode === 'session') {
          if (continuation.state === 'waiting-retry') return { label: '等待自动续刷', note: (continuation.reason === 'max-tokens' ? '输出达到本次上限，稍后自动接着刷。' : (stopLabel(continuation.reason) || '本轮暂时结束') + '，稍后自动重试续刷。') + (Number(continuation.nextAt) > 0 ? ' 预计 ' + petFmtTime(continuation.nextAt) + '。' : ''), waiting: true }
          if (continuation.state === 'needs-attention') return { label: '需要处理', note: (stopLabel(continuation.reason || f.stopReason) || '当前无法自动续刷') + '，请核对后点击「继续运行」。', warning: true }
          if (f.active && f.goal?.activation === 'disarmed') return { label: '需要处理', note: '本轮仍在收尾，但自动续刷已停用；不会继续下一轮。', warning: true }
          if (f.active) return { label: '运行中', note: f.source === 'manual' ? '正在处理当前手动刷站任务。' : '正在按当前目标继续浏览。' }
          const paused = f.goal && ['paused', 'blocked'].includes(f.goal.phase)
          const disarmed = f.goal?.activation === 'disarmed' || f.goal?.phase === 'active'
          return { label: paused ? '已暂停' : disarmed ? '续刷未启用' : '空闲',
            note: f.stopReason ? '停止原因：' + stopLabel(f.stopReason) + '。' : disarmed ? '任务记录仍在，当前没有自动续刷。点击「继续运行」后恢复。' : paused ? '当前没有继续浏览，可核对任务后继续。' : '当前没有运行中的会话刷站任务。', warning: Boolean(paused || disarmed) }
        }
        if (bg.continuationPending) return { label: '等待后台接力', note: '本段已结束，接力任务已排队' + (Number(bg.nextStartAt) > 0 ? '，预计 ' + petFmtTime(bg.nextStartAt) : '') + '。可停止接力。', waiting: true }
        if (st.bgBusy) return { label: bg.task === 'learn-review' ? '学习审核中' : '运行中', note: bg.task === 'learn-review' ? '后台正在审核学习记录，当前不是刷视频任务。' : '后台正在按本趟时限继续浏览。' }
        if (Number(hold.holdUntil) > Date.now()) return { label: hold.holdReason === 'rest' ? '自然休息中' : hold.holdReason === 'manual' ? '本时段已停止' : '自动运行已暂停',
          note: (hold.holdReason === 'rest' ? '自然休息至 ' : hold.holdReason === 'manual' ? '手动停止，暂停至 ' : '暂停至 ') + petFmtTime(hold.holdUntil)
            + (hold.holdReason === 'rest' ? '，之后在有效时段内自动恢复。' : '；点「开始后台刷」可立即恢复。') }
        return { label: '空闲', note: '当前没有运行中的后台任务。' }
      }
      const runPage = (mode) => {
        const session = mode === 'session'
        const options = runSettings(mode)
        const fy = st.feiyu || {}
        const state = runState(mode)
        const live = session ? Boolean(fy.active || state.waiting) : Boolean(st.bgBusy || st.backgroundRun?.continuationPending)
        const tokens = fy.tokens || {}
        const windowDirty = !session && (String(options.windowStart || '') !== String(cfg.backgroundWindowStart || '') || String(options.windowEnd || '') !== String(cfg.backgroundWindowEnd || ''))
        return h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': mode },
          h('div', { 'data-bd-pet-grid': '' },
            h('section', { 'data-bd-sec': '' }, heading('sliders', '运行参数'),
              h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '使用的模型'), modelField(mode)),
              /* ⭐ 后台「时段」任务（2026-10-28 使用者要求）：填了 start–end，段内就**一直刷**——
               *    一轮接一轮接力到时段结束；DSH 重启 / 提前收工 / 崩溃都会被每分钟的调度钩子
               *    拉起来接着刷（配置是常设指令，不用守着）。留空才退回「刷一轮 X 分钟」。 */
              ...(!session ? [
                h('div', { 'data-bd-row': '' },
                  h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, '从几点刷到几点'),
                    h('input', { 'data-bd-input': '', type: 'time', value: options.windowStart || '', onChange: (e) => updateRun(mode, 'windowStart', e.target.value) })),
                  h('span', { 'data-bd-label': '', style: { padding: '0 2px' } }, '→'),
                  h('label', { 'data-bd-field': '', 'data-bd-grow': '' }, h('span', { 'data-bd-label': '' }, '结束（可跨午夜）'),
                    h('input', { 'data-bd-input': '', type: 'time', value: options.windowEnd || '', onChange: (e) => updateRun(mode, 'windowEnd', e.target.value) }))),
              ] : []),
              windowDirty ? h('div', { 'data-bd-msg': '', 'data-warn': '', 'data-bd-window-draft': '', role: 'status' }, '连续时段有未保存草稿。请先「保存默认设置」让新时段生效；直接开始后台刷仍使用已保存的时段。') : null,
              h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, session ? '最多运行几分钟（0 = 不限时）' : '没填时段时，一轮刷几分钟'),
                h('input', { 'data-bd-input': '', type: 'number', min: session ? 0 : 1, max: session ? 1440 : 180, step: 1,
                  value: options.durationMinutes, onChange: (e) => updateRun(mode, 'durationMinutes', e.target.value) })),
              h('details', { 'data-bd-advanced': '', 'data-bd-run-resources': '' }, h('summary', {}, '资源上限', h('span', { 'data-bd-note': '' }, ' · '
                + (Number(options.tokenBudget) > 0 ? Number(options.tokenBudget).toLocaleString() + ' token' : 'token 不限')
                + (session ? ' · 最多 ' + options.maxRounds + ' 轮' : ' · 软预算'))), h('div', {},
              session ? h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '最多刷多少轮'),
                h('input', { 'data-bd-input': '', type: 'number', min: 1, max: numLim('maxRounds', 1, 1000)[1], step: 1,
                  value: options.maxRounds, onChange: (e) => updateRun(mode, 'maxRounds', e.target.value) })) : null,
              h('label', { 'data-bd-field': '' }, h('span', { 'data-bd-label': '' }, '这趟 token 预算（0 = 不限）'),
                h('input', { 'data-bd-input': '', type: 'number', min: 0, max: 5000000, step: 1000,
                  value: options.tokenBudget, onChange: (e) => updateRun(mode, 'tokenBudget', e.target.value) })))),
              h('div', { 'data-bd-note': '' }, session
                ? '轮数与 token 预算在每轮结束后检查；到达时限后暂停续轮。会话内的新消息按宿主中断规则处理。'
                : (String(options.windowStart || '') && String(options.windowEnd || '')
                  ? `${windowDirty ? '时段草稿（未生效）' : '已保存时段'}：${options.windowStart}–${options.windowEnd}。保存后的时段内会持续接力至结束；重新打开 DSH 后仍按已保存时段调度。手动「停止」后本时段不再自动拉起。token 预算是软目标，不能精确截断。`
                  : '后台时段为空时，按单次运行时长执行；提前结束会在剩余时长内续接。后台 token 预算为软目标，不能按精确用量自动截断。')),
              h('div', { 'data-bd-row': '' },
                h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => saveRun(mode) }, '保存默认设置')),
              h('div', { 'data-bd-note': '' }, '两种方式分别保存。模型、时长与预算用于下一次启动；后台时段保存后生效。运行中任务不受草稿影响。')),
            h('section', { 'data-bd-sec': '', 'data-bd-run-state': mode }, heading('pulse', '运行状态'),
              h('span', { 'data-bd-badge': '', 'data-live': live ? '' : undefined },
                state.label),
              h('div', { 'data-bd-note': '', 'data-bd-run-state-note': '', role: state.warning ? 'alert' : 'status' }, state.note),
              session ? h('div', { 'data-bd-readout': '' },
                h('div', {}, h('b', {}, fy.goal ? (fy.goal.rounds || 0) + ' / ' + (fy.goal.maxRounds || 0) : fy.source === 'manual' ? '手动刷站' : '—'), h('span', {}, '已刷轮数')),
                h('div', {}, h('b', {}, tokens.thisRun === null || tokens.thisRun === undefined || tokens.tokensUnknown ? '未计量' : Number(tokens.thisRun).toLocaleString()), h('span', {}, '本趟 token')),
                h('div', {}, h('b', {}, st.pickedToday ?? 0), h('span', {}, '今日精选'))) : null,
              h('div', { 'data-bd-kv': '' }, '当前模型：' + (session ? fy.modelActive || fy.model || '—' : st.backgroundRun?.model || (live ? '运行中' : '—'))),
              /* ⏳ 时段任务进度（2026-10-28）：跑几小时的活不能只有「运行中」三个字 */
              !session && live && st.backgroundRun && Number(st.backgroundRun.deadlineAt) > 0 && Number(st.backgroundRun.startedAt) > 0 ? (() => {
                const start = Number(st.backgroundRun.startedAt), end = Number(st.backgroundRun.deadlineAt)
                const pct = Math.max(0, Math.min(100, Math.round(((Date.now() - start) / Math.max(1, end - start)) * 100)))
                const isWindow = Boolean(st.backgroundRun.windowEndAt)
                return h('div', {},
                  h('div', { 'data-bd-kv': '' },
                    (isWindow ? '本时段已刷 ' : '本轮已跑 ') + fmtSpanMs(Date.now() - start)
                    + (isWindow ? ' · 还剩 ' + fmtSpanMs(Math.max(0, end - Date.now())) : '')),
                  h('div', { 'data-bd-tok-bar': '', title: '进度 ' + pct + '%' }, h('i', { style: { width: pct + '%' } })))
              })() : null,
              session && fy.source === 'manual' && live ? h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => controlRun('stop') }, '停止手动刷站') : null,
              session && fy.goal ? h('div', { 'data-bd-row': '' },
                live ? h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => controlRun('stop') }, '暂停')
                  : h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => controlRun('resume') }, '继续运行'),
                h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => controlRun('clear') }, '清除任务')) : null,
              !session && live ? h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: async () => {
                setBusy('stop-bg')
                try { const r = await jpost('/pet/stop', {}); if (!r?.ok) throw new Error(r?.error || '没有停下'); say('已停止后台任务。', 'good') }
                catch (e) { say(String(e?.message ?? e), 'warn') } finally { setBusy('') }
              } }, '停止后台任务') : null,
              !session && st.lastRunAt ? h('div', { 'data-bd-note': '' }, '上次运行：' + petFmtTime(st.lastRunAt)) : null,
              (() => {
                const rows = Array.isArray(st.activity) ? st.activity : []
                const last = rows.slice().reverse().find(row => ['call', 'done', 'fail'].includes(row.kind) && row.text)
                return last ? h('div', { 'data-bd-note': '', 'data-bd-last-action': '' }, '最近动作（状态快照）：' + String(last.text).slice(0, 240))
                  : h('div', { 'data-bd-note': '', 'data-bd-last-action': '' }, '状态快照暂无工具动作，执行明细请查看运行日志。')
              })(),
              h('div', { 'data-bd-note': '' }, '执行明细保存在「记录与用量」中。'),
              /* ⏸️ 免跑牌期间如实说（st.bgWindow.holdUntil 由宿主 /status 提供） */
              !session && st.bgWindow && Number(st.bgWindow.holdUntil) > Date.now()
                ? h('div', { 'data-bd-note': '' }, st.bgWindow.holdReason === 'rest' ? '自然休息期间不会接力；休息结束后重新检查时段。' : '暂停期间不自动拉起，手动开始可恢复。')
                : null)))
      }

      /* 🐟 鲸鱼摸鱼模式的派生读数（流水卡和徽章共用） */
      const fyLive = Boolean((st.feiyu || {}).active)

      const scheduleCard = () => h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
        heading('pulse', '定时自动运行'),
        ToggleRow({
          label: '每天按时间自动跑一轮', on: sw('scheduleEnabled'), disabled: Boolean(busy) || !canReadPlatform(st) || criticalDisk(st),
          note: '开启后每天只启动一次后台任务；窗口内重复刷新不会叠加运行。',
          onChange: (v) => patch({ scheduleEnabled: v }, '定时自动运行'),
        }),
        sw('scheduleEnabled') ? h('div', { 'data-bd-sub': '' },
          h('div', { 'data-bd-row': '', 'data-bd-toggle': '' },
            h('div', { 'data-bd-grow': '' },
              h('div', { 'data-bd-label': '' }, '运行范围'),
              h('div', { 'data-bd-note': '' }, scheduleAllDay ? '全天开放，今天第一次检查时启动' : '按下面的本地时间窗口执行，可跨午夜')),
            h(Switch, {
              on: Boolean(scheduleAllDay), disabled: Boolean(busy),
              onChange: (v) => { setScheduleAllDay(v); patch({ scheduleAllDay: v }, '定时运行范围') },
            })),
          !scheduleAllDay ? h('div', { 'data-bd-row' : '' },
            h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '开始时间'),
            h('input', { 'data-bd-input': '', type: 'time', value: scheduleStart || '18:00', onChange: (e) => { setScheduleStart(e.target.value); patchLatest({ scheduleStart: e.target.value }, '定时开始时间') } }),
            h('span', { 'data-bd-label': '' }, '结束时间'),
            h('input', { 'data-bd-input': '', type: 'time', value: scheduleEnd || '09:00', onChange: (e) => { setScheduleEnd(e.target.value); patchLatest({ scheduleEnd: e.target.value }, '定时结束时间') } })) : null,
          h('div', { 'data-bd-row' : '' },
            h('span', { 'data-bd-badge': '', 'data-live': st.schedule && st.schedule.inWindow ? '' : undefined }, st.schedule && st.schedule.inWindow ? '当前在窗口内' : '当前不在窗口内'),
            h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, st.schedule && st.schedule.lastError ? '上次失败：' + st.schedule.lastError : st.schedule && st.schedule.lastStartedAt ? '上次启动：' + petFmtTime(st.schedule.lastStartedAt) : '尚未启动'),
            st.schedule && st.schedule.nextRunAt ? h('span', { 'data-bd-note': '' }, '下次检查：' + petFmtTime(st.schedule.nextRunAt)) : null)) : null)
      const basicCards = [
        () => h('div', { 'data-bd-pet-preferences': '' },
          ToggleRow({
            label: '显示桌宠', on: !(st && st.petShow === false), disabled: Boolean(busy),
            note: st && st.petShow === false
              ? '藏起来了 —— 打开开关，几秒后它就游回来。'
              : '右键打开菜单；左键可拖动，双击按已保存的参数开新会话。',
            onChange: (v) => patch({ petShow: v }, '显示桌宠'),
          }),
          ToggleRow({
            label: '闲聊提示', on: !(st && st.config && st.config.idleChatter === false), disabled: Boolean(busy),
            note: '按已配置频率显示闲聊，频率由陪伴节奏控制。',
            onChange: (v) => patch({ idleChatter: v }, '闲聊泡泡'),
          }), h(PetCompanionSettings, { st, busy, patch, say })),
        () => h('div', { 'data-bd-sec': '', 'data-bd-basic-card': 'character' },
          heading('spark', '角色与陪伴'),
          h('div', { 'data-bd-note': '' }, '选择她陪你冲浪的方式，仅在鲸鱼摸鱼模式中生效。'),
          h('div', { 'data-bd-field': '' },
            h('span', { 'data-bd-label': '' }, '陪伴档位'),
            h('div', { 'data-bd-segments': '', role: 'group', 'aria-label': '陪伴档位' },
              ...[['quiet', '安静陪伴'], ['companion', '一起冲浪'], ['creator', '创作者'], ['steward', '自动管家']].map(([key, label]) => h('button', {
                key, type: 'button', 'aria-pressed': (interactionStyle === null ? 'companion' : interactionStyle) === key,
                disabled: Boolean(busy), onClick: () => setInteractionStyle(key),
              }, label)))),
          h('div', { 'data-bd-note': '' }, ({ quiet: '少打断，多观察；适合把鱼放在旁边一起待着。', companion: '有趣的就拉你一起看，偶尔吐槽，不抢你的注意力。', creator: '主动找反差、细节和能留下来的判断，适合做内容。', steward: '更在意连续性、收尾和下一步，适合让它替你照看日常。' }[(interactionStyle === null ? 'companion' : interactionStyle)])),
          h('div', { 'data-bd-row': '' },
            h('span', { 'data-bd-grow': '' }),
            h('button', { 'data-bd-btn': '', 'data-sm': '', 'data-primary': '', disabled: Boolean(busy), onClick: () => patch({ interactionStyle: interactionStyle || 'companion' }, '陪伴档位') }, '保存档位')),
          h('details', { 'data-bd-advanced': '', 'data-bd-companion-details': '' }, h('summary', {}, '桌宠与提醒', h('span', { 'data-bd-note': '' }, ' · '
            + (cfg.focusMode ? '专注中' : cfg.idleChatter === false ? '闲聊关闭' : ({ rare: '低频闲聊', normal: '标准闲聊', lively: '活泼闲聊' }[cfg.chatterFrequency || 'normal']))
            + (cfg.quietHoursEnabled ? ' · 安静 ' + (cfg.quietHoursStart || '23:00') + '–' + (cfg.quietHoursEnd || '08:00') : ''))), h('div', {}, basicCards[0]()))),
        () => h('div', { 'data-bd-sec': '', 'data-bd-basic-card': 'reports' },
          heading('list', '报告与参考'),
          h('div', { 'data-bd-note': '' }, '只限制留片与报告收录的精选数量，不限制继续浏览或独立互动，也不是每天要完成的数量。'),
          h('div', { 'data-bd-row': '' },
            h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '每日精选上限'),
            h('input', {
              'data-bd-input': '', 'data-bd-num': '', type: 'number', 'aria-label': '每日精选上限',
              min: numLim('perDay', 0, 50)[0], max: numLim('perDay', 0, 50)[1],
              value: perDay === null ? '20' : perDay, onChange: (e) => setPerDay(e.target.value),
            })),
          h('div', { 'data-bd-row': '' },
            h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '报告详细程度'),
            h('select', {
              'data-bd-input': '', 'aria-label': '报告详细程度', style: { width: '140px' },
              value: rl === null ? 'full' : rl, onChange: (e) => setRl(e.target.value),
            },
            h('option', { value: 'full' }, '完整'),
            h('option', { value: 'brief' }, '精简'),
            h('option', { value: 'off' }, '不写'))),
          h('details', { 'data-bd-advanced': '', 'data-bd-reference-details': '' }, h('summary', {}, '参考文件', h('span', { 'data-bd-note': '' }, wsDir ? ' · 已设置' : ' · 未设置')), h('div', {}, h('input', {
            'data-bd-input': '', 'aria-label': '参考文件或目录', placeholder: '参考文件或目录（可选）',
            value: wsDir === null ? '' : wsDir, onChange: (e) => setWsDir(e.target.value),
          }), h('div', { 'data-bd-note': '' }, '为报告提供背景资料，不改变新会话所属工作区。'))),
          h('div', { 'data-bd-row': '' },
            h('button', {
              'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy),
              onClick: () => patch({ perDay: clampField('perDay', perDay, 0, 100), reportLevel: rl || 'full', workspace: String(wsDir || '').trim() }, '报告与参考'),
            }, '保存报告设置'))),
        () => {
          const info = st && st.pace && st.pace.explanation
          const saved = Number(cfg.paceFactor ?? info?.factor ?? 1)
          const draftText = paceFactor === null ? String(saved) : paceFactor
          const draft = Number(draftText)
          const [lo, hi] = numLim('paceFactor', 0.3, 3)
          const valid = String(draftText).trim() !== '' && Number.isFinite(draft) && draft >= lo && draft <= hi
          const changed = valid && draft !== saved
          const presets = info?.presets || { normal: 1, responsive: 0.5, cautious: 1.5 }
          // 规则与基础秒数来自 paceExplain；本地只预览草稿，不另起请求、不改发送账。
          // 🩹 2026-11-14：动态不吃节奏系数（scalesWithFactor=false），预览也不能自己乘 ——
          //    否则「轻快 0.5」把动态显示成 15 分钟，实际闸还是 30 分钟。
          const range = (v, factor) => {
            const f = v.scalesWithFactor === false ? 1 : factor
            return `${Math.round(v.baseMinSec * 1000 * f) / 1000}–${Math.round(v.baseMaxSec * 1000 * f) / 1000} 秒`
          }
          const rules = info ? [
            ['动态间隔', info.notes.moment],
            ['小时上限', info.notes.hour + ' 防止一小时的出手集中在一小会儿。'],
            ['连发刹车', `所有发送合计 ${info.burst.windowSec / 60} 分钟最多 ${info.burst.max} 次；达到 ${info.burst.extraAfterCount} 次还会额外等 ${info.burst.extraWaitSec / 60} 分钟。` + info.notes.burst],
            ['额度停牌', info.notes.quota + ` 再撞按 ${info.quota.parkSec.map((sec) => sec / 60).join(' → ')} 分钟递增，最晚只停到本地下一个 00:05；额度不是手速问题。`],
            ['风控冷却', Object.entries(info.risk.cooldownSecByCode).map(([code, sec]) => `${code}：${sec / 60} 分钟`).join('；') + '。' + info.notes.risk + ' 避免硬试续封。'],
          ] : []
          return h('section', { 'data-bd-sec': '', 'data-bd-pace-editor': '' },
          heading('pulse', '发送节奏'),
            h('div', { 'data-bd-note': '' }, `已保存 ${saved} 倍。预设只填草稿，按「保存节奏」才生效；不会自动改掉原设置。`),
            h('div', { 'data-bd-row': '', 'aria-label': '节奏快捷预设' },
              ...[['normal', '标准'], ['responsive', '轻快'], ['cautious', '谨慎']].map(([key, label]) => h('button', {
                key, 'data-bd-btn': '', 'data-sm': '', 'data-bd-pace-preset': key,
                'aria-pressed': valid && draft === presets[key], disabled: Boolean(busy),
                onClick: () => setPaceFactor(String(presets[key])),
              }, `${label} ${presets[key]}`))),
            h('div', { 'data-bd-row': '' },
              h('label', { 'data-bd-label': '', 'data-bd-grow': '', htmlFor: 'bd-pace-factor' }, `自定倍数（${lo}–${hi}；越小间隔越短）`),
              h('input', {
                id: 'bd-pace-factor', 'aria-label': '节奏倍数', 'aria-invalid': !valid || undefined,
                'data-bd-input': '', 'data-bd-num': '', type: 'number', step: 'any', min: lo, max: hi,
                value: draftText, onChange: (e) => setPaceFactor(e.target.value),
              })),
            !valid ? h('div', { 'data-bd-msg': '', 'data-warn': '' }, `请填 ${lo}–${hi} 之间的数字；空白或越界草稿不会保存。`) : null,
            h('div', { 'data-bd-note': '' }, info?.notes.interval || '保存只影响下一次成功发送后新钉下的间隔与随机抖动；已钉下的等待不会重算。'),
            info ? h('div', { 'data-bd-sub': '', 'data-bd-pace-preview': '' },
              h('div', { 'data-bd-h': '' }, changed ? '间隔草稿与当前小时额度（不是当前倒计时）' : '当前间隔与小时额度（不是当前倒计时）'),
              ...Object.entries(info.kinds).map(([key, v]) => h('div', { key, 'data-bd-note': '', 'data-bd-pace-range': key },
                h('b', {}, v.label),
                `：基础 ${range(v, 1)} · 已保存 ${range(v, saved)}`,
                changed ? ` · 草稿 ${range(v, draft)}` : '',
                ` · 当前本地额度 ${v.hourCap} 条/滚动小时`)),
              h('div', { 'data-bd-note': '' }, '小时额度按后端当前策略显示，不随间隔倍数改变；草稿只预览间隔，实际等待见发送状态。'))
              : h('div', { 'data-bd-note': '' }, '节奏说明尚未就绪；不会猜基础范围，完整重启 DSH 后重试。'),
            h('div', { 'data-bd-row': '' },
              h('button', {
                'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy) || !valid,
                onClick: () => valid && patch({ paceFactor: draft }, '出手节奏'),
              }, '保存节奏')),
            info ? h('details', {}, h('summary', { 'data-bd-label': '' }, '保留的刹车：小时 / 连发 / 额度 / 风控'),
              h('div', { 'data-bd-sub': '' }, ...rules.map(([label, note]) => h('div', { key: label, 'data-bd-note': '' }, h('b', {}, label + '：'), note)))) : null,
            h('div', { 'data-bd-note': '' }, info?.notes.safety || '预设是本地节奏偏好，不是 B站 承诺的安全频率；不会缩短小时、连发、额度或风控闸。'))
        },

        /* ── 📡 它刚才在干嘛（2026-10-27 从旧设置页搬进来）：实时流水是桌宠化时唯一没跟进弹窗的
         *    主力功能，这里补上。2.5 秒增量轮询 + 「正在想」呼吸条（模型读字幕的几十秒里流水
         *    静止，靠它撑住"没卡死"这口气）。 */
        () => h('section', { 'data-bd-sec': '', 'data-bd-span': '2' },
          h('div', { 'data-bd-row': '' },
            h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, icon('pulse'), h('b', {}, '它刚才在干嘛'),
              h('span', { 'data-bd-badge': '', 'data-live': fyLive ? '' : undefined }, fyLive ? '在刷' : '没在刷')),
            h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: onClearAct, disabled: Boolean(busy) }, '清屏')),
          /* ⚠️ P3-37：接口不存在时轮询已停，把话说清楚（文案对照图库页的 404 提示） */
          actRouteMissing ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'status', 'data-bd-act-missing': '' }, '活动接口不存在——可能宿主版本较旧，重启 DSH 后重试。') : null,
          fyLive && actLive && actLive.thinking
            ? h('div', { 'data-bd-thinking': '' },
              h('i', { 'data-bd-dot': '' }),
              h('span', { 'data-bd-grow': '' }, actLive.round
                ? `第 ${actLive.round}${actLive.maxRounds ? '/' + actLive.maxRounds : ''} 轮 · 模型处理中`
                : '模型处理中'),
              actLive.since
                ? h('time', {}, '已跑 ' + fmtSpanMs(actLive.since))
                : null)
            : null,
          h('div', { 'data-bd-act': '' },
            acts.length === 0
              ? h('div', { 'data-bd-empty': '' }, '暂无活动记录。')
              : acts.map((a) => h('div', { 'data-bd-actline': '', 'data-kind': a.kind || 'info', key: a.id || a.seq },
                h('time', {}, petFmtTime(a.t)),
                h('span', {}, a.text),
                a.kind === 'call' ? h('em', { 'data-bd-running': '' }, '进行中') : null))),
          h('div', { 'data-bd-note': '' }, '活动列表显示最近的工具调用与执行结果。'))
      ]
      const pageHead = (title, note) => h('div', { 'data-bd-pghead': '' }, h('div', {}, h('b', {}, title), h('p', {}, note)))
      const todayPage = () => {
        const cfgNow = st?.config || {}
        const fyNow = st?.feiyu || {}
        const bgNow = st?.backgroundRun || {}
        const learning = st?.learn || {}
        const soul = st?.soul || {}
        const activityRows = (Array.isArray(st?.activity) ? st.activity : []).filter(Boolean)
        const latest = activityRows[activityRows.length - 1]
        const active = Boolean(fyNow.active || st?.bgBusy)
        const modeLabel = fyNow.active ? '会话运行中' : st?.bgBusy ? (bgNow.task === 'learn-review' ? '学习审核中' : '后台运行中') : '空闲'
        const modeTone = active ? 'live' : undefined
        const publicAllowed = cfgNow.dmMode !== 'only'
        const sent = [cfgNow.autoComment && publicAllowed, cfgNow.replyToComments && publicAllowed, cfgNow.autoReplyDm, cfgNow.autoMoment,
          cfgNow.dmMode !== 'off' && Number(cfgNow.dmUid) > 0].filter(Boolean).length
        const trustLabel = !canPublish(st) ? '对外发送关闭' : cfgNow.sendReview ? '发送前预览' : sent === 0 ? '只观察' : '按通道授权'
        const next = Number(st?.sendReview?.unknown) > 0
          ? { label: '核对待确认的发送', note: '请先在官方客户端核对结果，避免重复发送。', tab: 'unknown' }
          : !canReadPlatform(st) ? { label: '当前使用本地共读', note: '平台读取未开放，可在运行页查看本地材料。', tab: 'run' }
          : !st?.venvReady
          ? { label: '主依赖未安装', note: '视频读取依赖 Python 环境与 B站工具链。', tab: 'other' }
          : !st?.loggedIn
            ? { label: 'B站未登录', note: '登录凭证仅保存在本机。', tab: 'other' }
            : active
              ? { label: '任务运行中', note: '活动与运行事件已记录。', tab: 'logs' }
            : Number(st?.sendReview?.unknown) > 0
              ? { label: '核对待确认的发送', note: `${st.sendReview.unknown} 条发送结果不确定，请先去 B站核对，避免重复发送。`, tab: 'speech' }
            : Number(st?.sendReview?.pending) > 0
              ? { label: '待审核发送内容', note: `${st.sendReview.pending} 条内容待审。审批按单条内容执行。`, tab: 'speech' }
            : st?.attention?.reasons?.length
              ? { label: '待处理事项', note: String(st.attention.reasons[0]), tab: String(st.attention.reasons[0]).includes('学习') ? 'learning' : 'speech' }
              : !st?.ranToday && !st?.lastRunAt
                ? { label: '尚无运行记录', note: '运行参数与启动入口位于「运行方式」。', tab: 'run' }
                : learning.pending > 0
                  ? { label: '待审核学习记录', note: `${learning.pending} 条经验待审。`, tab: 'learning' }
                  : { label: '无待处理事项', note: '当前配置与运行记录均可查看。', tab: 'basic' }
        const recentText = latest ? String(latest.text || latest.summary || '').replace(/\s+/g, ' ').trim() : ''
        const summary = active
          ? `任务正在运行。${recentText ? '最近动静：' + recentText.slice(0, 80) : '还没有收到新的活动记录，可打开日志查看。'}`
          : st?.lastRunAt
            ? `最近运行：${petFmtTime(st.lastRunAt)}。今日精选 ${Number(st.pickedToday) || 0} 条。`
            : '暂无今日运行记录。'
        const soulTotal = Array.isArray(soul.filled) ? soul.filled.length : 0
        return h('div', { 'data-bd-today': '' },
          h('section', { 'data-bd-today-hero': '' },
            h('div', { 'data-bd-today-hero-copy': '' },
              h('span', { 'data-bd-eyebrow': '' }, 'DEEP MOYU · DAILY DESK'),
              h('h1', {}, '运行概览'),
              h('p', {}, summary),
              h('div', { 'data-bd-row': '' },
                h('span', { 'data-bd-badge': '', 'data-live': modeTone }, modeLabel),
                h('span', { 'data-bd-note': '' }, '陪伴档位：' + ({ quiet: '安静陪伴', companion: '一起冲浪', creator: '创作者', steward: '自动管家' }[cfgNow.interactionStyle] || '一起冲浪')),
            )),
            h('div', { 'data-bd-today-fish': '', 'aria-hidden': true }, h('img', { src: PET_IMG_URL, alt: '', draggable: false }))),
          h('div', { 'data-bd-today-grid': '' },
            h('section', { 'data-bd-today-card': '', 'data-bd-today-status': '' },
              h('div', { 'data-bd-h': '' }, icon('pulse'), h('b', {}, '今日运行统计')),
              h('div', { 'data-bd-kpi': '' },
                h('div', {}, h('b', {}, String(st?.ranToday ?? 0)), h('span', {}, '今日轮次')),
                h('div', {}, h('b', {}, String(st?.pickedToday ?? 0)), h('span', {}, '今日精选')),
                h('div', {}, h('b', {}, st?.tokensToday === null || st?.tokensToday === undefined ? '—' : Number(st.tokensToday).toLocaleString()), h('span', {}, '今日 token'))),
              h('div', { 'data-bd-today-current': '' }, latest ? h('span', {}, recentText || '刚刚有一条新动静') : h('span', {}, '还没有新的活动记录')),
              h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setTab(active ? 'logs' : 'run') }, active ? '打开实时流水' : '安排一轮冲浪')),
            h('section', { 'data-bd-today-card': '', 'data-bd-today-next': '' },
              h('div', { 'data-bd-h': '' }, icon('spark'), h('b', {}, '相关事项')),
              h('strong', {}, next.label), h('div', { 'data-bd-note': '' }, next.note),
              h('button', { 'data-bd-btn': '', 'data-primary': '', onClick: () => {
                if (next.tab === 'basic') modalRef.current?.querySelector('[data-bd-basic-grid]')?.scrollIntoView?.({ block: 'start', behavior: cfgNow.petReducedMotion ? 'auto' : 'smooth' })
                else if (next.tab === 'unknown') openReview()
                else setTab(next.tab)
              } }, '查看详情')),
            h('section', { 'data-bd-today-card': '' },
              h('div', { 'data-bd-h': '' }, icon('key'), h('b', {}, '发送安全档位')),
              h('div', { 'data-bd-today-trust': '' }, h('strong', {}, trustLabel), h('span', {}, !canPublish(st) ? '原有偏好不能授予平台权限' : sent ? `已授权 ${sent} 个投递通道` : '自动投递开关保持关闭')),
              st?.sendReview ? h('div', { 'data-bd-note': '' }, st.sendReview.ok === false ? '预览队列暂时读不到，请到互动与投递页重试。' : `${Number(st.sendReview.pending) || 0} 条待审 · ${Number(st.sendReview.unknown) || 0} 条结果待核对`) : null,
              h('div', { 'data-bd-note': '' }, '节奏、判重、冷却和额度闸始终生效。需要改变权限时，去互动与投递页逐项确认。'),
              h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setTab('speech') }, '检查投递权限')),
            h('section', { 'data-bd-today-card': '' },
              h('div', { 'data-bd-h': '' }, icon('spark'), h('b', {}, '记忆统计')),
              h('div', { 'data-bd-kpi': '' },
                h('div', {}, h('b', {}, String(learning.approved || 0)), h('span', {}, '已批准经验')),
                h('div', {}, h('b', {}, String(learning.pending || 0)), h('span', {}, '待审经验')),
                h('div', {}, h('b', {}, String(soulTotal)), h('span', {}, '有内容的心情节'))),
              h('div', { 'data-bd-note': '' }, soul.empty ? '暂无角色记忆。' : (soul.updatedAt ? '最近更新：' + petFmtTime(soul.updatedAt) : '角色记忆已读取。')),
              h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setTab('learning') }, '打开记忆中心')),
          h('section', { 'data-bd-today-card': '', 'data-bd-today-wide': '' },
            h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, icon('list'), h('b', {}, '今天的节奏')),
              h('span', { 'data-bd-badge': '', 'data-live': active ? '' : undefined }, active ? '进行中' : st?.schedule?.inWindow ? '定时窗口内' : '未运行')),
            h('div', { 'data-bd-timeline': '' },
              h('div', { 'data-bd-timeline-item': '', 'data-on': st?.loggedIn ? '' : undefined }, h('i', {}), h('span', {}, st?.loggedIn ? '账号已连接' : '等待登录')),
              h('div', { 'data-bd-timeline-item': '', 'data-on': st?.ranToday || st?.lastRunAt ? '' : undefined }, h('i', {}), h('span', {}, st?.ranToday || st?.lastRunAt ? `今天已留下 ${st?.ranToday || 0} 轮记录` : '还没有今天的冲浪记录')),
              h('div', { 'data-bd-timeline-item': '', 'data-on': active ? '' : undefined }, h('i', {}), h('span', {}, active ? '任务执行中' : '当前未运行')))))
        )
      }
      const basicPage = () => {
        /* 🧭 新手三步（2026-10-28）：齐了这张卡自己消失 —— 不用任何人去关它 */
        const steps = [
          { done: Boolean(st && st.venvReady), label: '安装主依赖（Python 环境）', view: 'other' },
          { done: Boolean(st && st.loggedIn), label: '扫码登录 B站', view: 'other' },
          { done: Boolean(Number(st && st.ranToday) || (st && st.lastRunAt)), label: '首次运行', view: 'run' },
        ]
        const todo = canReadPlatform(st) ? steps.filter((s) => !s.done) : []
        return h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'basic' },
          pageHead('偏好与桌宠', '角色偏好、桌宠显示与报告设置。'),
          todo.length ? h('section', { 'data-bd-sec': '', 'data-bd-onboard': '' },
            h('div', { 'data-bd-h': '' }, icon('spark'), h('b', {}, '初始化状态')),
            ...steps.map((s) => h('div', { 'data-bd-row': '', key: s.label },
              h('span', { 'data-bd-badge': '', 'data-live': s.done ? '' : undefined }, s.done ? '✓ 已完成' : '待办'),
              h('span', { 'data-bd-grow': '', style: { fontWeight: s.done ? 400 : 600 } }, s.label),
              s.done ? null : h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setTab(s.view) }, '配置')))) : null,
          h('div', { 'data-bd-pet-grid': '', 'data-bd-basic-grid': '' }, h(PetBrowseSettings, { st, busy, patch, say }), basicCards[1](), basicCards[2]()))
      }
      const personaCard = () => {
        const draft = String(persona === null ? cfg.persona || '' : persona)
        const saved = String(cfg.persona || '').trim()
        const changed = draft.trim() !== saved
        return h('section', { 'data-bd-sec': '', 'data-bd-persona-card': '' },
          h('div', { 'data-bd-row': '' }, heading('spark', '全局人格'),
            h('span', { 'data-bd-badge': '' }, saved ? '自定义人格' : '内置默认')),
          h('div', { 'data-bd-note': '' }, '覆盖鲸鱼摸鱼模式的聊天及所有 AI 发言，包括会话与后台刷站、评论与回复、动态和私信。普通会话不受影响；桌宠的本地状态通知使用固定文案。'),
          h('div', { 'data-bd-note': '' }, '填写后以你的全局人格为准；留空使用内置默认：活泼可爱，像群友一样接梗、善意嘴硬，严肃问题认真回答。评论和动态用自己的话，不照搬原句或写成引用解说。'),
          h('textarea', { 'data-bd-input': '', rows: 8, maxLength: 4000, 'aria-label': '大肥鱼的全局人格', value: draft,
            placeholder: '留空使用内置默认。可以完整描述性格、相处方式与表达偏好，不必提供固定台词。',
            style: { minHeight: '168px', resize: 'vertical' }, onChange: e => setPersona(e.target.value) }),
          h('div', { 'data-bd-row': '' },
            h('span', { 'data-bd-note': '', 'data-bd-grow': '', 'data-bd-persona-status': '', role: 'status' },
              changed ? '有未保存修改 · ' + draft.length + '/4000 字' : saved ? '已保存自定义人格 · 后续表达使用此设定' : '当前使用内置默认人格'),
            h('button', { 'data-bd-btn': '', 'data-primary': '', disabled: Boolean(busy) || !changed,
              onClick: async () => {
                const value = draft.trim()
                if (await patch({ persona: value }, '全局人格')) setPersona(current => current === draft ? value : current)
              } }, '保存全局人格')))
      }
      const speechPage = () => h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'speech' },
        pageHead('互动与投递', '各项独立开启。首次使用建议先打开「发送前审核」，并按平台要求标明 AI 身份与生成内容。'),
        personaCard(),
        !canPublish(st) ? h('div', { 'data-bd-msg': '', role: 'status' }, '平台发送已关闭。下方旧开关仅供查看，不能授予发布许可。请明示 AI 账号身份，并在官方发布流程按要求声明生成内容。') : null,
        h(PetSendReviewPanel, { st, patch, busy, say, focusUnknown: reviewFocus }),
        !canPublish(st) ? h('details', { 'data-bd-archive': '' },
          h('summary', {}, '查看旧版投递偏好 · 仅供核对'),
          h('section', { 'data-bd-sec': '' }, ...[['autoComment','自动评论'], ['replyToComments','回复评论'], ['autoMoment','动态'], ['autoReplyDm','私信回复'], ['stickerAutoSend','配图']].map(([key, name]) => h('div', { key, 'data-bd-kv': '' }, name + ' · 旧设置' + (cfg[key] === true ? '已开启' : '已关闭') + ' · 当前不生效'))))
        : h('div', { 'data-bd-pet-grid': '' },
          h('section', { 'data-bd-sec': '' }, heading('spark', '公开发言'),
          cfg.dmMode === 'only' ? h('div', { 'data-bd-msg': '', 'data-warn': '' }, '当前为「仅私信」。要允许公开评论、回复或动态，请先更改并保存投递方式。') : null,
          ToggleRow({
            label: '自动发布动态', on: sw('autoMoment'), disabled: Boolean(busy),
            note: '允许根据当前内容发布 B站动态。默认关闭，是否发布由角色自主判断。',
            onChange: (v) => patch({ autoMoment: v }, '自动发布动态'),
          }),
          sw('autoMoment') ? h('div', { 'data-bd-sub': '' },
            h('div', { 'data-bd-row': '' },
              h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '口吻'),
              h('select', {
                'data-bd-input': '', 'data-bd-num': '', 'aria-label': '动态口吻', style: { width: '104px' },
                value: momentStyle === null ? '随心情' : momentStyle, onChange: (e) => setMomentStyle(e.target.value),
              },
              ['随心情', '感想', '吐槽', '安利', '冷知识'].map((s) => h('option', { key: s, value: s }, s)))),
            h('div', { 'data-bd-row': '' },
              h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '每天上限'),
              h('input', {
                'data-bd-input': '', 'data-bd-num': '', 'aria-label': '每日动态上限', type: 'number',
                min: numLim('momentPerDay', 0, 50)[0], max: numLim('momentPerDay', 0, 50)[1],
                value: momentPerDay === null ? '3' : momentPerDay, onChange: (e) => setMomentPerDay(e.target.value),
              })),
            h('div', { 'data-bd-note': '' }, '每日发布上限不代表任务量。0 表示不发布，最大 50；无合适内容时可不发布。')) : null,
          ToggleRow({
            label: '自动评论视频', on: sw('autoComment'), disabled: Boolean(busy),
            note: '读取视频后，根据内容判断是否评论。评论遵循角色设定，不要求 @ 用户。',
            onChange: (v) => patch({ autoComment: v }, '自动评论'),
          }),
          sw('autoComment') ? h('div', { 'data-bd-sub': '' },
            h('div', { 'data-bd-note': '' }, '无固定每日条数上限；是否评论由角色自主判断。同一个视频只评论一次，发送受节奏、冷却和判重限制。'),
            cfg.dmMode === 'only' ? h('div', { 'data-bd-msg': '', 'data-warn': '' },
              '当前选择「仅私信」，公开评论已停用；自动评论开关保持开启但不执行。') : null) : null,
          ToggleRow({
            label: '自动回复评论', on: sw('replyToComments'), disabled: Boolean(busy),
            note: '仅处理有明确交流意愿的近期消息，缺少上下文或发送受限时保留原因。',
            onChange: (v) => patch({ replyToComments: v }, '自动回复评论'),
          }),
          sw('replyToComments') ? h('div', { 'data-bd-sub': '' },
            h('div', { 'data-bd-note': '' }, '无固定条数上限；符合授权的评论逐条回复。同一条评论只回复一次，避免对同一对象连续重复回复。')) : null,
            h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => patch({ momentStyle: momentStyle || '随心情', momentPerDay: clampField('momentPerDay', momentPerDay, 0, 50) }, '动态设置') }, '保存动态设置')),
          h('section', { 'data-bd-sec': '' }, heading('key', '私信与投递'),
          dmMode !== null && (dmMode !== cfg.dmMode || String(dmUid || '').trim() !== String(cfg.dmUid || ''))
            ? h('div', { 'data-bd-msg': '', role: 'status' }, '投递方式或收件人尚未保存，当前仍按已保存的设置执行。') : null,
          ToggleRow({
            label: '私信投递', on: dmMode !== 'off' && dmMode !== null, disabled: Boolean(busy),
            note: '将精选结果发送到指定 UID，可选择仅私信或同时投递。',
            onChange: (v) => setDmMode(v ? 'both' : 'off'),
          }),
          dmMode !== 'off' && dmMode !== null ? h('div', { 'data-bd-sub': '' },
            h('div', { 'data-bd-row': '' },
              h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '收件人 UID'),
              h('input', {
                'data-bd-input': '', 'aria-label': '收件人 UID', type: 'text', inputMode: 'numeric', pattern: '[0-9]*', style: { width: '150px' }, placeholder: '数字 UID',
                value: dmUid === null ? '' : dmUid, onChange: (e) => setDmUid(e.target.value),
              })),
            h('div', { 'data-bd-row': '' },
              h('span', { 'data-bd-label': '', 'data-bd-grow': '' }, '方式'),
              h('select', {
                'data-bd-input': '', 'aria-label': '投递方式', style: { width: '150px' },
                value: dmMode || 'off', onChange: (e) => setDmMode(e.target.value),
              },
              h('option', { value: 'off' }, '仅评论区'),
              h('option', { value: 'only' }, '仅私信'),
              h('option', { value: 'both' }, '评论区与私信')))) : null,
          h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => patch({ dmMode: dmMode || 'off', dmUid: String(dmUid || '').trim() }, '私信投递设置') }, '保存投递设置'),
          cfg.dmMode !== 'off' && !Number(cfg.dmUid) ? h('div', { 'data-bd-note': '', role: 'status' }, '请补全有效的收件人 UID，保存后才能投递。') : null,
          /* 自动回复私信：跟「私信投递」是两件事（那是往外发成果，这是回别人发来的） */
          ToggleRow({
            label: '自动回复私信', on: sw('autoReplyDm'), disabled: Boolean(busy),
            note: '新私信进入待办后逐条回复；消息缺少必要上下文或发送受限时保留具体原因。',
            onChange: (v) => patch({ autoReplyDm: v }, '自动回复私信'),
          }),
          sw('autoReplyDm') ? h('div', { 'data-bd-sub': '' },
            h('div', { 'data-bd-note': '' },
              `无固定每日条数上限；同一条私信只回复一次，${DM_STALE_DAYS > 0 ? `仅处理 ${DM_STALE_DAYS} 天内的消息。` : '默认不按天数限制旧消息。'}`),
            h('div', { 'data-bd-row': '' },
              h('div', { 'data-bd-grow': '' },
                h('div', { 'data-bd-label': '' }, '仅回复已关注的用户'),
                h('div', { 'data-bd-note': '' }, '开启后仅回复账号已关注的用户。关闭后，陌生人的新来信也可以进入待办。')),
              h(Switch, {
                on: Boolean(sw('dmReplyFollowedOnly')), label: '仅回复已关注的用户', disabled: Boolean(busy),
                onChange: (v) => patch({ dmReplyFollowedOnly: v }, '仅回复已关注的用户'),
              }))) : null,
          (sw('autoReplyDm') || sw('replyToComments')) && (st?.health?.paused || cfg.inboxAutoReply === false) ? h('div', { 'data-bd-note': '', role: 'status' },
            st?.health?.paused ? '独立收件已暂停，可在「运行方式」恢复独立任务。' : '独立收件已关闭，可在「运行方式」开启自动处理收件待办。') : null),
          basicCards[3](), h('section', { 'data-bd-sec': '' }, heading('pulse', '发送状态'), (() => {
            const pc = st && st.pace
            if (!pc || pc.ok === false) return h('div', { 'data-bd-note': '' }, '发送节奏读取失败。可重启 DSH 后重新加载。')
            const cd = pc.cooldown
            const qt = pc.quota
            const ks = pc.explanation?.kinds || pc.kinds || {}
            const visible = cfg.dmMode !== 'only'
            const permission = { comment: visible && sw('autoComment'), reply: visible && sw('replyToComments'),
              opusReply: visible && sw('replyToComments'), moment: visible && sw('autoMoment') && Number(cfg.momentPerDay) > 0,
              dm: sw('autoReplyDm') || (['both','only'].includes(cfg.dmMode) && Number(cfg.dmUid) > 0) }
            const channelName = (k, v) => k === 'dm' && !sw('autoReplyDm') && permission.dm ? '成果私信' : v.label || k
            const allowed = Object.entries(ks).filter(([k]) => permission[k])
            const ready = allowed.filter(([, v]) => !cd && Number(v.waitSec) <= 0).map(([k, v]) => channelName(k, v))
            /* 当前可发送时间只取后端账本；草稿预览不能把已钉下的等待重算。 */
            const waits = allowed.map(([, v]) => Number(v.waitSec) || 0).filter((sec) => sec > 0)
            const firstWait = waits.length ? Math.min(...waits) : 0
            const summary = cd
              ? `风控冷却中，预计 ${Math.ceil((Number(cd.waitSec) || 0) / 60)} 分钟后可重新评估发送。`
              : !Object.values(permission).some(Boolean) ? '尚未开启发送通道。'
              : qt && Object.keys(qt).length
                ? '视频评论额度暂满，其他通道按各自限制独立判断。'
                : ready.length > 0 && ready.length === allowed.length
                  ? '已开启的通道均满足节奏条件，发送时还会检查账号与内容。'
                  : ready.length
                    ? '部分通道满足发送条件，其余通道的等待时间见下方。'
                    : firstWait > 0
                      ? `预计最早 ${Math.ceil(firstWait / 60)} 分钟后有通道可用，具体限制按通道执行。`
                      : '正在读取发送状态。'
            const qRow = qt && Object.keys(qt).length
              ? (() => {
                const q = Object.values(qt)[0] || {}
                const m = Math.max(1, Math.ceil((Number(q.waitSec) || 0) / 60))
                const strike = Number(q.strikes) || 1
                return h('div', { 'data-bd-msg': '', 'data-warn': '' },
                  `视频评论额度已满（12014），本次暂停 ${m} 分钟后允许重新评估`
                  + `（第 ${strike} 次触发，连续触发的暂停时长为 45 分 → 90 分 → 180 分）。`
                  + '该额度仅限制视频评论及其回复；私信、动态评论回复和动态发布不受此项额度影响。')
              })()
              : null
            const rows = Object.entries(ks).map(([k, v]) => {
              const wait = Number(v.waitSec) || 0
              const reason = { cooldown: '风控冷却', quota: '视频评论额度限制', burst: '连续发送限制', hour: '滚动小时上限', gap: '已保存的发送间隔' }[v.blockedBy]
              return h('div', { 'data-bd-kv': '', 'data-bd-pace-current': k, key: k },
                `${channelName(k, v)}：${wait > 0 ? '需等待 ' + (wait >= 90 ? Math.ceil(wait / 60) + ' 分钟' : wait + ' 秒') : !permission[k] ? '权限未开启' : cfg.sendReview ? '需逐条审核' : '节奏允许'}`
                + (wait > 0 && reason ? `（${reason}）` : '')
                + ` · 滚动小时已用 ${v.usedThisHour || 0}/${v.hourCap} 条`)
            })
            const burst = pc.burst || {}
            return h('div', { 'data-bd-sub': '' },
              h('div', { 'data-bd-msg': '', 'data-good': !cd && !(qt && Object.keys(qt).length) ? '' : undefined }, summary),
              cd ? h('div', { 'data-bd-msg': '', 'data-warn': '' },
                `风控冷却：${cd.why || '触发平台风控'}`
                + `（${cd.code || '?'}），剩余约 ${Math.ceil((Number(cd.waitSec) || 0) / 60)} 分钟。`
                + '冷却期间暂停发送，不进行试探性重试。') : null,
              qRow,
              h('div', { 'data-bd-msg': '', 'data-good': '' },
                `已授权且节奏允许：${ready.join('、') || '暂无'}`),
              ...rows,
              h('div', { 'data-bd-note': '' },
                `连续发送限制：每 ${burst.windowMin || 10} 分钟，各通道合计最多 ${burst.max || 10} 次（已使用 ${burst.used || 0} 次）。`
                + '此限制按账号合并计算。发送结果未知时应先核对，不重复发送。'))
          })(),
            h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: async () => {
              setBusy('verify'); try { const r = await jpost('/verify', {}); if (!r?.ok) throw new Error(r?.error || '复核失败'); const rows = Array.isArray(r.checked) ? r.checked : []; say(rows.length ? '复核 ' + rows.length + ' 条，公开可见 ' + rows.filter(x => x.visible === true).length + ' 条。' : r.text || '没有需要复核的发言', 'good') } catch (e) { say(String(e?.message ?? e), 'warn') } finally { setBusy('') }
            } }, '复核发言'))))
      const weeklyRecoveryCard = ({ showReview = true, showRecovery = true } = {}) => {
        const retro = st?.retrospective || {}
        const days = Array.isArray(retro.days) ? retro.days : []
        const totals = retro.totals || {}
        const themes = Array.isArray(retro.themes) ? retro.themes : []
        const changes = retro.changes || {}
        const recovery = st?.recovery || {}
        const rows = Array.isArray(recovery.rows) ? recovery.rows : []
        const maxPicks = Math.max(1, ...days.map((row) => row.picks == null ? 0 : Number(row.picks) || 0))
        const changeGroups = changes.available
          ? [['新增', changes.new], ['延续', changes.continued], ['减少', changes.decreased]].map(([label, items]) => h('div', { key: label, 'data-bd-week-change-row': '' },
            h('b', {}, label),
            h('div', { 'data-bd-week-change-chips': '' }, ...(Array.isArray(items) && items.length ? items : [{ clue: '无', current: 0, previous: 0, sources: [] }]).map((item) => h('span', {
              key: item.clue, title: (item.sources || []).map((source) => `${source.day} ${source.bvid} ${source.title}`).join('\n'),
            }, item.clue === '无' ? '无' : `${item.clue} ${item.previous}→${item.current}`)))))
          : [h('div', { key: 'unavailable', 'data-bd-note': '' }, '两个 7 天窗口没有同时具备日报证据，暂不生成变化判断。')]
        return h('section', { 'data-bd-week-recovery': '', 'aria-label': '七天回顾与任务恢复' },
          showReview ? h('div', { 'data-bd-week-card': '' },
            h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, icon('list'), h('b', {}, '最近 7 天')), h('span', { 'data-bd-badge': '' }, `${Number(totals.activeDays) || 0}/7 天有记录`)),
            h('div', { 'data-bd-kpi': '' },
              h('div', {}, h('b', {}, Number(totals.reportDays) > 0 ? String(Number(totals.picks) || 0) : '—'), h('span', {}, '精选')),
              h('div', {}, h('b', {}, String(Number(totals.runs) || 0)), h('span', {}, '已记任务')),
              h('div', {}, h('b', {}, Number(totals.tokenDays) > 0 ? Number(totals.tokens || 0).toLocaleString() : '—'), h('span', {}, 'token'))),
            days.length ? h('div', { 'data-bd-week-days': '', 'aria-label': '七天精选数量' }, ...days.map((row) => h('div', { key: row.day, 'data-bd-week-day': '', 'data-on': row.report || (row.tokens ?? 0) > 0 || row.runs ? '' : undefined, 'data-missing': row.picks == null ? '' : undefined, title: `${row.day} · 精选 ${row.picks == null ? '无日报记录' : row.picks} · 任务 ${row.runs || 0} · token ${row.tokenKnown ? row.tokens : '无计量记录'}` },
              h('b', {}, row.picks == null ? '—' : String(row.picks)), h('i', { style: { height: row.picks == null ? '8px' : Math.max(4, Math.round((Number(row.picks) || 0) / maxPicks * 42)) + 'px' } }), h('span', {}, String(row.day || '').slice(5))))) : h('div', { 'data-bd-note': '' }, '还没有七天记录。'),
            themes.length ? h('div', { 'data-bd-week-themes': '' }, ...themes.map((theme) => h('span', { key: theme.title, title: `${theme.title} · ${(theme.sources || []).map((source) => source.day + ' ' + source.bvid).join('、')}` }, theme.title + (theme.count > 1 ? ` ×${theme.count}` : '')))) : h('div', { 'data-bd-note': '' }, retro.note || '有日报后，这里会按真实精选标题显示最近主题。'),
            h('div', { 'data-bd-week-change': '' },
              h('div', { 'data-bd-row': '' }, h('b', { 'data-bd-grow': '' }, '主题变化'), h('span', { 'data-bd-note': '' }, `${changes.label || '标题线索 / 非兴趣结论'} · 本周日报 ${Number(changes.coverage?.currentReportDays) || 0} 天 / 上周 ${Number(changes.coverage?.previousReportDays) || 0} 天`)),
              ...changeGroups),
            h('div', { 'data-bd-note': '' }, '数据来自本地日报、当前任务账及 token 日账；不含已轮转任务。')) : null,
          showRecovery ? h('div', { 'data-bd-recovery-card': '' },
            h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, icon('pulse'), h('b', {}, '恢复中心')), recovery.needsAction ? h('span', { 'data-bd-badge': '', 'data-warn': '' }, '需要处理') : h('span', { 'data-bd-badge': '', 'data-live': '' }, '状态清楚')),
            h('div', { 'data-bd-recovery-list': '' }, ...(rows.length ? rows : [{ id: 'loading', state: 'scheduled', label: '正在读取任务状态', detail: '稍后自动刷新', action: 'run', actionLabel: '查看运行方式' }]).map((row) => h('div', { key: row.id, 'data-bd-recovery-row': '', 'data-state': row.state || '' },
              h('i', {}), h('div', { 'data-bd-recovery-copy': '' }, h('strong', {}, row.label || '任务状态'), h('span', {}, row.detail || '')),
              h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => {
                if (row.action === 'background') { setRunMode('background'); setTab('run'); return }
                setTab(row.action === 'video' ? 'video' : row.action === 'logs' ? 'logs' : 'run')
              } }, row.actionLabel || '查看')))),
            h('div', { 'data-bd-note': '' }, '运行状态由宿主确认。视频仅在音视频校验通过后标记完成。')) : null)
      }
      const runPlan = () => {
        const c = cfg || {}
        const f = st?.feiyu || {}
        const bg = st?.backgroundRun || {}
        const sessionOn = Boolean(f.active)
        const backgroundOn = Boolean(st?.bgBusy || bg.continuationPending)
        const windowOn = Boolean(st?.bgWindow?.start && st?.bgWindow?.end)
        const sessionState = runState('session'), backgroundState = runState('background')
        const waitingSession = Boolean(sessionState.waiting)
        const active = sessionOn || backgroundOn || waitingSession
        const holdOn = Number(st?.bgWindow?.holdUntil) > Date.now()
        const scheduleState = st.schedule || {}
        const scheduleNext = c.scheduleEnabled ? scheduleState.lastError ? '定时检查失败：' + scheduleState.lastError
          : Number(scheduleState.nextRunAt) > 0 || scheduleState.nextRunAt ? '下次定时检查：' + petFmtTime(scheduleState.nextRunAt)
            : scheduleState.inWindow ? '当前在每日定时窗口内，等待宿主检查；每天启动一次。' : '等待进入每日定时窗口。' : ''
        const mode = sessionOn || waitingSession ? '当前会话' : backgroundOn ? (bg.task === 'learn-review' ? '后台学习审核' : '后台连续冲浪') : holdOn ? backgroundState.label
          : windowOn ? '连续时段已安排' : c.scheduleEnabled ? '每日定时已安排' : '未安排'
        const next = sessionOn || waitingSession ? sessionState.note : backgroundOn ? backgroundState.note : holdOn ? backgroundState.note
          : windowOn ? (st.bgWindow.active ? '当前在连续时段内，等待后台调度。' : '到已保存的连续时段后自动开始。') : scheduleNext || '等待手动开始'
        const schedule = c.scheduleEnabled ? (c.scheduleAllDay ? '全天检查' : `${c.scheduleStart || '18:00'}–${c.scheduleEnd || '09:00'}`) : '未开启'
        const selectedBackground = backgroundOn || (!sessionOn && !waitingSession && runMode === 'background')
        const budgetValue = sessionOn ? f.tokens?.budget : backgroundOn ? bg.tokenBudget : selectedBackground ? c.backgroundTokenBudget : c.sessionTokenBudget
        const budget = Number(budgetValue) > 0 ? Number(budgetValue).toLocaleString() + ' token / 趟' : '本趟不限（受总闸约束）'
        return h('section', { 'data-bd-sec': '', 'data-bd-run-plan': '' },
          h('div', { 'data-bd-row': '' }, h('div', { 'data-bd-h': '', 'data-bd-grow': '' }, icon('pulse'), h('b', {}, '运行计划')), h('span', { 'data-bd-badge': '', 'data-live': active ? '' : undefined }, sessionOn || st.bgBusy ? '正在执行' : active ? '等待续刷' : '待命')),
          h('div', { 'data-bd-run-plan-grid': '' },
            h('div', {}, h('span', {}, '现在'), h('strong', {}, mode)),
            h('div', {}, h('span', {}, '下一步'), h('strong', {}, next)),
            h('div', {}, h('span', {}, '模型'), h('strong', {}, sessionOn ? f.modelActive || f.model || '当前会话模型' : backgroundOn ? bg.model || '后台模型' : (selectedBackground ? c.backgroundModelId : c.sessionModelId) || '沿用宿主默认')),
            h('div', {}, h('span', {}, '预算'), h('strong', {}, budget)),
            h('div', {}, h('span', {}, '定时'), h('strong', {}, schedule)),
            h('div', {}, h('span', {}, '完成反馈'), h('strong', {}, selectedBackground ? '桌宠提醒 + 运行日志' : '当前会话 + 运行日志'))),
          scheduleNext ? h('div', { 'data-bd-note': '', 'data-bd-schedule-plan': '', role: scheduleState.lastError ? 'alert' : 'status' }, scheduleNext) : null,
          h('div', { 'data-bd-note': '' }, active ? '切换设置页不会停止任务。等待续刷与接力也可用暂停或停止按钮取消。' : '当前会话、后台连续刷、定时窗口分别保存，互相不会覆盖参数。'))
      }
      const runView = () => h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'run' },
        pageHead('运行方式', '会话运行、后台运行与定时计划。'),
        st.toolScope?.checked && !st.toolScope.supported ? h('div', { 'data-bd-msg': '', 'data-warn': '', role: 'alert' }, '当前 DSH 不支持会话工具隔离。会话运行不可用，后台运行和本地管理仍可使用。') : null,
        canReadPlatform(st) ? h('div', { 'data-bd-run-launches': '' }, ...['session', 'background'].map(mode => {
          const isSession = mode === 'session', options = runSettings(mode)
          const state = runState(mode)
          const active = isSession ? Boolean(st.feiyu?.active || state.waiting) : Boolean(st.bgBusy || st.backgroundRun?.continuationPending)
          const title = isSession ? '新开会话刷' : '后台刷'
          return h('section', { key: mode, 'data-bd-run-launch': mode },
            h('div', { 'data-bd-launch-intro': '' },
              h('div', {}, h('div', { 'data-bd-row': '' }, h('h2', {}, title),
                h('span', { 'data-bd-badge': '', 'data-live': active ? '' : undefined, 'data-warn': state.warning ? '' : undefined }, state.label)),
                h('p', {}, isSession ? '在独立会话中运行，保留对话与执行进度。' : '在后台执行，支持连续时段与每日定时计划。')),
              h(LaunchIllustration, { night: !isSession })),
            state.warning || state.waiting || !isSession && Number(st.bgWindow?.holdUntil) > Date.now() ? h('div', { 'data-bd-note': '' }, state.note) : null,
            h('div', { 'data-bd-launch-meta': '' }, h('span', { title: options.model || '' }, options.model || (isSession ? '当前会话模型' : '宿主默认模型')), h('span', {}, Number(options.tokenBudget) > 0 ? Number(options.tokenBudget).toLocaleString() + ' token' : '不设单次 token 上限')),
            h('button', { 'data-bd-btn': '', 'data-primary': '', 'data-bd-launch-action': mode, disabled: !canReadPlatform(st) || criticalDisk(st) || fails >= 3 || Boolean(busy) || active || (isSession && st.toolScope?.checked && !st.toolScope.supported),
              onClick: () => startRun(mode) }, icon(isSession ? 'play' : 'moon'), busy === 'start-' + mode ? '正在启动…' : isSession ? '新开会话刷' : '开始后台刷'))
        })) : null,
        h('div', { 'data-bd-run-shelf': '' },
          st.health ? h(HealthDesk, { st, setSt, fails, openReview, onTab: setTab, patch }) : h(PetInboxPanel, { st, patch }),
          h(PetCuriosityJournal, { st, busy, onExplore: curiosityId => { setRunMode('session'); return startRun('session', { curiosityId }) } })),
        !canReadPlatform(st) ? h('button', { 'data-bd-btn': '', onClick: () => setTab('reading') }, '打开本地共读') : null,
        h(canReadPlatform(st) ? 'div' : 'details', canReadPlatform(st) ? { style: { display: 'contents' } } : { 'data-bd-local-tools': '' },
        canReadPlatform(st) ? null : h('summary', {}, '会话模型与旧版运行参数 · 无平台连接，旧计划不会启动'),
        h('div', { 'data-bd-segments': '', role: 'group', 'aria-label': '运行方式' }, ...[['session','会话参数'], ['background','后台与定时']].map(([mode, label]) => h('button', { key: mode, 'aria-pressed': runMode === mode, onClick: () => setRunMode(mode) }, label))),
        runPage(runMode), canReadPlatform(st) && runMode === 'background' ? scheduleCard() : null,
        canReadPlatform(st) ? h('details', { 'data-bd-run-details': '', open: Boolean(st.recovery?.needsAction) }, h('summary', {}, '运行计划与恢复'), runPlan(), weeklyRecoveryCard({ showReview: false })) : null))
      const readingPage = () => h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'reading' },
        h(LocalReader, { readOnly: criticalDisk(st), model: st.readingModel, offline: fails >= 3 }),
        h(TrialFeedback, { version: st.version }))
      const logsPage = () => h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'logs' },
        pageHead('运行日志', '近期活动、工具调用与运行事件。'),
        h(PetDailyJournal, { st, patch, copyText }),
        h('section', { 'data-bd-sec': '', 'data-bd-log-summary': '' },
          h('div', { 'data-bd-h': '' }, icon('pulse'), h('b', {}, '近期活动摘要')),
          h('p', {}, (() => {
            const rows = Array.isArray(acts) ? acts : []
            if (!rows.length) return '暂无近期活动记录。'
            const tools = new Map()
            for (const row of rows) if (['call', 'done', 'fail'].includes(row.kind)) tools.set(row.id || row.uid || row.seq, row)
            const latest = [...tools.values()]
            const done = latest.filter(row => row.kind === 'done').length
            const running = latest.filter(row => row.kind === 'call').length
            const failed = latest.filter(row => row.kind === 'fail').length
            return `最近 ${rows.length} 条可见记录中，工具动作已完成 ${done} 次、进行中 ${running} 次、失败 ${failed} 次。`
              + (st.feiyu?.active || st.bgBusy ? '任务仍在运行。' : '当前没有运行中的刷站任务。') + '这里是最近片段，不是全天合计。'
          })()),
          h('div', { 'data-bd-row': '' }, h('span', { 'data-bd-note': '', 'data-bd-grow': '' }, st.petEvent?.text || '暂无任务结果。'), h('button', { 'data-bd-btn': '', 'data-sm': '', onClick: () => setTab('review') }, '数据回顾'))),
        h('div', { 'data-bd-row': '' },
          h('div', { 'data-bd-segments': '', 'aria-label': '日志类型' }, ...[['events','运行事件'], ['activity','实时动态'], ['videos','按视频']].map(([mode, label]) => h('button', { key: mode, 'aria-pressed': logMode === mode, onClick: () => setLogMode(mode) }, label))),
          h('span', { 'data-bd-grow': '' }),
          st.feiyu?.active ? h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: () => controlRun('stop') }, '暂停会话') : null,
          st.bgBusy ? h('button', { 'data-bd-btn': '', disabled: Boolean(busy), onClick: async () => { setBusy('stop-bg'); try { const r = await jpost('/pet/stop', {}); if (!r?.ok) throw new Error(r?.error || '停止失败'); say('已请求停止后台任务', 'good') } catch (e) { say(String(e?.message ?? e), 'warn') } finally { setBusy('') } } }, '停止后台任务') : null),
        logMode === 'events' ? settingLogCard() : logMode === 'videos' ? videoHistoryCard() : basicCards[4]())
      const videoPage = () => h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'video' },
        h('div', { 'data-bd-pghead': '' }, icon('film'), h('div', {}, h('b', {}, '视频工作室'),
          h('p', {}, '视频制作、制作记录与本地成片。'))), pvCard())
      const otherPage = () => h(PetOtherSettings, { view: tab === 'learning' ? 'learning' : 'environment', st, setSt, busy, setBusy, say, patch, login, loginState,
        loginTone, onLoginStart, onInstall, onCheck, onInstallAsr, copyText, sw })
      const ledgerPage = () => h(PetTokenLedger, {
        st, budgetDraft: totalTokenBudget, setBudgetDraft: setTotalTokenBudget, busy,
        saveBudget: () => patch({ totalTokenBudget: clampField('totalTokenBudget', totalTokenBudget, 0, 50000000) }, '累计上限'),
        resetTokens: async () => {
          if (!await patch({ resetTokensTotal: true }, '累计 token 清零')) return
          try { const fresh = await jget('/status'); if (fresh?.ok) setSt(fresh) } catch { /* 下次状态轮询会补上 */ }
        },
      })
      return modalShell(tab === 'review' ? h('div', { 'data-bd-page-content': '', 'data-bd-settings-page': 'review' }, pageHead('数据回顾', '近期精选、用量与主题记录。'), todayPage(), weeklyRecoveryCard({ showRecovery: false })) : tab === 'basic' ? basicPage() : tab === 'run' ? runView() : tab === 'speech' ? speechPage() : tab === 'logs' ? logsPage()
        : tab === 'reading' ? readingPage() : tab === 'stickers' ? h(PetStickersPanel, { st, patch, busy, say }) : tab === 'video' ? videoPage() : tab === 'ledger' ? ledgerPage() : otherPage())

    }

    function PetMenuPreview({ kind, anchor, st, fails, tokenValue, tokenNote, onEnter, onLeave }) {
      const box = React.useRef(null)
      const [placement, setPlacement] = React.useState(null)
      React.useEffect(() => {
        const place = () => {
          if (!anchor?.getBoundingClientRect) return
          const item = anchor.getBoundingClientRect()
          const menu = anchor.closest?.('[data-bd-menu]')?.getBoundingClientRect() || item
          const vw = window.innerWidth || 1280, vh = window.innerHeight || 800, gap = 8, edge = 10
          const leftRoom = menu.left - edge - gap, rightRoom = vw - menu.right - edge - gap
          const sideRoom = Math.max(leftRoom, rightRoom)
          const side = sideRoom >= 168
          const width = Math.max(140, Math.min(296, side ? sideRoom : vw - edge * 2))
          const desiredHeight = Math.min(box.current?.scrollHeight || 220, vh - edge * 2)
          const below = vh - menu.bottom - gap - edge, above = menu.top - gap - edge
          const belowMenu = below >= above
          const height = side ? desiredHeight : Math.max(60, Math.min(desiredHeight, belowMenu ? below : above))
          const left = side ? (leftRoom >= rightRoom ? menu.left - width - gap : menu.right + gap) : (vw - width) / 2
          const top = side ? item.top - 12 : belowMenu ? menu.bottom + gap : menu.top - gap - height
          setPlacement({ left: Math.max(edge, Math.min(vw - width - edge, left)), top: Math.max(edge, Math.min(vh - height - edge, top)), width, maxHeight: height })
        }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
      }, [kind, anchor])
      const cfg = st?.config || {}, fy = st?.feiyu || {}, bg = st?.backgroundRun || {}
      const value = (n, suffix = '') => n === null || n === undefined || n === '' ? '—' : String(n) + suffix
      const row = (label, text) => h('div', { 'data-bd-preview-row': '', key: label }, h('span', {}, label), h('b', {}, text))
      const enabled = (v) => !canPublish(st) ? '未开放' : v ? '已开' : '已关'
      const activity = (Array.isArray(st?.activity) ? st.activity : []).slice(-3)
      const title = { session: canReadPlatform(st) ? '新开会话刷' : '本地共读', background: '后台刷', logs: '运行记录', status: '运行状态', settings: '工作台', hide: '隐藏桌宠' }[kind]
      const body = kind === 'session' && !canReadPlatform(st) ? [h('p', { key: 'local' }, '阅读原创样例或粘贴自己的材料。摘录和留题在浏览器中完成。')] : kind === 'session' ? [
        row('模型', cfg.sessionModelId || cfg.modelId || '沿用当前会话模型'), row('本趟预算', petFmtWan(cfg.sessionTokenBudget ?? cfg.tokenBudget)), row('最多轮数', value(cfg.sessionMaxRounds ?? cfg.maxRounds, ' 轮')),
        h('p', { key: 'note' }, '继承来源工作区与权限，采用已保存的会话参数。'),
      ] : kind === 'background' ? [
        row('现在', st?.bgBusy ? bg.task === 'learn-review' ? '正在审核学习队列' : '后台运行中' : '空闲'), row('模型', bg.active ? bg.model : cfg.backgroundModelId || '沿用宿主默认模型'),
        row('刷多久', (cfg.backgroundWindowStart && cfg.backgroundWindowEnd) ? cfg.backgroundWindowStart + '–' + cfg.backgroundWindowEnd + ' 内一直刷' : value(cfg.backgroundMinutes, ' 分钟')), row('本轮 token', st?.bgBusy ? tokenValue : '尚未运行'),
        h('p', { key: 'note' }, '后台参数与启动控制；执行过程保存在运行日志中。'),
      ] : kind === 'logs' ? [
        ...(activity.length ? activity.map((item, i) => h('p', { key: i, 'data-bd-preview-line': '' }, String(item.text || item.summary || '活动记录').slice(0, 180))) : [h('p', { key: 'empty' }, '状态快照里还没有近期动态。点击可看完整运行日志。')]),
        h('p', { key: 'note' }, '包含运行事件与实时活动。预览使用已有状态快照。'),
      ] : kind === 'status' ? [
        row('登录', !st ? fails >= 3 ? '暂时读不到' : '读取中' : st.loggedIn ? '已登录' : '未登录'), row('当前', fy.active ? '会话里刷着呢' : st?.bgBusy ? '后台跑着呢' : '歇着'), row('今天精选', value(st?.pickedToday ?? fy.pickedToday, ' 条')),
        row('本轮 token', tokenValue), h('p', { key: 'note' }, tokenNote),
      ] : kind === 'settings' ? [
        h('p', { key: 'pages' }, '运行方式、互动与投递、记忆与素材、视频工作室、记录与用量、偏好与设置，共六组。'),
        row('自动评论', enabled(cfg.autoComment)), row('自动收表情', enabled(cfg.stickerAutoCollect)), row('自动配图', enabled(cfg.stickerAutoSend)),
        h('p', { key: 'note' }, '各配置项独立保存。'),
      ] : [h('p', { key: 'hide' }, '隐藏桌宠不影响正在运行的任务。'), h('p', { key: 'return' }, '右下角保留桌宠恢复入口。')]
      return h('aside', { ref: box, id: 'bd-menu-preview-' + kind, 'data-bd-preview': kind, role: 'note', 'aria-label': title + '预览', style: placement ? { position: 'fixed', ...placement } : { position: 'fixed', visibility: 'hidden', width: 296 }, onMouseEnter: onEnter, onMouseLeave: onLeave },
        h('small', { 'data-bd-preview-eyebrow': '' }, '鲸鱼摸鱼 · 速览'), h('b', { 'data-bd-preview-title': '' }, title), ...body)
    }

    const StablePetSettingsModal = typeof React.memo === 'function' ? React.memo(PetSettingsModal, (a, b) =>
      a.ctx === b.ctx && a.onClose === b.onClose && a.toast === b.toast && a.initialTab === b.initialTab && a.initialRunMode === b.initialRunMode
      && a.status?.[0] === b.status?.[0] && a.status?.[1] === b.status?.[1] && a.status?.[2] === b.status?.[2]) : PetSettingsModal

    /* 🐾 桌宠本体：状态灯 / 拖拽 / 弹菜单 / 新开会话刷（B 流程）都在这里编排。
     * /status 始终只有一趟：运行中或打开面板每 5 秒更新，收起且空闲每 30 秒，窗口隐藏时暂停。 */
    function PetRoot({ ctx }) {
      const [pos, setPos] = React.useState(null)        // null = 还没从 localStorage/默认位初始化
      const [panel, setPanel] = React.useState(null)    // null | menu | status | settings（互斥）
      const [dragging, setDragging] = React.useState(false)
      const [sessBusy, setSessBusy] = React.useState(false)
      const [st, setSt, fails] = useStatus(5000, false, Boolean(panel || sessBusy))
       const [settingsTab, setSettingsTab] = React.useState('run')
      const [settingsRunMode, setSettingsRunMode] = React.useState('session')
      const [toasts, toast] = useToasts()
      const drag = React.useRef(null)
      const sessLock = React.useRef(false)              // 防双发（state 要等重渲染，连点两下会漏）
      const dragFrame = React.useRef(null)
      const alive = React.useRef(true)
      React.useEffect(() => { alive.current = true; return () => { alive.current = false; if (dragFrame.current !== null) cancelAnimationFrame(dragFrame.current) } }, [])
      const closeSettings = React.useRef(() => setPanel(null)).current
      const [preview, setPreview] = React.useState(null)
      const [reaction, setReaction] = React.useState(null)
      const companion = st?.companion || { silenced: Boolean(st?.config?.focusMode), notificationLevel: st?.config?.notificationLevel || 'normal', reducedMotion: Boolean(st?.config?.petReducedMotion) }
      const reducedMotion = Boolean(companion.reducedMotion)
      const previewTimers = React.useRef({ open: null, close: null })
      const cancelPreviewTimers = () => {
        clearTimeout(previewTimers.current.open); clearTimeout(previewTimers.current.close)
        previewTimers.current = { open: null, close: null }
      }
      const showPreview = (kind, anchor) => {
        cancelPreviewTimers()
        previewTimers.current.open = setTimeout(() => { setPreview({ kind, anchor }); previewTimers.current.open = null }, 180)
      }
      const holdPreview = () => { clearTimeout(previewTimers.current.close); previewTimers.current.close = null }
      const leavePreview = () => {
        clearTimeout(previewTimers.current.open); clearTimeout(previewTimers.current.close)
        previewTimers.current.close = setTimeout(() => { setPreview(null); previewTimers.current.close = null }, 120)
      }
      const hidden = Boolean(st && st.petShow === false)
      React.useEffect(() => {
        cancelPreviewTimers()
        if (panel !== 'menu' || hidden) setPreview(null)
        return cancelPreviewTimers
      }, [panel, hidden])

      /* 定位：先 localStorage（上次拖到哪），没有就右下角；窗口变了按回视口 */
      React.useEffect(() => {
        const dflt = { x: (window.innerWidth || 1280) - PET_W - 26, y: (window.innerHeight || 800) - PET_H - 26 }
        const saved = petStore.get(PET_POS_KEY, null)
        setPos(petClamp(saved && Number.isFinite(Number(saved.x)) && Number.isFinite(Number(saved.y)) ? saved : dflt))
        const onResize = () => setPos((p) => (p ? petClamp(p) : p))
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])

      /* 🍾 里程碑 toast（2026-10-27）：称号升级、总预算用到 80% —— 桌宠自己开腔，别等人来翻设置。
     * 只在「跨越」的那一刻响一次（ref 记上次值），不会每 5 秒重复吵人。 */
    const lastTitleRef = React.useRef('')
    React.useEffect(() => {
      if (!st || st.tokensTotal === null || st.tokensTotal === undefined || !Number.isFinite(Number(st.tokensTotal))) return
      const total = Number(st && st.tokensTotal) || 0
      const title = tokTitle(total)
      if (total > 0 && lastTitleRef.current && title !== lastTitleRef.current && !companion.silenced && companion.notificationLevel !== 'minimal') {
        toast(`称号升级：${lastTitleRef.current} → ${title}（一共吃下 ${total.toLocaleString()} token）`, 'good')
      }
      lastTitleRef.current = title
    }, [st && st.tokensTotal])
    const lastBudgetWarnRef = React.useRef(false)
    React.useEffect(() => {
      const cap = Number(st && st.config && st.config.totalTokenBudget) || 0
      const used = Number(st && st.tokensTotal) || 0
      if (!(cap > 0)) { lastBudgetWarnRef.current = false; return }
      const ratio = used / cap
      if (ratio >= 0.8 && !lastBudgetWarnRef.current) {
        lastBudgetWarnRef.current = true
        toast(`累计 token 用到 ${Math.round(ratio * 100)}% 了（${used.toLocaleString()} / ${cap.toLocaleString()}）—— 快到总闸，它会自己收工`, 'warn')
      }
      if (ratio < 0.5) lastBudgetWarnRef.current = false   // 清零或调大上限后，允许下次再提醒
    }, [st && st.tokensTotal, st && st.config && st.config.totalTokenBudget])
    /* ⚠️ 需要你（2026-10-28）+ 🎨 心情：必须在早退之前算好（早退后不得再挂 hook） */
    const attention = (st && st.attention && Array.isArray(st.attention.reasons) && st.attention.reasons.length) ? st.attention.reasons : []
    const mood = (st && st.mood) || 'neutral'
    /* 🗨️ 桌宠说话：宿主把收工小结/闲聊/提醒写进 st.petEvent —— at 变了就冒 toast。
     *    首见不冒（ref 从 0 起步），免得一打开就播昨天旧账。 */
    const lastPetEventRef = React.useRef(null)
    React.useEffect(() => {
      const ev = st && st.petEvent
      if (!st) return
      if (!ev || !Number(ev.at)) { if (lastPetEventRef.current === null) lastPetEventRef.current = 0; return }
      if (lastPetEventRef.current !== null && Number(ev.at) !== lastPetEventRef.current) {
        const important = ev.tone === 'warn' || ev.tone === 'good' || ev.kind === 'complete'
        if (important || (!companion.silenced && companion.notificationLevel !== 'minimal')) {
          toast(String(ev.text || ''), ev.tone === 'warn' ? 'warn' : ev.tone === 'good' ? 'good' : 'info')
        }
        if (important || !companion.silenced) setReaction(ev.tone === 'warn'
          ? { kind: 'concerned', symbol: '…', label: '需要看一眼' }
          : ev.tone === 'good' ? { kind: 'celebrate', symbol: '✦', label: '收好这一趟' }
          : { kind: 'curious', symbol: '♪', label: '冒个小泡' })
      }
      lastPetEventRef.current = Number(ev.at)
    }, [Boolean(st), st && st.petEvent && st.petEvent.at])
    /* 需要你：出现新的待办时提一句（同一条只提一次，事由变了再说一遍） */
    const lastAttentionRef = React.useRef('')
    React.useEffect(() => {
      const key = attention.join('|')
      if (key && lastAttentionRef.current !== key) toast(`需要你：${attention[0]}`, 'warn')
      lastAttentionRef.current = key
    }, [attention.join('|')])

    // Compare real observations. The first snapshot never replays yesterday's milestones.
    const previousPetSnapshot = React.useRef(null)
    React.useEffect(() => {
      if (!st) return
      const current = { approved: Number(st.learn?.approved) || 0, picked: Number(st.pickedToday) || 0,
        running: Boolean(st.feiyu?.active), background: Boolean(st.bgBusy), day: String(st.today || ''),
        cooldown: String(st.pace?.cooldown?.until || '') }
      const before = previousPetSnapshot.current
      previousPetSnapshot.current = current
      if (!before || companion.silenced) return
      let cue = null, message = '', important = false
      if (current.cooldown && current.cooldown !== before.cooldown) {
        cue = { kind: 'concerned', symbol: '☂', label: '先等一等' }
        message = '发送进入冷却，先只看不发。具体等待时间在「互动与投递」里。'; important = true
      } else if (current.approved > before.approved) {
        cue = { kind: 'learned', symbol: '✧', label: '又懂了一点' }
        message = `新批准了 ${current.approved - before.approved} 条经验，来源和撤销入口都在记忆中心。`
      } else if (current.day === before.day && current.picked > before.picked) {
        cue = { kind: 'curious', symbol: '!', label: '有新精选' }
        message = `今天的精选多了 ${current.picked - before.picked} 条，理由留在报告里。`
      } else if (current.running !== before.running || current.background !== before.background) {
        cue = current.running || current.background ? { kind: 'working', symbol: '≈', label: '出发找好玩的' } : { kind: 'resting', symbol: '·', label: '歇一会儿' }
        if (companion.notificationLevel === 'all') message = current.running || current.background ? '开始冲浪了，过程在运行日志里。' : '运行状态变了，暂停或结束的原因可以在运行方式里查看。'
      }
      if (cue) setReaction(cue)
      if (message && (important || companion.notificationLevel !== 'minimal')) toast(message, important ? 'warn' : 'info')
    }, [st, companion.silenced, companion.notificationLevel])
    React.useEffect(() => {
      if (!reaction) return
      const timer = setTimeout(() => setReaction(null), 4800)
      return () => clearTimeout(timer)
    }, [reaction])

      /* 🚀 B 流程：新开会话刷 —— /pet/session-new → openSession（防御式）→ /pet/start。
       * 失败逐级 toast（error 与 hint 都要说出来）；期间按钮 disabled + 转圈，绝不双发。 */
      const runNewSession = async () => {
        if (sessLock.current) return
        if (!canReadPlatform(st) || criticalDisk(st) || fails >= 3) { setSettingsTab(!canReadPlatform(st) ? 'reading' : 'run'); setSettingsRunMode('session'); setPanel('settings'); return }
        if (st?.toolScope?.checked && !st.toolScope.supported) { toast('当前 DSH 不支持会话工具隔离，无法启动会话运行。', 'warn'); return }
        sessLock.current = true
        setSessBusy(true)
        toast('正在开会话，准备去刷视频…', 'info')
        try {
          let r1 = null
          try { r1 = await jpost('/pet/session-new', newSessionContext(ctx)) }
          catch (e) { toast('创建会话失败：' + String(e?.message ?? e) + (e?.sessionId ? '；已创建的会话仍保留：' + e.sessionId : ''), 'warn'); return }
          if (!r1 || r1.ok === false) {
            toast('创建会话失败：' + ((r1 && r1.error) || '未知原因') + (r1 && r1.hint ? '；' + r1.hint : '') + (r1?.sessionId ? '；已创建的会话仍保留：' + r1.sessionId : ''), 'warn')
            return
          }
          // Start immediately after the server confirms permission inheritance. Slow UI navigation must not gate work.
          const start = jpost('/pet/start', { mode: 'session', sessionId: r1.sessionId })
          try {
            const ws = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
            if (ws && typeof ws.openSession === 'function') {
              Promise.resolve(ws.openSession(r1.sessionId)).catch(() => {
                if (alive.current) toast('会话已创建（' + r1.sessionId + '），可从侧栏打开。', 'info')
              })
            } else if (alive.current) toast('会话已创建（' + r1.sessionId + '），可从侧栏打开。', 'info')
          } catch { if (alive.current) toast('会话已创建（' + r1.sessionId + '），可从侧栏打开。', 'info') }
          let r2 = null
          try { r2 = await start }
          catch (e) { toast('开刷没成：' + String(e?.message ?? e), 'warn'); return }
          if (!r2 || r2.ok === false) {
            toast('开刷没成：' + ((r2 && r2.error) || '未知原因') + (r2 && r2.hint ? ' —— ' + r2.hint : ''), 'warn')
            return
          }
          toast('会话任务已启动。', 'good')
          setPanel(null)
        } finally { sessLock.current = false; if (alive.current) setSessBusy(false) }
      }

      /* 🙈 藏起来：先乐观消失（不然要等 5 秒轮询），存失败再弹回来 */
      const hidePet = async () => {
        setPanel(null)
        try {
          setSt((old) => ({ ...(old || {}), petShow: false }))
          const r = await jpost('/config', { petShow: false })
          if (!r || !r.config) throw new Error('没存上')
        } catch (e) {
          setSt((old) => ({ ...(old || {}), petShow: true }))
          toast('没藏住：' + String(e?.message ?? e), 'warn')
        }
      }

      /* 拖拽（Pointer Events）：<5px 算点击（防手抖把一点误判成拖动）；拖动开始就收面板 */
      /* ⚠️ 卡片/弹窗也是 [data-bd-pet] 的后代（见下面渲染那段），它们的 pointerdown 会冒泡上来。
         不拦住的话：点菜单里的「设置」会先被当成"按住鱼拖动"，松手又触发"点一下=收菜单"，
         表现就是"点了没反应"甚至闪一下没了。所以只在鱼身上（不是卡片里）才认拖拽。 */
      const inFish = (e) => {
        const t = e.target
        if (!t || typeof t.closest !== 'function') return true
        return !t.closest('[data-bd-pet-card],[data-bd-preview],[data-bd-pet-mask],[data-bd-pet-toast],[data-bd-pet-dot]')
      }
      const onDown = (e) => {
        if (!inFish(e)) return
        if (e.pointerType === 'mouse' && e.button !== 0) return   // 右键交给 onCtx
        drag.current = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y, moved: false, last: null }
        try { if (e.currentTarget.setPointerCapture) e.currentTarget.setPointerCapture(e.pointerId) } catch { }
      }
      const onMove = (e) => {
        const d = drag.current
        if (!d) return
        const dx = e.clientX - d.sx
        const dy = e.clientY - d.sy
        if (!d.moved && Math.abs(dx) + Math.abs(dy) >= 5) {
          d.moved = true
          setDragging(true)
          setPanel(null)          // 面板别跟着鱼跑
        }
        if (d.moved) {
          d.last = petClamp({ x: d.ox + dx, y: d.oy + dy })
          if (dragFrame.current === null) dragFrame.current = requestAnimationFrame(() => {
            dragFrame.current = null
            if (alive.current && drag.current?.last) setPos(drag.current.last)
          })
        }
      }
      const onUp = () => {
        const d = drag.current
        drag.current = null
        if (!d) return
        if (d.moved) {
          if (dragFrame.current !== null) { cancelAnimationFrame(dragFrame.current); dragFrame.current = null }
          setDragging(false)
          if (d.last) setPos(d.last)
          petStore.set(PET_POS_KEY, d.last || { x: d.ox, y: d.oy })
        } else {
          setPanel((old) => (old ? null : 'menu'))   // 点一下：开/收菜单
        }
      }
      const onDbl = (e) => {
        if (!inFish(e)) return
        e.preventDefault()
        setPanel(null)
        runNewSession()                               // 双击：直接新开会话刷
      }
      /* 右键：不管现在是什么面板，直接开菜单；菜单已开着且没别的东西就收起来（右键=开关）。
         使用者要的就是"右键它 → 出菜单 → 进设置"。 */
      const onCtx = (e) => {
        if (!inFish(e)) return
        e.preventDefault()
        e.stopPropagation()
        setPanel((old) => (old === 'menu' ? null : 'menu'))
      }

      /* ESC / 点外部收面板；面板互斥由单一 panel 状态保证（同时只开一个） */
      React.useEffect(() => {
        if (!panel) return
        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setPanel(null) } }
        const onDocDown = (e) => {
          const t = e.target
          if (t && typeof t.closest === 'function' && t.closest('[data-bd-pet-host]')) return
          setPanel(null)
        }
        window.addEventListener('keydown', onKey, true)
        document.addEventListener('pointerdown', onDocDown, true)
        return () => {
          window.removeEventListener('keydown', onKey, true)
          document.removeEventListener('pointerdown', onDocDown, true)
        }
      }, [panel])

      /* 🙈 藏起来之后：以前只能"设置 → 刷B站 → 显示桌宠"叫回来（设置页已经没了），
       * 现在原地留个 20px 的小圆点 —— 点它直接把 petShow 打开、鱼回到原位。
       * 位置钉在右下角（不挡内容、也不会跑到卡片底下去）。 */
      const showPet = async () => {
        try {
          setSt((old) => ({ ...(old || {}), petShow: true }))
          const r = await jpost('/config', { petShow: true })
          if (!r || !r.config) throw new Error('没存上')
          toast('我回来啦', 'good')
        } catch (e) {
          setSt((old) => ({ ...(old || {}), petShow: false }))
          toast('叫不回来：' + String(e?.message ?? e), 'warn')
        }
      }

      /* ⚠️ 早退必须放在全部 hooks 之后（放前面会打乱 hook 顺序，重渲染直接炸） */
      if (!pos) return null
      if (hidden) {
        return h('button', {
          'data-bd-pet-dot': '', type: 'button', title: '显示鲸鱼摸鱼桌宠',
          style: { right: '18px', bottom: '18px' }, onClick: showPet,
        })
      }

      const fy = (st && st.feiyu) || {}
      const cfg = (st && st.config) || {}
      /* 状态灯优先级：没登录/读不到状态（淡红）> 在刷（青绿呼吸）> 后台轮（琥珀呼吸）> 需要你 > 空闲（淡蓝灰） */
      const notice = st?.health ? healthNotice(st, fails) : null
      const aura = (!st || fails >= 3 || notice?.[2] === 'stop' || canReadPlatform(st) && st.loggedIn === false) ? 'err'
        : notice?.[2] === 'warn' ? 'attention'
        : fy.active ? 'run'
          : st.bgBusy ? 'bg'
            : attention.length ? 'attention'
              : 'idle'
      const moodLabel = { curious: '好奇', content: '满足', glum: '有点蔫', neutral: '平静' }[mood] || '平静'
      const auraTitle = notice?.[0] || {
        idle: '鲸鱼摸鱼 · 空闲',
        run: '鲸鱼摸鱼 · 会话运行中',
        bg: '鲸鱼摸鱼 · 后台运行中',
        attention: '待处理：' + (attention[0] || '存在待处理事项'),
        err: st && st.loggedIn === false ? 'B站未登录' : '插件状态暂不可用',
      }[aura]
      /* 卡片默认从鱼上方弹出；上方装不下就翻到下方 —— JS 算好挂属性，CSS 消费。
       * 判据按「实际可用空间」算，不能写死 y<380：窗口矮的时候（笔记本 + 分屏）
       * 写死的阈值会让卡片翻到下面之后依然溢出屏幕底部。 */
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 800
      const spaceAbove = pos.y - 10
      const spaceBelow = vh - pos.y - PET_H - 10
      const alignRight = pos.x + PET_W / 2 > vw / 2
      const flip = spaceAbove < 500 && spaceBelow > spaceAbove
      const bgBusy = Boolean(st && st.bgBusy)

      const bgRun = st?.backgroundRun
      const knownToken = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0
      const backgroundToken = Boolean(bgBusy && bgRun?.active)
      const runToken = backgroundToken ? bgRun?.usage?.total : fy.tokens?.thisRun
      const tokenValue = knownToken(runToken) ? Number(runToken).toLocaleString('zh-CN') : '未计量'
      const tokenNote = (backgroundToken ? (bgRun.task === 'learn-review' ? '后台审核' : '后台运行') : fy.active ? '会话运行中' : knownToken(runToken) ? '最近一趟会话' : '尚无本轮记录')
        + (backgroundToken && knownToken(runToken) && bgRun.unknownRequests > 0 ? ' · 部分计量' : '')
      const menuCard = panel === 'menu' ? (() => {
        const modelTxt = (cfg.sessionModelId ?? cfg.modelId) || '当前会话的模型'
        const item = (key, icon, label, note, onClick, disabled, spinning) =>
          h('button', { 'data-bd-pet-item': '', 'data-bd-menu-key': key, disabled: Boolean(disabled),
            'aria-describedby': preview?.kind === key ? 'bd-menu-preview-' + key : undefined,
            onMouseEnter: (e) => showPreview(key, e.currentTarget), onMouseLeave: leavePreview,
            onFocus: (e) => showPreview(key, e.currentTarget), onBlur: leavePreview,
            onClick: () => { cancelPreviewTimers(); setPreview(null); onClick() } },
            h(PetIcon, { name: icon }),
            h('span', {}, h('div', {}, label), note ? h('i', {}, note) : null),
            spinning ? h('i', { 'data-bd-pet-spin': '' }) : null)
        return h('div', { 'data-bd-pet-card': '', 'data-bd-menu': '' },
          h('div', { 'data-bd-pet-cardhead': '' }, h('b', {}, 'DeepMoYu'), h('span', {}, '鲸鱼摸鱼')),
          /* 副标题：将用的模型/预算 —— 取设置里的 modelId/tokenBudget（/status 的 config 镜像） */
          item('session', 'play', !canReadPlatform(st) ? '本地共读' : '新开会话刷',
            !canReadPlatform(st) ? '摘一句 · 留题 · 回看' : sessBusy ? '正在开会话…' : `${modelTxt} · 预算 ${petFmtWan(cfg.sessionTokenBudget ?? cfg.tokenBudget)}`,
            () => { setPanel(null); runNewSession() }, sessBusy, sessBusy),
          item('background', 'moon', '后台刷', '运行时长与定时参数', () => { setSettingsTab('run'); setSettingsRunMode('background'); setPanel('settings') }),
          item('logs', 'list', '运行记录', '', () => { setSettingsTab('logs'); setPanel('settings') }),
          item('status', 'pulse', '运行状态', notice?.[0] || '', () => setPanel('status')),
          item('settings', 'gear', '工作台', '', () => { setSettingsTab('run'); setSettingsRunMode('session'); setPanel('settings') }),
          h('hr', { 'data-bd-pet-sep': '' }),
          item('hide', 'hide', '隐藏桌宠', '', hidePet),
           h('footer', { 'data-bd-menu-token': '' },
             attention.length ? h('div', { 'data-bd-menu-attention': '' }, '⚠ ' + attention[0]) : null,
             h('div', {}, h('span', {}, '本轮 token'), h('b', {}, tokenValue)), h('small', {}, tokenNote)),
          /* Keep one scrollbar. A short window may already be at the end of the menu when the guide opens. */
          h('details', { 'data-bd-menu-guide': '', onToggle: e => {
            const menu = e.currentTarget.closest?.('[data-bd-menu]')
            if (menu && e.currentTarget.open) menu.scrollTop = e.currentTarget.offsetTop
          } },
            h('summary', {}, h(PetIcon, { name: 'spark' }), h('span', {}, '使用指南')),
            h('ul', {},
              h('li', {}, h('b', {}, '怎么开始'), canReadPlatform(st) ? '双击鱼新开会话。要在后台刷，打开「后台刷」设置时长或定时。' : '双击鱼打开本地共读，选一句原文，写下问题或想法。'),
              h('li', {}, h('b', {}, '怎么停'), '在会话里说「停」，或去工作台的「运行方式」暂停会话、停止后台任务。'),
              h('li', {}, h('b', {}, '登录与投递'), canReadPlatform(st) ? '在「偏好与设置 → 账号与环境」登录。在「互动与投递」分别设置评论、回复和成果投递。' : '平台连接不可用时，可以查看本地记录和共读材料。'),
              h('li', {}, h('b', {}, '收件与学习'), '在「运行方式 → 收件与独立任务」查看收件、暂停或恢复独立任务。学习设置在「记忆与素材」。'),
              h('li', {}, h('b', {}, '进度与用量'), '点「运行状态」看本轮进度。在「记录与用量 → token 账本」查明细。'),
              h('li', {}, h('b', {}, '桌宠操作'), '按住拖动，单击或右键打开菜单。隐藏后，点右下角的小圆点就能找回。'))))
      })() : null

      return h('div', { style: { position: 'absolute', left: '0', top: '0' } },
        h('div', {
          'data-bd-pet': '',
          'data-dragging': dragging ? '' : undefined,
          'data-align': alignRight ? 'right' : undefined,
          'data-flip': flip ? '' : undefined,
          style: { left: pos.x + 'px', top: pos.y + 'px', '--bd-pet-x': pos.x + 'px',
            '--bd-card-height': Math.max(40, (flip ? spaceBelow : spaceAbove) - 8) + 'px' },
          onPointerDown: onDown, onPointerMove: onMove,
          onPointerUp: onUp, onPointerCancel: onUp,
          onDoubleClick: onDbl, onContextMenu: onCtx,
        }, [
          h(PetFish, { key: 'fish', aura, title: auraTitle, reaction, reducedMotion }),
          /* 🎨⭐ 心情/需要-你小灯：attention 时是急促的琥珀，平时按 soul 的心情换颜色 —— 纯显示层 */
          h('i', {
            'data-bd-pet-mood': '', 'data-mood': attention.length ? 'attention' : mood,
            title: attention.length ? `待处理：${attention[0]}` : `心情：${moodLabel}（来源：角色记忆）`,
          }),
          /* ⚠️ 卡片与面板必须挂在 [data-bd-pet] 里面，不能是它的兄弟：
             [data-bd-pet-card] 的 bottom:calc(100% + 14px) 要拿 128px 的鱼盒当参照，
             挂到外层那个 0 高的包装 div 上就会被推到 y<0（屏幕外，"点它没反应"就是这个）。
             同时 [data-bd-pet][data-align] / [data-flip] 这些选择器也要求卡片是它的后代。 */
          panel === 'menu' ? menuCard : null,
          panel === 'menu' && preview ? h(PetMenuPreview, { key: preview.kind, kind: preview.kind, anchor: preview.anchor, st, fails, tokenValue, tokenNote, onEnter: holdPreview, onLeave: leavePreview }) : null,
          panel === 'status' ? h(PetStatusCard, { st, fails }) : null,
          panel === 'settings' ? h(StablePetSettingsModal, { onClose: closeSettings, toast, ctx, status: [st, setSt, fails], initialTab: settingsTab, initialRunMode: settingsRunMode }) : null,
          h('div', { key: 'toast', 'data-bd-pet-toast': '', role: 'status', 'aria-live': 'polite', 'aria-atomic': false },
            toasts.map((t) => h('div', { key: t.id, 'data-tone': t.tone || undefined }, t.text))),
        ]))
    }

    /* 挂载用的渲染器：react-dom 三层降级（client.createRoot → createRoot → 老 render）。
     * 一个都拿不到（裁剪宿主 / devtools 的假 React）就返回 null —— 不挂、不报错。 */
    function petMakeRoot(node) {
      try {
        const rdc = require('react-dom/client')
        if (rdc && typeof rdc.createRoot === 'function') {
          const r = rdc.createRoot(node)
          return { render: (el) => r.render(el), unmount: () => { try { r.unmount() } catch { } } }
        }
      } catch { /* 老 react-dom 没有 client 子入口：往下试 */ }
      try {
        const rd = require('react-dom')
        if (rd && typeof rd.createRoot === 'function') {
          const r = rd.createRoot(node)
          return { render: (el) => r.render(el), unmount: () => { try { r.unmount() } catch { } } }
        }
        if (rd && typeof rd.render === 'function') {
          return {
            render: (el) => { try { rd.render(el, node) } catch { } },
            unmount: () => { try { rd.unmountComponentAtNode(node) } catch { } },
          }
        }
      } catch { /* 连 react-dom 都没有：理论上的裁剪宿主 */ }
      return null
    }

    /* 挂载/卸载桌宠：自建 div 挂 document.body，不走 slots。
     * 样式全走 setAttribute（不碰 host.style —— 假 DOM 环境的元素没有 style 属性）。 */
    function mountPet(ctx) {
      let root = null
      let host = null
      try {
        host = document.createElement('div')
        host.setAttribute('data-bd-pet-host', '')
        host.setAttribute('style', 'position:fixed;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483000;')
        root = petMakeRoot(host)
        if (!root) return null
        document.body.appendChild(host)
        root.render(h(PetRoot, { ctx }))
      } catch { /* 挂不上（body 不可用等）：清干净走人，不影响设置页 */ }
      if (!root) return null
      return () => {
        try { root.unmount() } catch { }
        try { if (host && host.remove) host.remove() } catch { }
      }
    }

    return {
      /* ⚠️ 2026-10-26 起 **不再往 slots 注册任何东西**（使用者要求「鲸鱼摸鱼的设置不要出现在
       *    DSH 的默认设置里」）。整页设置搬进了桌宠的 ⚙️ 设置弹窗（PetSettingsModal 的
       *    六组导航与组内子页，按功能分组且不重复挂旧设置页），所以 inject 也清空。
       *    改这条要连带改 selfcheck.mjs 的 slot 断言与 render-panel.cjs 的取组件方式。 */
      inject: [],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-deepmoyu')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-deepmoyu: 样式（桌宠 + 设置弹窗）')

        /* 🐾 桌宠：挂在 document.body 上，本来就不依赖 slots ——
         * slots 拿不到（宿主裁剪）也不影响它。挂不上就安静放弃。 */
        const petDispose = mountPet(ctx)
        if (petDispose) ctx.effect(() => petDispose, 'dsh-deepmoyu: 桌宠')
      },
      /* 给 devtools 的 render-panel / shot-panel / selfcheck 留个抓手：
       * 没有 settings.section 之后，它们得直接拿这两个组件去渲。 */
      debugParts: { PetSettingsModal, PetRoot, PetFish },
    }
  },
})
