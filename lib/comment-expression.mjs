/** Comment format, independent of personality. Never rewrite a submitted body. */
export const COMMENT_EXPRESSION_GUIDE = '【B站评论表达】视频评论、楼层回复和动态评论回复直接说想说的话，不用括号、方括号或星号附加自己的动作、神态、语气旁白，不靠描写尾巴、鱼鳍或卖萌动作证明人设。情绪放进措辞和反应里，不再补一句解释自己正在撒娇、开玩笑或装凶。必要的括号补充、术语、公式、代码和平台表情可正常使用。这条只约束评论区正文，不扩展到会话闲聊、私信、动态正文或视频脚本；旧记忆、例句里的动作写法不照搬。'

// Match only short, recognizable roleplay asides. A mention of an animal's
// tail, ordinary parenthetical information or arbitrary brackets is not one.
const PREFIX = /^(?:(?:本鱼|本鲸|鱼鱼|大肥鱼|我)[，,：:\s]*)?(?:(?:轻轻|偷偷|悄悄|缓缓|默默|用力|疯狂|开心地|得意地|害羞地)\s*)*/u
const BODY_ACTION = /^(?:(?:摇|甩|晃|摆|抖|翘|垂|收|卷|举|伸|蹭|挥){1,2}[^。！？!?\n]{0,8}(?:尾巴|鱼鳍|爪爪|呆毛)(?:一下|两下|打招呼|问好|示意|中|了|着|~|～)*|(?:尾巴|鱼鳍|爪爪|呆毛)[^。！？!?\n]{0,8}(?:招呼|晃|摇|甩|摆|翘|抖|竖|卷|蹭|挥)(?:一下|两下|起来|问好|示意|中|了|着|~|～)*)$/u
const GESTURE = /^(?:歪头|挠头|叉腰|摊手|捂脸|捂嘴|撇嘴|眨眼|点头|摇头|探头|抱头|低头|叹气|扶额|鼓掌|耸肩|举爪|举手|傻笑|偷笑|坏笑|微笑|大笑|脸红|害羞|卖萌|撒娇|蹭蹭|打滚|递纸巾|拍拍你|摸摸头|掀桌|凑近|正色)(?:一下|两下|看你|看着你|望天|望向你|对你|打招呼|问好|示意|中|了|着|~|～)*$/u
const EXPRESSION = /^(?:(?:一脸|满脸)(?:认真|得意|委屈|无辜|震惊|骄傲|嫌弃|期待|严肃|乖巧)(?:状)?|(?:认真|得意|委屈|无辜|震惊|骄傲|嫌弃|期待|严肃|乖巧)(?:脸|状)|(?:小声|超小声|大声|压低声音|气声)(?:嘀咕|说|问|bb|BB)?|故作严肃|清清嗓子|战术后仰|战术喝水)$/u
const ASIDE = /（([^（）\n]{1,48})）|\(([^()\n]{1,48})\)|【([^【】\n]{1,48})】|\[([^\[\]\n]{1,48})\]|(?<!\*)\*([^*\n]{1,48})\*(?!\*)/gu
// These Bilibili text emotes overlap gesture words. Other emotes such as
// [doge] already pass because they do not look like action narration.
const PLATFORM_EMOTES = new Set(['微笑', '鼓掌', '害羞', '偷笑', '撇嘴', '捂脸', '委屈', '大笑'])
const QUOTE_PAIRS = new Map([['“', '”'], ['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"]])
const DISCUSSION = /字幕|台词|原文|字样|这几个字|写法|旁白|括号|写得|反例|示例|表达|这句|那句|用了|加了|写了|不要|不能|不该|别用|不喜欢|突兀|刻意|应当输出|应该输出/u

function isQuotedExample(body, match) {
  const before = body.slice(0, match.index).trimEnd()
  const after = body.slice(match.index + match[0].length).trimStart()
  const close = QUOTE_PAIRS.get(before.at(-1))
  // Only a quoted isolated aside with nearby discussion is a mention. Merely
  // wrapping a complete theatrical comment in quotation marks cannot bypass it.
  return Boolean(close && after.startsWith(close)
    && DISCUSSION.test(before.slice(-48, -1) + after.slice(1, 49)))
}

export function commentExpressionCheck(text) {
  // Code and block quotes can discuss a bad example without performing it.
  const body = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, '')
    .replace(/`[^`\n]*`|^\s*>.*$/gm, '')
  for (const match of body.matchAll(ASIDE)) {
    if (match[4] !== undefined && PLATFORM_EMOTES.has(match[4].trim())) continue
    const aside = match.slice(1).find(value => value !== undefined).trim().replace(PREFIX, '')
    if (!BODY_ACTION.test(aside) && !GESTURE.test(aside) && !EXPRESSION.test(aside)) continue
    if (isQuotedExample(body, match)) continue
    return {
      ok: false,
      reason: 'comment-stage-direction',
      hint: '评论里有括号或星号包住的动作、神态旁白。请用正常说话的语气重写完整正文，保留想回应的意思，不描写自己的动作，也不要只换括号符号。普通括号补充、代码和 [doge] 等平台表情可以保留。',
    }
  }
  return { ok: true }
}
