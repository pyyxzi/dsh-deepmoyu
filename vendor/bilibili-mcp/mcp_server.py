#!/usr/bin/env python3
"""
Bilibili MCP Server
B站数据采集 MCP 服务，支持 OpenClaw / Claude Code / Cursor / Cline

功能：搜索视频、抓取评论、获取字幕、弹幕、回复评论
首次运行需扫码登录B站，凭证自动保存复用
"""

# ⭐ 这个文件是从上游 AGI_Ananas/bilibili-mcp（MIT，见同目录 LICENSE）vendor 进来的。
#    本插件在它上面只加了下面这几处 —— **将来重新 vendor 时，这几处要原样补回来**（漏一处就少一道闸 ✗）：
#      ① `_ALLOWED` + `tool()` 白名单替身：工具按名单注册，名单外的连名字都不出现（见下）
#      ② `load_credential` 读取容错 + encoding="utf-8" + isinstance(data, dict) 校验
#      ③ 登录成功后凭证**原子写**（先写 .tmp 再 os.replace）
#      ④ `bili_comments` 把抓取异常带进返回（风控 -412 不再伪装成"这条视频 0 条评论"）
#      ⑤ `bili_reply` 回执带上 `rpid` / `rpid_str` / `root` / `parent`（判重表与评论复核要用）
#      ⑥ `bili_received_replies` 按真机结构拍平（root_rpid / reply_rpid / said / my_comment）
#      ⑦ `bili_dm_list` / `bili_dm_thread`：私信收件箱与往来（自动回私信要能先看见）
#      ⑧ `bili_my_notices`：点赞 / @ 通知拍平（原来 `bili_received_at_and_likes` 直接吐原始嵌套，
#         一层套一层根本读不动，模型只能"看到了但不知道谁赞了什么"）
#      ⑨ `bili_reply_opus`：动态（opus）下面的评论回复。**动态没有 BV 号**，走
#         `Dynamic(dynamic_id).get_info()` → `item.basic.comment_id_str` + `comment_type`
#         这两个字段才拿得到真正能评论的 oid 和 type（2026-10-20 真机验过：type=11 图文动态）。
#         `bili_received_replies` 里 business="动态" 的那类通知就靠它回。
import asyncio
import json
import base64
import os
import sys
import tempfile
from pathlib import Path
from functools import wraps
from pydantic import StrictInt, StrictStr
from mcp.server.fastmcp import FastMCP

# Strict union prevents Pydantic from accepting bool/float via implicit int coercion.
IdInput = StrictStr | StrictInt

from bilibili_api import video, search, comment, Credential, dynamic, opus
from bilibili_api import hot, rank, user, session, favorite_list
from bilibili_api.video_uploader import (
    VideoUploader, VideoUploaderPage, VideoMeta, Lines,
)
from bilibili_api.utils.picture import Picture
from bilibili_api.login_v2 import QrCodeLogin, QrCodeLoginEvents

# ========== 初始化 ==========

CRED_FILE = Path(__file__).parent / "bili_credential.json"

mcp = FastMCP("bilibili-mcp")

# ⭐ 工具白名单（2026-10-17 审查里的 H3）：宿主通过 overlay 的 env 下发 BILI_MCP_TOOLS（逗号分隔）。
#    · 不给这个变量 ⇒ **全放**（手工跑、或老配置，行为一点不变 ✓）
#    · 给了 ⇒ 只注册名单里的；不在名单里的工具**连名字都不会出现在 list_tools 里**，
#      模型那边等于根本不存在 —— 这才是真的闸门（光靠提示词说"别用"不算）✓
_ALLOWED = {t.strip() for t in os.environ.get("BILI_MCP_TOOLS", "").split(",") if t.strip()}


def tool():
    """@tool() 的替身：白名单里没有这个函数名，就原样返回、**不注册**。"""
    def deco(fn):
        if _ALLOWED and fn.__name__ not in _ALLOWED:
            return fn
        @wraps(fn)
        async def lossless_output(*args, **kwargs):
            value = await fn(*args, **kwargs)
            if isinstance(value, str):
                try:
                    value = json.loads(value)
                except (TypeError, ValueError):
                    return value
            # Every external ID, including nested raw SDK fallbacks, leaves Python as a string.
            return json.dumps(stringify_ids(value), ensure_ascii=False)
        return mcp.tool()(lossless_output)
    return deco


# ⭐⭐ 跨进程永久判重账本（2026-10-21 恢复）：runtime_guard.py 用 SQLite 记账，
#    「刷过的视频」「回过的评论 / 动态评论 / 私信」重启也不丢，而且**两个进程同时跑也只有一个能发出去**。
#    以前这些只写在 state.json / seen.md 里 —— 那是「提醒」，不是「保证」：
#    并发时两边都看到"没记过"就都发了，风控 -352 就是这么来的。
#
#    三个小工具的分工（下面每个工具都按这三步走）：
#      _get_runtime_guard()  → 本进程的账本句柄（懒加载，全进程一份）
#      _guarded_send(...)    → 占坑 → 真发 → 按回执落账（sent / rejected / unknown）
#      _guard_blocked(...)   → 占坑失败时该怎么回话（明确做过 / 上次结果不明 / 别人正在做）
try:
    # ⚠️ 这里**必须把用到的符号一起 import**（2026-10-21 事故：只 import 了 RuntimeGuard，
    #    于是 bili_reply / 私信 / 动态评论 全在 `key_*_reply` 上抛 NameError，
    #    表现是「评论、私信都发不出去」，而读评论不受影响）。
    from runtime_guard import (  # 同目录（家目录 bili-duty 里，由 ensureHomeFiles 铺过来）
        RuntimeGuard, key_video_reply, key_opus_reply, legacy_opus_keys, cross_channel_keys,
        key_dm_reply, legacy_dm_keys, key_moment, normalize_id, stringify_ids,
    )
except ImportError:  # 兜底：以模块方式跑时把本文件目录塞进 sys.path 再试一次
    import sys as _sys
    _sys.path.insert(0, str(Path(__file__).resolve().parent))
    from runtime_guard import (
        RuntimeGuard, key_video_reply, key_opus_reply, legacy_opus_keys, cross_channel_keys,
        key_dm_reply, legacy_dm_keys, key_moment, normalize_id, stringify_ids,
    )

# 单次字幕抓取的最长等待（秒）。超时 = 结果不明 ⇒ 但读是幂等的，超时要把坑退掉好重试。
READ_TIMEOUT_SECONDS = 180

_RUNTIME_GUARD = None


def _get_runtime_guard():
    """本进程的判重账本（懒加载）。家目录 = 本文件所在目录（凭证、state.json 都在这儿）。"""
    global _RUNTIME_GUARD
    if _RUNTIME_GUARD is None:
        _RUNTIME_GUARD = RuntimeGuard(Path(__file__).resolve().parent)
    return _RUNTIME_GUARD


def _guard_blocked(reservation, kind="send", why=""):
    """占坑失败时的话术。**必须说实话**：账本说「做过了」就是做过了，说「上次不明」就别自动重试。"""
    status = str(reservation.get("status") or "sent")
    at = str(reservation.get("at") or "")
    if status == "paced":
        details = {name: reservation[name] for name in ("reason", "pace_kind", "retry_at", "retryAt",
                   "wait_ms", "waitMs", "wait_seconds", "waitSec", "used", "cap") if name in reservation}
        out = {"success": False, "already_replied": False, "retry_blocked": False,
               "guard_status": "not_sent", "blocked": True, "pace": True, **details,
               "error": "共享节奏闸暂时拦住这次发送；到 retry_at 后再处理，不要连续试探",
               "hint": "GUI 与 headless 共用这一底线。等待期间先做读取、整理等不发送的工作。"}
        if reservation.get("reason") == "quota":
            out.update(limit_reached=True, limit_kind="comment")
        return json.dumps(out, ensure_ascii=False)
    if kind == "read":
        if status == "pending":
            message = "另一个进程正在取这条字幕，先看其他候选，完成后可从缓存补查"
        else:
            message = "这条已经刷过了（永久账本里有，重启也不会丢）—— 换一条"
        out = {
            "already_seen": status == "seen",
            "seen_recorded": False,
            "seen_at": at,
            "guard_status": status,
            "message": message,
            "hint": "已读标记用于选片去重，不禁止补查原文。读取正在进行时先处理其他候选，不要连续轮询。",
            "next_action": "read-another-candidate",
        }
        if reservation.get("title"):
            out["title"] = reservation.get("title")
        return json.dumps(stringify_ids(out), ensure_ascii=False)
    if status == "unknown":
        return json.dumps({
            "success": False, "already_replied": True, "retry_blocked": True,
            "guard_status": "unknown", "seen_at": at,
            "slot_key": reservation.get("key", ""),
            "error": "上一次发出去的结果不确定（超时 / 回执不明）—— 不许自动重发",
            "hint": ("先自己去评论区 / 私信里看一眼到底发出去没有；**确认没发出去**后，用 "
                     "bili_guard_status(release=['这条的 slot_key']) 人工解除 unknown 槽位（P1-2），再重试"),
        }, ensure_ascii=False)
    if status == "pending":
        return json.dumps({
            "success": False, "already_replied": True, "retry_blocked": False,
            "guard_status": "pending", "seen_at": at,
            "error": why or "另一个进程正在发同一条，这一轮别再发",
            "hint": "并发撞车时只有一边能发出去 —— 这一轮跳过它",
        }, ensure_ascii=False)
    return json.dumps({
        "success": False, "already_replied": True, "retry_blocked": False,
        "guard_status": status, "seen_at": at,
        "error": why or "这件事已经做过了（永久账本里有）",
        "hint": "已经回过了，别再回一遍 —— 重复发言最容易触发风控",
    }, ensure_ascii=False)


# P3-46: 守卫库被锁（SQLite busy>15s）时的统一 fail-closed 话术，措辞对齐 bili_subtitle
# 的「判重账本不可用」兜底回执 —— 原始 traceback 绝不能直接漏给模型。
_GUARD_LOCKED_ERROR = "判重账本暂不可用（可能被锁），先别重发；稍后用 bili_guard_status 核对坑位状态"


def _guard_unavailable(exc) -> str:
    """占坑阶段守卫异常 → JSON 错误回执（此时还没发任何东西，可以稍后重试）。"""
    return json.dumps({"success": False, "error": _GUARD_LOCKED_ERROR,
                       "detail": f"{type(exc).__name__}: {exc}",
                       "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)


async def _guarded_send(guard, reservation, runner, record=None):
    """在**已经占好坑**的前提下真正发出去，并如实落账。

    返回 {"guard_status": "sent"|"rejected"|"unknown", "error", "retry_blocked", "result", "code"}
      sent     接口明确回了成功 ⇒ 记账为 sent
      rejected 接口明确拒绝（风控 / 未登录 / 无权限）⇒ 释放坑位，可以稍后重试
      unknown  超时 / 网络断 / 回执不明 / 被取消 ⇒ **坑位留着**，下次直接拦住，绝不自动重发

    ⚠️ 判据只看 `code` 在不在拒绝码表里，**不做 isinstance 判断**：
       不同版本的 bilibili_api 抛的异常类不一样，靠类名认会漏。
       重复发言比漏发糟得多 —— 漏发下一轮还能补，重复发言是当场掉信誉、还可能直接撞风控。
    """
    reject_codes = (-101, -102, -111, -352, -400, -403, -404, -412, -509, -799, 49044, 12006, 12014)
    # 12014 = 已达到当前评论发送上限（额度用完，服务器明确没发出去）；
    # 12006 = 没有该评论（对方自己删了）；
    # 49044 = 无评论动图发送权限（带 gif 配图被 B站 明确拒了，评论没发出去）。
    # 这些都是「确定没发出去」，必须释放坑位，否则会被当成 unknown 永久封死同一条
    # 评论的重试机会 —— 10-21 踩过 12006 的坑；11-07 又实测踩了 49044：一次 gif 配图
    # 被拒之后，那条视频的评论坑位被标成 unknown，改成纯文字重发也被拦，
    # 视频从此永远欠着一条评论（还顺手把「自动配图 80%」打成了「几乎没图」）。
    quota_codes = (12014,)

    def _code_of(value):
        try:
            return int(value) if value is not None else None
        except (TypeError, ValueError):
            return None

    def _rejected(error, result, code):
        try:
            pace = guard.reject_send(reservation, code)
        except Exception as exc:
            # P3-46: 拒绝落账失败（库被锁）不能裸抛 —— 事务已回滚、坑位留在 pending 正好挡重发，
            # 回执转 fail-closed（guard_status=unknown ⇒ 调用方会回「别自动重发」的话术）。
            return {"guard_status": "unknown", "error": _GUARD_LOCKED_ERROR, "retry_blocked": True,
                    "result": result, "code": code, "ledger_detail": f"{type(exc).__name__}: {exc}"}
        out = {"guard_status": "rejected", "error": error, "retry_blocked": False,
               "result": result, "code": code}
        if code == 49044:
            out["hint"] = ("这个账号没有「评论动图」权限（49044），这次**没发出去**，坑位已释放。"
                           "把动图（gif）换成静态图（jpg/png）或干脆纯文字，就可以重发。")
        if not pace.get("allowed", True):
            out.update({name: pace[name] for name in ("pace", "reason", "pace_kind", "retry_at", "retryAt",
                        "wait_ms", "waitMs", "wait_seconds", "waitSec") if name in pace})
        if code in quota_codes:
            out["limit_reached"] = True
            out["limit_kind"] = "comment"
        return out

    try:
        result = await runner()
    except asyncio.CancelledError:
        # 被取消 = 请求很可能已经到 B站 了 ⇒ 只能记 unknown
        guard.mark_unknown(reservation, record)
        raise
    except Exception as exc:
        code = _code_of(getattr(exc, "code", None))
        if code in reject_codes:
            return _rejected(str(exc), None, code)
        guard.mark_unknown(reservation, record)
        return {"guard_status": "unknown", "error": str(exc), "retry_blocked": True,
                "result": None, "code": code}

    if isinstance(result, dict) and result.get("success") is False:
        code = _code_of(result.get("code"))
        if code in reject_codes:
            return _rejected(str(result.get("error") or "接口明确拒绝"), result, code)
        guard.mark_unknown(reservation, record)
        return {"guard_status": "unknown", "error": str(result.get("error") or "没有确定的回执"),
                "retry_blocked": True, "result": result, "code": code}

    try:
        guard.commit_send(reservation, record)
    except Exception as exc:
        # P3-46: 落账失败（库被锁 >15s）不能裸抛 —— 发送本身可能已成功，坑位留在 pending
        # 挡住重发；回执转 fail-closed JSON 并指引去 bili_guard_status 核对，而不是 traceback。
        return {"guard_status": "unknown", "error": _GUARD_LOCKED_ERROR, "retry_blocked": True,
                "result": result, "code": None, "ledger_detail": f"{type(exc).__name__}: {exc}"}
    return {"guard_status": "sent", "error": "", "retry_blocked": False, "result": result, "code": None,
            "pace_token": reservation.get("token", "")}


def ts_to_day(ts) -> str:
    """unix 秒 → 本地时区 YYYY-MM-DD；拿不到给空串。

    ⭐ 模块级（原来只在 bili_search 里当局部闭包，别的工具想用只能各写一遍）。
      新加的 bili_rank / bili_user_videos 都要把 created/pubdate 变成人能读的日期 ——
      光给一个 1792438295 模型根本判断不出"这是不是近七天的"，等于白给。
    """
    from datetime import datetime
    try:
        return datetime.fromtimestamp(int(ts)).strftime("%Y-%m-%d") if ts else ""
    except (TypeError, ValueError, OSError, OverflowError):
        return ""


def _days_ago(ts) -> int | None:
    """unix 秒 → 几天前（0 = 今天，1 = 昨天，…）。拿不到给 None。

    ⭐ 比日期字符串更直接：模型看「days_ago: 3」立刻知道在不在"近七天"里，
       不用自己做日期减法（那正是它容易算错的地方）。
    """
    from datetime import datetime
    try:
        if not ts:
            return None
        delta = datetime.now() - datetime.fromtimestamp(int(ts))
        return max(0, int(delta.total_seconds() // 86400))
    except (TypeError, ValueError, OSError, OverflowError):
        return None


def load_credential() -> Credential:
    """从文件加载凭证"""
    if not CRED_FILE.exists():
        return None
    try:
        with open(CRED_FILE, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        # ⚠️ 文件写坏一次（上一次写被打断）会让**所有**工具一起 JSONDecodeError：
        #    这里退化成「没登录」，重新扫一次码就能恢复。（2026-10-16 审查修）
        print(f"[bili-mcp] 凭证读不了（{type(e).__name__}: {e}）：{CRED_FILE}", file=sys.stderr)
        return None
    if not isinstance(data, dict):
        return None
    return Credential(
        sessdata=data.get("sessdata", ""),
        bili_jct=data.get("bili_jct", ""),
        buvid3=data.get("buvid3") or "",
        dedeuserid=data.get("dedeuserid", ""),
    )


# ========== 登录会话（进程级缓存） ==========

_login_session: QrCodeLogin | None = None


def get_cred() -> Credential:
    """获取凭证，未登录时引导用户调用 bili_login"""
    cred = load_credential()
    if not cred:
        raise Exception("未登录B站！请先调用 bili_login 工具获取登录二维码，让用户扫码登录。")
    return cred


async def _self_mid(cred) -> int:
    """自己的 UID；取不到给 0（只用来标「这条是我自己发的」，不该因此让整个工具失败）"""
    try:
        info = await user.get_self_info(credential=cred) or {}
        return int(info.get("mid") or 0)
    except Exception:
        return 0


# ========== Tool: 扫码登录（生成二维码） ==========

@tool()
async def bili_login() -> str:
    """
    生成B站登录二维码，返回二维码图片（base64）供用户扫码。
    用户扫码后，调用 bili_login_check 检查登录状态。

    Returns:
        包含二维码base64图片数据的JSON，前端可直接渲染为图片展示给用户
    """
    global _login_session

    # 如果已有凭证，直接返回
    cred = load_credential()
    if cred:
        return json.dumps({
            "status": "already_logged_in",
            "message": "已登录B站，无需重复登录",
        }, ensure_ascii=False)

    # 生成新的登录会话
    _login_session = QrCodeLogin()
    await _login_session.generate_qrcode()

    # 获取二维码图片的 base64（无损PNG）
    pic = _login_session.get_qrcode_picture()
    img_base64 = base64.b64encode(pic.content).decode("utf-8")

    # 保存二维码图片到项目根目录
    qr_file = Path(__file__).parent / "qrcode_login.png"
    with open(qr_file, "wb") as f:
        f.write(pic.content)

    # 获取终端文本版二维码（纯文本客户端备用）
    terminal_qr = _login_session.get_qrcode_terminal()

    # 获取原始扫码URL（用户也可以手动在B站App打开）
    qr_url = getattr(_login_session, "_QrCodeLogin__qr_link", "")

    return json.dumps({
        "status": "qrcode_ready",
        "message": "请用B站App扫描二维码登录（180秒内有效）",
        "qrcode_image": f"data:image/png;base64,{img_base64}",
        "qrcode_file": str(qr_file),
        "qrcode_terminal": terminal_qr,
        "qrcode_url": qr_url,
        "next_step": "用户扫码后，请调用 bili_login_check 检查登录状态",
    }, ensure_ascii=False)


# ========== Tool: 检查登录状态 ==========

@tool()
async def bili_login_check() -> str:
    """
    检查B站扫码登录状态。在用户扫码后调用此工具。
    如果返回 "scanning" 或 "confirming"，请等待几秒后再次调用。
    如果返回 "done"，登录成功，可以使用其他工具了。
    如果返回 "timeout"，需要重新调用 bili_login 生成新二维码。

    Returns:
        当前登录状态
    """
    global _login_session

    if not _login_session:
        # 没有登录会话，检查是否已登录
        cred = load_credential()
        if cred:
            return json.dumps({
                "status": "already_logged_in",
                "message": "已登录B站",
            }, ensure_ascii=False)
        return json.dumps({
            "status": "no_session",
            "message": "没有进行中的登录，请先调用 bili_login 生成二维码",
        }, ensure_ascii=False)

    state = await _login_session.check_state()

    if state == QrCodeLoginEvents.SCAN:
        return json.dumps({
            "status": "scanning",
            "message": "已扫码，等待用户在手机上确认...",
            "next_step": "请等待3秒后再次调用 bili_login_check",
        }, ensure_ascii=False)

    elif state == QrCodeLoginEvents.CONF:
        return json.dumps({
            "status": "confirming",
            "message": "用户已确认，正在处理...",
            "next_step": "请等待2秒后再次调用 bili_login_check",
        }, ensure_ascii=False)

    elif state == QrCodeLoginEvents.TIMEOUT:
        _login_session = None
        # 清理二维码文件（P3-47: Windows 下 PNG 被看图程序占用会 PermissionError，别让它炸回执）
        qr_file = Path(__file__).parent / "qrcode_login.png"
        if qr_file.exists():
            try:
                qr_file.unlink()
            except OSError as e:
                print(f"[bili-mcp] 二维码文件删不掉（{type(e).__name__}: {e}）：{qr_file}", file=sys.stderr)
        return json.dumps({
            "status": "timeout",
            "message": "二维码已过期，请重新调用 bili_login 生成新二维码",
        }, ensure_ascii=False)

    elif state == QrCodeLoginEvents.DONE:
        # 登录成功，保存凭证
        cred = _login_session.get_credential()
        # ⚠️ 原子写：原来直接 open(w) 先截断再 dump，写到一半被打断就毁掉旧凭证，
        #    此后所有工具都读不了。（2026-10-16 审查修）
        tmp_cred = CRED_FILE.with_name(CRED_FILE.name + ".tmp")
        with open(tmp_cred, "w", encoding="utf-8") as f:
            json.dump({
                "sessdata": cred.sessdata,
                "bili_jct": cred.bili_jct,
                "buvid3": cred.buvid3,
                "dedeuserid": cred.dedeuserid,
            }, f)
        os.replace(tmp_cred, CRED_FILE)
        _login_session = None
        # 清理二维码文件（P3-47: 删失败只记 stderr —— DONE 分支反复重入比带着孤儿 PNG 重坏了）
        qr_file = Path(__file__).parent / "qrcode_login.png"
        if qr_file.exists():
            try:
                qr_file.unlink()
            except OSError as e:
                print(f"[bili-mcp] 二维码文件删不掉（{type(e).__name__}: {e}）：{qr_file}", file=sys.stderr)
        return json.dumps({
            "status": "done",
            "message": "登录成功！凭证已保存，现在可以使用所有B站功能了",
        }, ensure_ascii=False)

    return json.dumps({
        "status": "unknown",
        "message": f"未知状态: {state}",
    }, ensure_ascii=False)


# ========== Tool: 登录状态查询 ==========

@tool()
async def bili_check_credential() -> str:
    """
    检查当前B站登录凭证是否有效

    Returns:
        登录状态信息
    """
    cred = load_credential()
    if not cred:
        return json.dumps({
            "logged_in": False,
            "message": "未登录，请调用 bili_login 进行扫码登录",
        }, ensure_ascii=False)

    # 尝试用凭证请求一下，验证是否过期
    try:
        my_info = await user.User(
            uid=int(cred.dedeuserid), credential=cred
        ).get_user_info()
        return json.dumps({
            "logged_in": True,
            "uid": cred.dedeuserid,
            "username": my_info.get("name", ""),
            "message": "凭证有效",
        }, ensure_ascii=False)
    except Exception as e:
        return json.dumps({
            "logged_in": False,
            "message": f"凭证可能已过期: {str(e)}，请重新调用 bili_login 登录",
        }, ensure_ascii=False)


# ========== Tool 1: 搜索视频 ==========

@tool()
async def bili_search(keyword: str, num: int = 10, order: str = "totalrank", days: int = 0, page: StrictInt = 1) -> str:
    """
    搜索B站视频

    Args:
        keyword: 搜索关键词，如"AI Agent"、"大模型教程"
        num: 返回视频数量，默认10，最大50
        order: 排序方式 totalrank=综合 click=播放量 pubdate=最新 dm=弹幕
        days: 只看最近几天发布的（0=不限）
        page: 搜索页码，1至50，默认1；同一关键词可翻下一页找新候选
    
    Returns:
        JSON格式的视频列表，包含标题、BV号、播放量、评论数、UP主、发布时间等
    """
    from datetime import datetime

    if type(page) is not int or not 1 <= page <= 50:
        return json.dumps({"ok": False, "error": "page 需要1至50之间的整数"}, ensure_ascii=False)

    def _pubdate_str(ts) -> str:
        """unix 秒 → 本地时区 YYYY-MM-DD；拿不到给空串。"""
        try:
            return datetime.fromtimestamp(int(ts)).strftime("%Y-%m-%d") if ts else ""
        except (TypeError, ValueError, OSError, OverflowError):
            return ""

    order_map = {
        "totalrank": search.OrderVideo.TOTALRANK,
        "click": search.OrderVideo.CLICK,
        "pubdate": search.OrderVideo.PUBDATE,
        "dm": search.OrderVideo.DM,
    }
    order_enum = order_map.get(order, search.OrderVideo.TOTALRANK)

    result = await search.search_by_type(
        keyword=keyword,
        search_type=search.SearchObjectType.VIDEO,
        page=page,
        order_type=order_enum,
    )

    videos = []
    for item in result.get("result", [])[:num]:
        title = item.get("title", "").replace('<em class="keyword">', "").replace("</em>", "")
        try:
            pubdate = int(item.get("pubdate", 0) or 0)
        except (TypeError, ValueError):
            pubdate = 0
        videos.append({
            "bvid": item.get("bvid", ""),
            "aid": item.get("aid", 0),
            "title": title,
            "author": item.get("author", ""),
            "play": item.get("play", 0),
            "review": item.get("review", 0),
            "danmaku": item.get("video_review", 0),
            "duration": item.get("duration", ""),
            "description": item.get("description", "")[:200],
            # ⭐ 新增（老字段一个没删）：上游要按「近 N 天」筛，就必须拿到发布时间
            "pubdate": pubdate,
            "pubdate_str": _pubdate_str(pubdate),
            "author_mid": item.get("mid", item.get("author_mid", 0)) or 0,
            "is_union_video": item.get("is_union_video", 0),
        })

    filtered_out_all = False
    hint = ""
    if days > 0:
        cutoff = int(datetime.now().timestamp()) - days * 86400
        kept = [v for v in videos if v["pubdate"] and v["pubdate"] >= cutoff]
        if kept:
            videos = kept
        else:
            # 一条都不剩时别返回空列表了事：给兜底结果 + 明确标记，否则上游会把「没搜到」当「没新闻」
            filtered_out_all = True
            videos = videos[:min(num, 5)]
            hint = f"近 {days} 天没有匹配的，下面是综合排序的兜底结果"

    def _count(value):
        if isinstance(value, bool):
            return None
        if isinstance(value, int) and value >= 0:
            return value
        if isinstance(value, str) and value.isdigit():
            return int(value)
        return None

    # Do not infer exhaustion from our num/date filtering or a short result list.
    # Unknown platform pagination remains null rather than claiming another page exists.
    total_pages = _count(result.get("numPages"))
    total_results = _count(result.get("numResults"))
    page_size = _count(result.get("pagesize", result.get("page_size")))
    has_more = None
    if total_pages is not None:
        has_more = page < min(total_pages, 50)
    elif total_results == 0:
        has_more = False
    elif total_results is not None and page_size:
        has_more = page < 50 and page * page_size < total_results
    out = {"keyword": keyword, "count": len(videos), "days": days, "page": page,
           "has_more": has_more, "videos": videos}
    if filtered_out_all:
        out["filtered_out_all"] = True
        out["hint"] = hint
    return json.dumps(stringify_ids(out), ensure_ascii=False)


# ========== Tool 2: 获取评论 ==========

@tool()
async def bili_comments(bvid: str, num: int = 30) -> str:
    """
    获取B站视频的热门评论

    Args:
        bvid: 视频BV号，如"BV1uNk1YxEJQ"
        num: 获取评论数量，默认30
    
    Returns:
        JSON格式的评论列表，包含用户名、评论内容、点赞数、回复数
    """
    cred = get_cred()
    v = video.Video(bvid=bvid, credential=cred)
    info = await v.get_info()
    aid = info["aid"]

    comments = []
    page = 1
    fetch_error = None
    while len(comments) < num:
        try:
            resp = await comment.get_comments(
                oid=aid,
                type_=comment.CommentResourceType.VIDEO,
                page_index=page,
                order=comment.OrderType.LIKE,
                credential=cred,
            )
            replies = resp.get("replies") or []
            if not replies:
                break

            for r in replies:
                member = r.get("member", {})
                content = r.get("content", {})
                c = {
                    "rpid": r.get("rpid", 0),
                    "user": member.get("uname", ""),
                    "content": content.get("message", ""),
                    "like": r.get("like", 0),
                    "reply_count": r.get("rcount", 0),
                    "time": r.get("ctime", 0),
                }
                # 🎭 小表情元数据（[doge] 这类码 → 图片URL + 尺寸）：鱼看到合适的可以自己收进表情库
                emotes = content.get("emote") or {}
                if isinstance(emotes, dict) and emotes:
                    c["emotes"] = {
                        name: {"url": (meta.get("url") or ""), "size": meta.get("size", 1)}
                        for name, meta in emotes.items() if isinstance(meta, dict) and meta.get("url")
                    }
                # 🖼️ 图片评论（别人贴的图也是收集素材，只给地址不下载）
                pics = content.get("pictures") or []
                if isinstance(pics, list) and pics:
                    c["images"] = [
                        {"url": p.get("img_src", ""), "w": p.get("img_width"), "h": p.get("img_height")}
                        for p in pics if isinstance(p, dict) and p.get("img_src")
                    ]
                # 子评论
                sub_replies = []
                for sub in (r.get("replies") or [])[:2]:
                    sub_content = sub.get("content", {})
                    sub_item = {
                        "user": sub.get("member", {}).get("uname", ""),
                        "content": sub_content.get("message", ""),
                        "like": sub.get("like", 0),
                    }
                    sub_emotes = sub_content.get("emote") or {}
                    if isinstance(sub_emotes, dict) and sub_emotes:
                        sub_item["emotes"] = {
                            name: {"url": (meta.get("url") or ""), "size": meta.get("size", 1)}
                            for name, meta in sub_emotes.items() if isinstance(meta, dict) and meta.get("url")
                        }
                    sub_pics = sub_content.get("pictures") or []
                    if isinstance(sub_pics, list) and sub_pics:
                        sub_item["images"] = [
                            {"url": p.get("img_src", ""), "w": p.get("img_width"), "h": p.get("img_height")}
                            for p in sub_pics if isinstance(p, dict) and p.get("img_src")
                        ]
                    sub_replies.append(sub_item)
                if sub_replies:
                    c["top_replies"] = sub_replies
                comments.append(c)

            page += 1
            await asyncio.sleep(0.5)
        except Exception as e:
            # ⚠️ 抓取失败（风控 -412 / 网络错）不能吞成「这条视频 0 条评论」：
            #    调用方必须能分辨「真没评论」和「没抓到」，否则日报静默失真。（2026-10-16 审查修）
            fetch_error = f"{type(e).__name__}: {e}"
            break

    out = {"bvid": bvid, "count": len(comments[:num]), "comments": comments[:num]}
    if fetch_error:
        out["error"] = fetch_error
    return json.dumps(stringify_ids(out), ensure_ascii=False)


# ========== Tool 3: 获取字幕 ==========

async def _fetch_subtitle(bvid: str, with_time: bool = False) -> str:
    """真正去 B站 抓字幕（只有网络这一段）。

    ⭐ 2026-10-21 拆出来的：判重那道闸必须在**打网络之前**占坑，
       所以「占坑 → 抓 → 落账」只能分三步写；抓取单独成函数，测试才能把网络整段换成假的。
    """
    cred = get_cred()
    v = video.Video(bvid=bvid, credential=cred)

    info = await v.get_info()
    cid = info.get("cid", 0)
    if not cid and info.get("pages"):
        cid = info["pages"][0].get("cid", 0)

    if not cid:
        return json.dumps({"error": "无法获取cid"}, ensure_ascii=False)

    subtitle_list = await v.get_subtitle(cid=cid)
    subtitles = subtitle_list.get("subtitles", [])

    if not subtitles:
        return json.dumps({"message": "该视频没有字幕"}, ensure_ascii=False)

    # 优先AI中文字幕
    target = None
    for s in subtitles:
        if s.get("lan") in ["ai-zh", "zh-CN", "zh"]:
            target = s
            break
    if not target:
        target = subtitles[0]

    # 下载字幕
    import aiohttp
    sub_url = target.get("subtitle_url", "")
    if sub_url.startswith("//"):
        sub_url = "https:" + sub_url
    # 有些 up 主上传的字幕给的是 http://，B站强制 https（走 http 会 403）
    if sub_url.startswith("http://"):
        sub_url = "https://" + sub_url[7:]

    async with aiohttp.ClientSession() as session:
        async with session.get(sub_url) as resp:
            sub_data = await resp.json()

    body = sub_data.get("body", []) or []

    def _fmt_ts(sec) -> str:
        """秒 → mm:ss.d（分钟两位、秒两位、保留 1 位小数）。"""
        try:
            total = float(sec)
        except (TypeError, ValueError):
            total = 0.0
        if total < 0:
            total = 0.0
        m = int(total // 60)
        s = total - m * 60
        return f"{m:02d}:{s:04.1f}"

    # ⚠️ 空白分段不算数：B站 有些字幕 body 整段都是 "   "（占位）。
    #    那种「看着有字幕」其实是空的 —— 记成「刷过」就等于白刷一条，
    #    而且会让它下轮永远不再重读（永久账本不裁剪）。
    segs = []
    for item in body:
        content = str(item.get("content") or "")
        if not content.strip():
            continue
        try:
            t = float(item.get("from", 0) or 0)
        except (TypeError, ValueError):
            t = 0.0
        try:
            to = float(item.get("to", 0) or 0)
        except (TypeError, ValueError):
            to = 0.0
        segs.append({"t": t, "to": to, "s": content})

    out = {
        "bvid": bvid,
        "title": info.get("title", ""),
        "language": target.get("lan_doc", ""),
        "segments": len(segs),
        "duration": segs[-1]["to"] if segs else 0.0,
        "text": "\n".join(x["s"] for x in segs),
    }
    if with_time:
        out["segments_detail"] = segs
        out["text"] = "\n".join(f"[{_fmt_ts(x['t'])}] {x['s']}" for x in segs)
    return json.dumps(stringify_ids(out), ensure_ascii=False)


def _subtitle_view(payload, with_time, *, cached=False):
    """Render both timestamp modes from the same cached, public source snapshot."""
    out = dict(payload)
    segments = payload.get("segments_detail")
    if isinstance(segments, list) and segments:
        text = []
        for item in segments:
            content = str(item.get("s") or "") if isinstance(item, dict) else ""
            if not content.strip():
                continue
            try:
                second = max(0.0, float(item.get("t") or 0))
            except (TypeError, ValueError):
                second = 0.0
            prefix = f"[{int(second // 60):02d}:{second % 60:04.1f}] " if with_time else ""
            text.append(prefix + content)
        out["text"] = "\n".join(text)
    if not with_time:
        out.pop("segments_detail", None)
    out.update(cached=cached, seen_recorded=not cached, already_seen=cached)
    if cached:
        out["hint"] = "这是上次实际取得的字幕快照，可补查时间点；不会重复抓取或增加新看片数。"
    return out


@tool()
async def bili_subtitle(bvid: str, with_time: bool = False) -> str:
    """
    获取B站视频的AI字幕（语音转文字）

    Args:
        bvid: 视频BV号，如"BV1uNk1YxEJQ"
        with_time: 是否带上时间戳（True 时 text 每行前缀 [mm:ss.d]，并返回 segments_detail）

    Returns:
        视频的完整字幕文本（含 duration；with_time=True 时含时间戳与分段时间轴）。
        已读视频优先返回本地字幕快照，可补查时间点；缺少快照时取一次原文。
        永久历史只用于选片去重，读请求仍有跨进程单飞租约。
    """
    guard = _get_runtime_guard()
    try:
        cached = guard.cached_subtitle(bvid)
        if cached is not None:
            return json.dumps(_subtitle_view(cached, with_time, cached=True), ensure_ascii=False)
        reservation = guard.reserve_subtitle(bvid)
    except Exception as e:
        return json.dumps({"error": f"判重账本不可用，先不抓字幕：{e}"}, ensure_ascii=False)
    if not reservation.get("allowed"):
        return _guard_blocked(reservation, "read")

    try:
        # Another reader may have published between our first cache lookup and this lease.
        cached = guard.cached_subtitle(bvid)
        if cached is not None:
            guard.release(reservation)
            return json.dumps(_subtitle_view(cached, with_time, cached=True), ensure_ascii=False)
        # Always keep the timeline so a later with_time=True needs no second network read.
        raw = await asyncio.wait_for(_fetch_subtitle(bvid, True), timeout=READ_TIMEOUT_SECONDS)
    except BaseException:
        # 读是幂等的：超时 / 出错都该把坑退掉，下次还能重试
        guard.release(reservation)
        raise

    payload = raw
    if isinstance(raw, str):
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = None
    if not isinstance(payload, dict):
        guard.release(reservation)
        return raw if isinstance(raw, str) else json.dumps({"error": "字幕返回看不懂"}, ensure_ascii=False)

    try:
        count = int(payload.get("segments") or 0)
    except (TypeError, ValueError):
        count = 0
    if payload.get("error") or payload.get("message") or (count <= 0 and not str(payload.get("text") or "").strip()):
        # 没拿到内容 ⇒ 不算「刷过」，把坑退掉（下次还能重试）
        guard.release(reservation)
        return json.dumps(payload, ensure_ascii=False)

    payload["bvid"] = bvid
    try:
        stored = guard.commit_subtitle(reservation, payload)
    except Exception:
        guard.release(reservation)
        raise
    out = _subtitle_view(payload, with_time)
    out["cache_stored"] = stored
    return json.dumps(out, ensure_ascii=False)


# ========== Tool 4: 获取弹幕 ==========

@tool()
async def bili_danmaku(bvid: str, num: int = 100) -> str:
    """
    获取B站视频的弹幕

    Args:
        bvid: 视频BV号
        num: 获取弹幕数量，默认100
    
    Returns:
        弹幕列表，包含弹幕文本和出现时间
    """
    cred = get_cred()
    v = video.Video(bvid=bvid, credential=cred)

    danmakus = await v.get_danmakus(page_index=0)
    result = []
    for d in danmakus[:num]:
        result.append({
            "text": d.text,
            "time": d.dm_time,
        })

    return json.dumps({"bvid": bvid, "count": len(result), "danmakus": result}, ensure_ascii=False)


# ========== Tool 5: 视频详情 ==========

@tool()
async def bili_video_info(bvid: str) -> str:
    """
    获取B站视频的详细信息

    Args:
        bvid: 视频BV号
    
    Returns:
        视频标题、描述、UP主、播放量、评论数、收藏数等详细数据
    """
    cred = get_cred()
    v = video.Video(bvid=bvid, credential=cred)
    info = await v.get_info()
    stat = info.get("stat", {})

    from datetime import datetime

    try:
        pubdate = int(info.get("pubdate", 0) or 0)
    except (TypeError, ValueError):
        pubdate = 0
    pubdate_str = ""
    if pubdate:
        try:
            pubdate_str = datetime.fromtimestamp(pubdate).strftime("%Y-%m-%d")
        except (ValueError, OSError, OverflowError):
            pubdate_str = ""

    pages = info.get("pages", []) or []
    pages_detail = []
    if len(pages) > 1:
        pages_detail = [{
            "cid": p.get("cid", 0),
            "page": p.get("page", 0),
            "part": p.get("part", ""),
            "duration": p.get("duration", 0),
        } for p in pages]

    return json.dumps({
        "bvid": info.get("bvid"),
        "aid": info.get("aid"),
        "title": info.get("title"),
        "description": info.get("desc"),
        "author": info.get("owner", {}).get("name"),
        "duration": info.get("duration"),
        "pages": len(pages),
        "tags": [t.get("tag_name") for t in info.get("tag", []) if t.get("tag_name")],
        # ⭐ 新增：发布时间 + 不截断正文 + 分P明细（老字段一律保留）
        "pubdate": pubdate,
        "pubdate_str": pubdate_str,
        "desc_full": info.get("desc", ""),
        "pages_detail": pages_detail,
        "stat": {
            "view": stat.get("view", 0),
            "danmaku": stat.get("danmaku", 0),
            "reply": stat.get("reply", 0),
            "favorite": stat.get("favorite", 0),
            "coin": stat.get("coin", 0),
            "like": stat.get("like", 0),
            "share": stat.get("share", 0),
        },
    }, ensure_ascii=False)


# ========== Tool 6: 回复评论 ==========

def build_pictures(images) -> list:
    """把图片参数（本地路径 / http(s) URL）解析成 Picture 列表（同步部分）。

    ⭐ 本地图用 Picture.from_file（同步）；URL 图是网络活 ⇒ 返回原字符串，
       由调用方在 async 上下文里 `await Picture.load_url(p)`（这版 bilibili_api 的真接口；
       `Picture.async_from_url` 在本版本**不存在**，bili_send_dynamic 原来就栽在这上面）。
    限制：最多 2 张（表情包评论一张就够）；每项必须非空字符串。
    """
    items = []
    if isinstance(images, str):  # 单张也收：pictures="路径" 等价于 pictures=["路径"]
        images = [images]
    items = [str(p).strip() for p in (images or []) if str(p or "").strip()]
    if not items:
        raise ValueError("pictures 里没有可用项")
    if len(items) > 2:
        raise ValueError("pictures 最多 2 张（表情包一张就够）")
    pics = []
    for p in items:
        if p.startswith(("http://", "https://")):
            pics.append(p)  # URL：留给调用方异步加载
        else:
            if not os.path.isfile(p):
                raise ValueError(f"图片不存在：{p}")
            pics.append(Picture.from_file(p))
    return pics


async def load_remote_pictures(pics) -> list:
    """把 build_pictures 结果里的 URL 项换成真的 Picture（网络加载失败就整体报错，不发残缺评论）。"""
    out = []
    for p in pics:
        if isinstance(p, str):  # URL 字符串
            out.append(await Picture.load_url(p))
        else:
            out.append(p)
    return out


@tool()
async def bili_reply(bvid: str, text: str, rpid: IdInput = "0", root: IdInput = "0", pictures: list[str] | None = None) -> str:
    """
    在B站视频下发表评论或回复某条评论

    Args:
        bvid: 视频BV号
        text: 评论/回复的文本内容
        rpid: 要回复的目标评论ID（0表示发表新评论）
        root: 楼层根评论ID（回复一级评论时不用填，回复楼中楼时填根评论ID）
        pictures: 表情图片路径列表（可选，最多2张；**只对发新评论 rpid=0 生效**，B站限制：回复楼层只能纯文字）

    Returns:
        发表结果（带 rpid 便于判重记账；带 guard_status 说明到底发没发出去）
    """
    # Validate before credentials, network, or a durable reservation. Invalid IDs never become new comments.
    try:
        rpid = normalize_id(rpid)
        root = normalize_id(root)
        if rpid == "0" and root != "0":
            raise ValueError("root requires a nonzero rpid")
        key = key_video_reply(bvid, rpid)
    except (TypeError, ValueError) as e:
        return json.dumps({"success": False, "error": str(e), "invalid_id": True,
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    # 楼层限制最先说清楚：回复楼层（rpid≠0）不收图。这条检查放在 build_pictures 之前，
    # 否则带图回复报的是「图片不存在」—— 说的根本不是真正的问题。
    if rpid != "0" and pictures:
        return json.dumps({"success": False, "error": "回复楼层（rpid≠0）接口不支持图片 —— B站限制，去掉 pictures 或改为发新评论",
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    # 图片参数同样在占坑前验证：不合法的图片不该烧掉这条 BV 的评论坑位。
    try:
        pic_list = build_pictures(pictures) if pictures else []
    except (TypeError, ValueError) as e:
        return json.dumps({"success": False, "error": str(e), "invalid_pictures": True,
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    # ① 预检：登录态 + aid。**这一步失败时还没占坑** ⇒ 下次还能重试（guard_status=not_sent）
    try:
        cred = get_cred()
        v = video.Video(bvid=bvid, credential=cred)
        info = await v.get_info()
        aid = info["aid"]
    except Exception as e:
        return json.dumps({"success": False, "error": str(e),
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)

    # ② 占坑：同一条评论（rpid）全机器只允许发一次；新评论按 BV 也只允许留一条
    try:
        key = key_video_reply(bvid, rpid)
    except Exception as e:
        return json.dumps({"success": False, "error": str(e),
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    try:
        guard = _get_runtime_guard()
        # P3-46: SQLite busy>15s 的原始异常不能外泄 —— 包成 fail-closed JSON 回执
        reservation = guard.reserve_send(key, cross_channel_keys(rpid))
    except Exception as e:
        return _guard_unavailable(e)
    if not reservation.get("allowed"):
        return _guard_blocked(reservation, "send",
                              "这条评论已经回过了" if rpid != "0" else "这条视频已经留过一条评论了")

    # ③ 真发
    async def _send():
        if rpid == "0":
            # 发表新评论
            return await comment.send_comment(
                text=text,
                oid=aid,
                type_=comment.CommentResourceType.VIDEO,
                credential=cred,
                **({"pic": await load_remote_pictures(pic_list)} if pic_list else {}),
            )
        # 回复评论：root=0 表示回复一级评论；root!=0 表示回复楼中楼（root=根评论，parent=目标评论）
        actual_root = int(root if root != "0" else rpid)
        return await comment.send_comment(
            text=text,
            oid=aid,
            type_=comment.CommentResourceType.VIDEO,
            root=actual_root,
            parent=int(rpid),
            credential=cred,
        )

    outcome = await _guarded_send(guard, reservation, _send, {"bvid": bvid, "rpid": rpid})
    if outcome["guard_status"] != "sent":
        if outcome.get("limit_reached"):
            hint = "B站 的评论发送额度到顶了（12014，按账号算的，不是被风控）—— 今天别再试评论了，去回私信 / 回动态 / 翻字幕"
        elif outcome["guard_status"] == "unknown":
            hint = "这次不确定有没有发出去 —— 别自动重发，先去评论区看一眼"
        else:
            hint = "接口明确拒绝了（风控 / 未登录 / 权限），可以稍后再试"
        payload = {
            "success": False,
            "error": outcome["error"],
            "code": outcome.get("code"),
            "guard_status": outcome["guard_status"],
            "retry_blocked": outcome["retry_blocked"],
            "already_replied": outcome["guard_status"] == "unknown",
            "hint": hint,
        }
        payload.update({name: outcome[name] for name in ("pace", "reason", "pace_kind", "retry_at", "retryAt",
                        "wait_ms", "waitMs", "wait_seconds", "waitSec") if name in outcome})
        if outcome.get("limit_reached"):
            payload["limit_reached"] = True
            payload["limit_kind"] = "comment"
        return json.dumps(payload, ensure_ascii=False)

    # ④ 把回执里的 rpid 带回去：判重表要靠它记「我们发过哪条」，宿主的评论复核
    #    （lib/verify.mjs）也要拿它去 B站 查公开可见性。只回 success 的话那条链是断的。
    result = outcome["result"]
    out = {"success": True, "message": "评论发送成功", "guard_status": "sent", "pace_token": outcome["pace_token"]}
    if isinstance(result, dict):
        for name in ("rpid", "rpid_str", "root", "parent"):
            val = result.get(name)
            if isinstance(val, (int, str)) and str(val).strip() and str(val) != "0":
                out[name] = str(val)
    return json.dumps(stringify_ids(out), ensure_ascii=False)


# ========== Tool 7: 批量采集 ==========

@tool()
async def bili_crawl(keyword: str, max_videos: int = 5, comments_per_video: int = 20, get_subtitles: bool = True) -> str:
    """
    批量采集：搜索B站视频并抓取每个视频的评论和字幕

    Args:
        keyword: 搜索关键词
        max_videos: 最多采集视频数，默认5
        comments_per_video: 每个视频采集评论数，默认20
        get_subtitles: 是否获取字幕，默认True
    
    Returns:
        包含视频信息、评论和字幕的完整采集数据
    """
    cred = get_cred()

    # 搜索
    search_result = await search.search_by_type(
        keyword=keyword,
        search_type=search.SearchObjectType.VIDEO,
        page=1,
        order_type=search.OrderVideo.TOTALRANK,
    )

    results = []
    for item in search_result.get("result", [])[:max_videos]:
        bvid = item.get("bvid", "")
        if not bvid:
            continue

        title = item.get("title", "").replace('<em class="keyword">', "").replace("</em>", "")
        video_data = {
            "bvid": bvid,
            "title": title,
            "author": item.get("author", ""),
            "play": item.get("play", 0),
            "review": item.get("review", 0),
        }

        # 评论
        comments_json = await bili_comments(bvid=bvid, num=comments_per_video)
        comments_data = json.loads(comments_json)

        # 字幕
        subtitle_text = ""
        if get_subtitles:
            try:
                subtitle_json = await bili_subtitle(bvid=bvid)
                subtitle_data = json.loads(subtitle_json)
                subtitle_text = subtitle_data.get("text", "")
            except:
                pass

        results.append({
            "video": video_data,
            "comments": comments_data.get("comments", []),
            "subtitle_text": subtitle_text,
        })

        await asyncio.sleep(1)

    return json.dumps({
        "keyword": keyword,
        "video_count": len(results),
        "total_comments": sum(len(r["comments"]) for r in results),
        "results": results,
    }, ensure_ascii=False)


# ========== 辅助：封面处理 ==========

import subprocess


def _extract_cover_from_video(video_path: str) -> Picture:
    """从视频第3秒截取一帧作为封面，返回 Picture 对象"""
    tmp_cover = os.path.join(tempfile.gettempdir(), f"bili_cover_{os.getpid()}.png")
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-ss", "3", "-i", video_path,
             "-vframes", "1", "-q:v", "2", tmp_cover],
            capture_output=True, timeout=30,
        )
        if os.path.isfile(tmp_cover) and os.path.getsize(tmp_cover) > 0:
            return Picture.from_file(tmp_cover)
    finally:
        if os.path.isfile(tmp_cover):
            os.remove(tmp_cover)
    # fallback: 第0秒
    tmp_cover2 = os.path.join(tempfile.gettempdir(), f"bili_cover2_{os.getpid()}.png")
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-ss", "0", "-i", video_path,
             "-vframes", "1", "-q:v", "2", tmp_cover2],
            capture_output=True, timeout=30,
        )
        if os.path.isfile(tmp_cover2) and os.path.getsize(tmp_cover2) > 0:
            return Picture.from_file(tmp_cover2)
    finally:
        if os.path.isfile(tmp_cover2):
            os.remove(tmp_cover2)
    raise RuntimeError(f"无法从视频截取封面: {video_path}")




@tool()
async def bili_send_dynamic(
    text: str,
    images: list[str] | None = None,
    topic_id: int = 0,
    schedule_time: int = 0,
) -> str:
    """
    发布B站图文动态

    Args:
        text: 动态文本内容，支持@和表情（如 [doge]）
        images: 图片列表，每项可以是本地文件路径或图片URL，最多9张。为空则发布纯文字动态
        topic_id: 话题ID（可选，0表示不关联话题）
        schedule_time: 定时发布的Unix时间戳（可选，0表示立即发布）

    Returns:
        发布结果，包含动态ID
    """
    if not text or not text.strip():
        return json.dumps({"success": False, "error": "text 不能为空"}, ensure_ascii=False)

    text = text.strip()
    image_paths = [str(path).strip() for path in (images or [])[:9] if str(path or "").strip()]
    try:
        guard = _get_runtime_guard()
        # P3-46: 占坑异常包成 fail-closed JSON，原始 traceback 不外泄
        reservation = guard.reserve_send(key_moment("dynamic", {
            "text": text, "images": image_paths, "topic_id": str(topic_id), "schedule_time": schedule_time,
        }))
    except Exception as exc:
        return _guard_unavailable(exc)
    if not reservation["allowed"]:
        return _guard_blocked(reservation)
    try:
        cred = get_cred()
        dyn = dynamic.BuildDynamic.empty()
        dyn.add_plain_text(text)
        for img_path in image_paths:
            if img_path.startswith(("http://", "https://")):
                # ⭐ 这版 bilibili_api 的异步加载方法是 Picture.load_url；
                #    原来写的 Picture.async_from_url 根本不存在 ⇒ URL 图一直静默失败（被 except 吞掉）。
                pic = await Picture.load_url(img_path)
            else:
                if not os.path.isfile(img_path):
                    raise ValueError(f"图片文件不存在: {img_path}")
                pic = Picture.from_file(img_path)
            dyn.add_image(pic)
        if topic_id:
            dyn.set_topic(topic_id)
        if schedule_time > 0:
            dyn.set_send_time(schedule_time)
    except asyncio.CancelledError:
        guard.release(reservation)  # Publication has not started during preparation.
        raise
    except Exception as exc:
        guard.release(reservation)
        return json.dumps({"success": False, "error": str(exc), "guard_status": "not_sent",
                           "retry_blocked": False}, ensure_ascii=False)

    async def _send():
        return await dynamic.send_dynamic(info=dyn, credential=cred)

    outcome = await _guarded_send(guard, reservation, _send)
    if outcome["guard_status"] != "sent":
        payload = {name: value for name, value in outcome.items() if name != "result"}
        payload.update(success=False, already_replied=outcome["guard_status"] == "unknown")
        return json.dumps(payload, ensure_ascii=False)
    result = outcome["result"]
    return json.dumps({"success": True, "message": "动态发布成功", "guard_status": "sent",
                       "pace_token": outcome["pace_token"],
                       "data": stringify_ids(result) if isinstance(result, dict) else str(result)}, ensure_ascii=False)


# ========== Tool 9: 上传视频 ==========

@tool()
async def bili_upload_video(
    video_path: str,
    title: str,
    desc: str = "",
    tid: int = 124,
    tags: str = "AI",
    cover_path: str = "",
    source: str = "",
    dynamic_text: str = "",
    no_reprint: bool = True,
) -> str:
    """
    上传视频到B站

    Args:
        video_path: 视频文件的本地路径
        title: 视频标题（最多80字）
        desc: 视频简介描述
        tid: 分区ID，默认124（趣味科普人文-社科·法律·心理）。
             常用分区：17=单机游戏 21=日常 95=数码 122=野生技术协会
             124=社科 160=生活记录 171=电子竞技 183=影视杂谈
             188=科技资讯 201=科学 207=财经商业 208=科技 209=手工
             230=其他(生活) 231=美食 234=健身 32=完结动画
        tags: 标签，逗号分隔，如"AI,教程,编程"（至少1个标签）
        cover_path: 封面图片路径（可选，不填则B站自动截取）
        source: 转载来源URL（非原创时必填）
        dynamic_text: 粉丝动态文本（可选，投稿时同步发布的动态内容）
        no_reprint: 是否启用未经作者授权禁止转载，默认True

    Returns:
        上传结果，包含BV号
    ⚠️ 直跑无判重账本与节奏闸——仅限手动运行，自动化请走插件的 bili_pv（P2-17）
    """
    # ---- 参数校验 ----
    if not video_path or not video_path.strip():
        return json.dumps({"success": False, "error": "video_path 不能为空，请提供视频文件的本地路径"}, ensure_ascii=False)

    video_path = video_path.strip()
    if not os.path.isfile(video_path):
        return json.dumps({"success": False, "error": f"视频文件不存在: {video_path}"}, ensure_ascii=False)

    if not title or not title.strip():
        return json.dumps({"success": False, "error": "title 不能为空"}, ensure_ascii=False)

    cred = get_cred()

    try:
        # 准备分P
        page = VideoUploaderPage(
            path=video_path,
            title=title.strip()[:80],
            description=(desc or "")[:250],
        )

        # 标签处理
        tag_list = [t.strip() for t in (tags or "").split(",") if t.strip()]
        if not tag_list:
            tag_list = ["视频"]

        # 判断原创/转载
        is_original = not bool(source and source.strip())

        # 封面：用户提供 > 自动从视频截取
        if cover_path and cover_path.strip() and os.path.isfile(cover_path.strip()):
            cover_pic = Picture.from_file(cover_path.strip())
        else:
            cover_pic = _extract_cover_from_video(video_path)

        meta = VideoMeta(
            tid=tid,
            title=title.strip()[:80],
            desc=desc or "",
            cover=cover_pic,
            tags=tag_list,
            original=is_original,
            source=source.strip() if source and source.strip() else None,
            no_reprint=no_reprint if is_original else False,
            dynamic=dynamic_text.strip() if dynamic_text and dynamic_text.strip() else None,
        )

        uploader = VideoUploader(
            pages=[page],
            meta=meta,
            credential=cred,
        )

        # 上传事件回调（记录进度）
        progress_info = {"phase": "初始化"}

        @uploader.on("__ALL__")
        async def on_event(data: dict):
            progress_info["phase"] = str(data)

        # P2-17: uploader.start() 没有超时的话，挂死的上传在客户端超时后仍在后台继续，
        # 公开投稿完成却无任何记录 —— 这里给 15 分钟墙钟，超时明确报错。
        result = await asyncio.wait_for(uploader.start(), timeout=900)
        return json.dumps({
            "success": True,
            "message": "视频上传成功",
            "data": result if isinstance(result, dict) else str(result),
        }, ensure_ascii=False)
    except asyncio.TimeoutError:
        return json.dumps({
            "success": False,
            "error": "投稿上传超时（15 分钟）——网络或 B站 分片接口卡住；注意客户端超时后上传可能仍在后台进行，重试前先到创作中心确认有没有半截投稿",
            "last_phase": progress_info.get("phase", "unknown") if "progress_info" in dir() else "init",
        }, ensure_ascii=False)
    except Exception as e:
        return json.dumps({
            "success": False,
            "error": str(e),
            "last_phase": progress_info.get("phase", "unknown") if "progress_info" in dir() else "init",
        }, ensure_ascii=False)


# ========== Tool 10: 上传多P视频 ==========

@tool()
async def bili_upload_video_multi(
    video_paths: list[str],
    page_titles: list[str],
    title: str,
    desc: str = "",
    tid: int = 124,
    tags: str = "AI",
    cover_path: str = "",
    source: str = "",
) -> str:
    """
    上传多P视频到B站（多个分P合并为一个投稿）

    Args:
        video_paths: 视频文件路径列表，如["/path/p1.mp4", "/path/p2.mp4"]
        page_titles: 各分P标题列表，与video_paths一一对应
        title: 视频总标题
        desc: 视频简介
        tid: 分区ID，默认124
        tags: 标签，逗号分隔
        cover_path: 封面图片路径（可选）
        source: 转载来源URL（非原创时必填）

    Returns:
        上传结果
    ⚠️ 直跑无判重账本与节奏闸——仅限手动运行，自动化请走插件的 bili_pv（P2-17）
    """
    cred = get_cred()

    if not video_paths:
        return json.dumps({"success": False, "error": "video_paths 不能为空"}, ensure_ascii=False)
    if not page_titles:
        return json.dumps({"success": False, "error": "page_titles 不能为空"}, ensure_ascii=False)
    if len(video_paths) != len(page_titles):
        return json.dumps({"success": False, "error": "video_paths 和 page_titles 数量必须一致"}, ensure_ascii=False)

    try:
        pages = []
        for i, vp in enumerate(video_paths):
            vp = (vp or "").strip()
            if not vp or not os.path.isfile(vp):
                return json.dumps({"success": False, "error": f"文件不存在: {vp}"}, ensure_ascii=False)
            pages.append(VideoUploaderPage(
                path=vp,
                title=(page_titles[i] or "").strip()[:80] or f"P{i+1}",
                description="",
            ))

        tag_list = [t.strip() for t in (tags or "").split(",") if t.strip()] or ["视频"]
        is_original = not bool(source and source.strip())

        # 封面：用户提供 > 从第一个视频自动截取
        if cover_path and cover_path.strip() and os.path.isfile(cover_path.strip()):
            cover_pic = Picture.from_file(cover_path.strip())
        else:
            cover_pic = _extract_cover_from_video(pages[0].path)

        meta = VideoMeta(
            tid=tid,
            title=(title or "").strip()[:80],
            desc=desc or "",
            cover=cover_pic,
            tags=tag_list,
            original=is_original,
            source=source.strip() if source and source.strip() else None,
        )

        uploader = VideoUploader(pages=pages, meta=meta, credential=cred)

        # P2-17: 同 bili_upload_video —— 15 分钟墙钟，挂死的上传不能在后台无人知晓地继续
        result = await asyncio.wait_for(uploader.start(), timeout=900)
        return json.dumps({
            "success": True,
            "message": f"多P视频上传成功（共{len(pages)}P）",
            "data": result if isinstance(result, dict) else str(result),
        }, ensure_ascii=False)
    except asyncio.TimeoutError:
        return json.dumps({
            "success": False,
            "error": "投稿上传超时（15 分钟）——网络或 B站 分片接口卡住；注意客户端超时后上传可能仍在后台进行，重试前先到创作中心确认有没有半截投稿",
        }, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"success": False, "error": str(e)}, ensure_ascii=False)


# ========== Tool 11: 发布专栏文章 (Opus) ==========

@tool()
async def bili_send_opus(
    title: str,
    content: str,
    images: list[str] | None = None,
    category_id: int = 0,
) -> str:
    """
    发布B站图文（Opus，新版专栏）

    Args:
        title: 文章标题
        content: 文章正文内容（纯文本，段落用换行分隔）
        images: 文章中插入的图片路径或URL列表（可选）
        category_id: 分类ID（可选，0表示不指定）

    Returns:
        发布结果
    """
    image_paths = [str(path).strip() for path in (images or []) if str(path or "").strip()]
    try:
        guard = _get_runtime_guard()
        # P3-46: 占坑异常包成 fail-closed JSON，原始 traceback 不外泄
        reservation = guard.reserve_send(key_moment("opus", {
            "title": title, "content": content, "images": image_paths, "category_id": str(category_id),
        }))
    except Exception as exc:
        return _guard_unavailable(exc)
    if not reservation["allowed"]:
        return _guard_blocked(reservation)
    try:
        cred = get_cred()
        dyn = dynamic.BuildDynamic.empty()
        dyn.add_plain_text(f"【{title}】\n\n{content}")
        for img_path in image_paths:
            try:
                if img_path.startswith(("http://", "https://")):
                    pic = await Picture.load_url(img_path)  # ⭐ async_from_url 不存在于本版本
                else:
                    pic = Picture.from_file(img_path)
                dyn.add_image(pic)
            except Exception:
                pass  # Preserve existing behavior: a bad article image does not prevent publication.
    except asyncio.CancelledError:
        guard.release(reservation)
        raise
    except Exception as exc:
        guard.release(reservation)
        return json.dumps({"success": False, "error": str(exc), "guard_status": "not_sent",
                           "retry_blocked": False}, ensure_ascii=False)

    async def _send():
        return await dynamic.send_dynamic(info=dyn, credential=cred)

    outcome = await _guarded_send(guard, reservation, _send)
    if outcome["guard_status"] != "sent":
        payload = {name: value for name, value in outcome.items() if name != "result"}
        payload.update(success=False, already_replied=outcome["guard_status"] == "unknown")
        return json.dumps(payload, ensure_ascii=False)
    result = outcome["result"]
    return json.dumps({"success": True, "message": "图文发布成功", "guard_status": "sent",
                       "pace_token": outcome["pace_token"],
                       "data": stringify_ids(result) if isinstance(result, dict) else str(result)}, ensure_ascii=False)


# ========== Tool 12: 查询分区列表 ==========

@tool()
async def bili_video_zones() -> str:
    """
    获取B站视频常用分区ID列表，供上传视频时选择tid参数

    Returns:
        常用分区ID及名称
    """
    zones = {
        "科技": {
            188: "科技资讯", 122: "野生技术协会", 95: "数码",
            208: "科技", 209: "手工",
        },
        "知识": {
            201: "科学", 124: "社科·法律·心理", 207: "财经商业",
            228: "人文历史", 36: "科技(知识)",
        },
        "生活": {
            21: "日常", 160: "生活记录", 230: "其他",
            231: "美食", 234: "健身", 161: "搞笑",
        },
        "游戏": {
            17: "单机游戏", 171: "电子竞技", 172: "手机游戏",
            65: "网络游戏",
        },
        "影视": {
            183: "影视杂谈", 138: "搞笑", 182: "影视剪辑",
        },
        "动画": {
            32: "完结动画", 33: "连载动画", 51: "MAD·AMV",
        },
        "音乐": {
            28: "原创音乐", 31: "翻唱", 59: "演奏",
        },
    }
    return json.dumps(zones, ensure_ascii=False)


# ========================================================================
#                        V1.2 — 数据分析 & 互动运营
# ========================================================================


# ========== Tool 13: 热门视频 ==========

@tool()
async def bili_hot_videos(pn: int = 1, ps: int = 20) -> str:
    """
    获取B站当前热门视频列表

    Args:
        pn: 页码，默认1
        ps: 每页数量，默认20，最大50

    Returns:
        热门视频列表，包含标题、播放量、UP主等
    """
    result = await hot.get_hot_videos(pn=pn, ps=min(ps, 50))
    videos = []
    for item in result.get("list", []):
        stat = item.get("stat", {})
        videos.append({
            "bvid": item.get("bvid", ""),
            "title": item.get("title", ""),
            "author": item.get("owner", {}).get("name", ""),
            "play": stat.get("view", 0),
            "like": stat.get("like", 0),
            "danmaku": stat.get("danmaku", 0),
            "reply": stat.get("reply", 0),
            "desc": (item.get("desc", "") or "")[:100],
            "duration": item.get("duration", 0),
            "tname": item.get("tname", ""),
        })
    return json.dumps({"page": pn, "count": len(videos), "videos": videos}, ensure_ascii=False)


# ========== Tool 14: 热搜关键词 ==========

@tool()
async def bili_hot_buzzwords(page_num: int = 1, page_size: int = 20) -> str:
    """
    获取B站热搜词/热门关键词

    Args:
        page_num: 页码，默认1
        page_size: 每页数量，默认20

    Returns:
        热搜词列表
    """
    result = await hot.get_hot_buzzwords(page_num=page_num, page_size=page_size)
    return json.dumps(stringify_ids(result), ensure_ascii=False)


# ========== Tool 15: 每周必看 ==========

@tool()
async def bili_weekly_hot(week: int = 0) -> str:
    """
    获取B站每周必看视频推荐

    Args:
        week: 期数（0表示获取期数列表，>0表示获取该期的视频）

    Returns:
        每周必看期数列表或指定期的视频列表
    """
    if week <= 0:
        result = await hot.get_weekly_hot_videos_list()
        return json.dumps(stringify_ids(result), ensure_ascii=False)
    else:
        result = await hot.get_weekly_hot_videos(week=week)
        return json.dumps(stringify_ids(result), ensure_ascii=False)


# ========== Tool 16: 排行榜 ==========

@tool()
async def bili_rank(category: str = "all", day: int = 3) -> str:
    """
    获取B站各分区排行榜

    Args:
        category: 分区名，可选值：
            all=全站 original=原创 rookie=新人
            douga=动画 music=音乐 dance=舞蹈 game=游戏
            knowledge=知识 technology=科技 sports=运动 car=汽车
            life=生活 food=美食 animal=动物 fashion=时尚
            ent=娱乐 cinephile=影视
        day: 时间维度，3=三日 7=七日

    Returns:
        排行榜视频列表
    """
    type_map = {
        "all": rank.RankType.All, "original": rank.RankType.Original,
        "rookie": rank.RankType.Rookie, "douga": rank.RankType.Douga,
        "music": rank.RankType.Music, "dance": rank.RankType.Dance,
        "game": rank.RankType.Game, "knowledge": rank.RankType.Knowledge,
        "technology": rank.RankType.Technology, "sports": rank.RankType.Sports,
        "car": rank.RankType.Car, "life": rank.RankType.Life,
        "food": rank.RankType.Food, "animal": rank.RankType.Animal,
        "fashion": rank.RankType.Fashion, "ent": rank.RankType.Ent,
        "cinephile": rank.RankType.Cinephile,
    }
    day_map = {3: rank.RankDayType.THREE_DAY, 7: rank.RankDayType.WEEK}

    rank_type = type_map.get(category.lower(), rank.RankType.All)
    rank_day = day_map.get(day, rank.RankDayType.THREE_DAY)

    result = await rank.get_rank(type_=rank_type, day=rank_day)
    videos = []
    for idx, item in enumerate(result.get("list", []), start=1):
        stat = item.get("stat", {})
        videos.append({
            "rank": idx,
            "bvid": item.get("bvid", ""),
            "title": item.get("title", ""),
            "author": item.get("owner", {}).get("name", ""),
            "mid": item.get("owner", {}).get("mid", 0),
            "play": stat.get("view", 0),
            "like": stat.get("like", 0),
            "coin": stat.get("coin", 0),
            # ⚠️ 榜单接口本身常常不返回 score（恒 0）⇒ 别让模型把它当"热度分"解读，
            #    真要判热度看 play/like。这里给 duration 和 pubdate 更有用。
            # ⚠️ `score` 实测恒 0（榜单接口本身就不返回）⇒ 原样留着当"没有就是没有"，
            #    但**永远别让模型拿它当热度读**。真要判热度：play / like / coin + rank 位次。
            "score": item.get("score", 0),
            "score_usable": bool(item.get("score", 0)),
            "duration": item.get("duration", 0),
            "pubdate": item.get("pubdate", 0),
            "pubdate_str": ts_to_day(item.get("pubdate", 0)),
            "days_ago": _days_ago(item.get("pubdate", 0)),
            "tname": item.get("tname", ""),
        })
    return json.dumps({
        "category": category, "day": day, "count": len(videos),
        # ⭐ 明写一句：榜单的 score 常为 0，别让模型把它当热度分做判断
        "note": "按榜单位次排（rank）。score 字段榜单独测常为 0，判热度请看 play/like/coin。",
        "videos": videos,
    }, ensure_ascii=False)


# ========== Tool 17: 用户信息 ==========

@tool()
async def bili_user_info(uid: IdInput) -> str:
    """
    获取B站用户的详细信息

    Args:
        uid: 用户UID

    Returns:
        用户昵称、粉丝数、关注数、签名、等级、视频数等
    """
    try:
        uid = normalize_id(uid, allow_zero=False)
    except (TypeError, ValueError) as e:
        return json.dumps({"error": str(e), "invalid_id": True}, ensure_ascii=False)
    cred = get_cred()
    u = user.User(uid=int(uid), credential=cred)
    info = await u.get_user_info()

    # 尝试获取UP主数据
    up_stat = {}
    try:
        up_stat = await u.get_up_stat()
    except:
        pass

    relation = {}
    try:
        relation = await u.get_relation_info()
    except:
        pass

    return json.dumps({
        "uid": uid,
        "name": info.get("name", ""),
        "sign": info.get("sign", ""),
        "level": info.get("level", 0),
        "face": info.get("face", ""),
        "fans": relation.get("follower", info.get("follower", 0)),
        "following": relation.get("following", info.get("following", 0)),
        "likes": up_stat.get("likes", 0),
        "archive_view": up_stat.get("archive", {}).get("view", 0),
        "article_view": up_stat.get("article", {}).get("view", 0),
        "is_senior_member": info.get("is_senior_member", 0),
        "top_photo": info.get("top_photo", ""),
    }, ensure_ascii=False)


# ========== Tool 18: 用户视频列表 ==========

@tool()
async def bili_user_videos(uid: IdInput, pn: int = 1, ps: int = 30, order: str = "pubdate", keyword: str = "") -> str:
    """
    获取B站用户的投稿视频列表

    Args:
        uid: 用户UID
        pn: 页码，默认1
        ps: 每页数量，默认30
        order: 排序方式 pubdate=最新 click=播放量 stow=收藏
        keyword: 搜索关键词（在该用户视频中搜索）

    Returns:
        视频列表
    """
    try:
        uid = normalize_id(uid, allow_zero=False)
    except (TypeError, ValueError) as e:
        return json.dumps({"error": str(e), "invalid_id": True}, ensure_ascii=False)
    cred = get_cred()
    u = user.User(uid=int(uid), credential=cred)

    order_map = {
        "pubdate": user.VideoOrder.PUBDATE,
        "click": user.VideoOrder.VIEW,
        "stow": user.VideoOrder.FAVORITE,
    }
    order_enum = order_map.get(order, user.VideoOrder.PUBDATE)

    result = await u.get_videos(pn=pn, ps=ps, order=order_enum, keyword=keyword)
    videos = []
    for idx, item in enumerate(result.get("list", {}).get("vlist", []), start=1):
        created = item.get("created", 0)
        videos.append({
            "no": idx,
            "bvid": item.get("bvid", ""),
            "title": item.get("title", ""),
            "play": item.get("play", 0),
            "comment": item.get("comment", 0),
            "created": created,
            # ⭐ 补上人能读的日期 + 有多少天前的：光给 created=1792438295，
            #   模型判断不了"这是不是上周的"，就只能瞎猜（和 bili_search 当初的毛病一样）。
            "created_str": ts_to_day(created),
            "days_ago": _days_ago(created),
            "length": item.get("length", ""),
            "description": (item.get("description", "") or "")[:100],
        })
    return json.dumps({
        "uid": uid,
        "page": pn,
        "total": result.get("page", {}).get("count", 0),
        "count": len(videos),
        "videos": videos,
    }, ensure_ascii=False)


# ========== Tool 19: 收藏夹列表 ==========

@tool()
async def bili_favorite_lists(uid: int = 0) -> str:
    """
    获取用户的收藏夹列表

    Args:
        uid: 用户UID（0表示获取自己的收藏夹）

    Returns:
        收藏夹列表，包含ID、名称、视频数量
    """
    cred = get_cred()
    if uid == 0:
        # 从凭证获取自己的UID（P3-43: 改走硬化的 load_credential —— 原来裸 open 读凭证文件，
        # dedeuserid 空串 → ValueError、文件中途被删 → FileNotFoundError，整工具裸 traceback）
        own = load_credential()
        dede = str(own.dedeuserid).strip() if own else ""
        if not dede.isdigit():
            return json.dumps({"error": "未登录或凭证不可读：拿不到自己的 UID（dedeuserid 为空或缺失），"
                                        "请先调用 bili_login 重新扫码登录"}, ensure_ascii=False)
        uid = int(dede)

    result = await favorite_list.get_video_favorite_list(uid=uid, credential=cred)
    fav_lists = []
    for item in (result.get("list", []) or []):
        fav_lists.append({
            "id": item.get("id", 0),
            "title": item.get("title", ""),
            "media_count": item.get("media_count", 0),
            "fav_state": item.get("fav_state", 0),
        })
    return json.dumps({"uid": uid, "count": len(fav_lists), "lists": fav_lists}, ensure_ascii=False)


# ========== Tool 20: 收藏夹内容 ==========

@tool()
async def bili_favorite_content(media_id: int, page: int = 1, keyword: str = "") -> str:
    """
    获取收藏夹内的视频列表

    Args:
        media_id: 收藏夹ID（从 bili_favorite_lists 获取）
        page: 页码，默认1
        keyword: 搜索关键词（在收藏夹内搜索）

    Returns:
        收藏夹内的视频列表
    """
    cred = get_cred()
    result = await favorite_list.get_video_favorite_list_content(
        media_id=media_id,
        page=page,
        keyword=keyword if keyword else None,
        credential=cred,
    )
    medias = []
    for item in (result.get("medias", []) or []):
        medias.append({
            "bvid": item.get("bvid", ""),
            "title": item.get("title", ""),
            "play": item.get("cnt_info", {}).get("play", 0),
            "collect": item.get("cnt_info", {}).get("collect", 0),
            "author": item.get("upper", {}).get("name", ""),
            "duration": item.get("duration", 0),
            "fav_time": item.get("fav_time", 0),
        })
    return json.dumps({
        "media_id": media_id,
        "page": page,
        "has_more": result.get("has_more", False),
        "count": len(medias),
        "medias": medias,
    }, ensure_ascii=False)


# ========== Tool 21: 发私信 ==========

@tool()
async def bili_send_message(receiver_uid: IdInput, text: str, msg_seqno: IdInput = "0") -> str:
    """
    给B站用户发送私信

    Args:
        receiver_uid: 接收者的UID
        text: 私信文本内容
        msg_seqno: 对方那条消息的序号（有就传 —— 判重按「谁的第几条」记最准；没有就按内容哈希记）

    Returns:
        发送结果（带 guard_status）
    """
    try:
        receiver_uid = normalize_id(receiver_uid, allow_zero=False)
        msg_seqno = normalize_id(msg_seqno)
    except (TypeError, ValueError) as e:
        return json.dumps({"success": False, "error": str(e), "invalid_id": True,
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    body = (text or "").strip()
    if not body:
        return json.dumps({"success": False, "error": "text 不能为空",
                           "guard_status": "not_sent"}, ensure_ascii=False)

    try:
        cred = get_cred()
    except Exception as e:
        return json.dumps({"success": False, "error": str(e),
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)

    try:
        key = key_dm_reply(receiver_uid, body, msg_seqno)
    except Exception as e:
        return json.dumps({"success": False, "error": str(e),
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    try:
        guard = _get_runtime_guard()
        # P3-46: 占坑异常（含账本库打不开）包成 fail-closed JSON，原始 traceback 不外泄
        reservation = guard.reserve_send(key, legacy_dm_keys(msg_seqno))
    except Exception as e:
        return _guard_unavailable(e)
    if not reservation.get("allowed"):
        return _guard_blocked(reservation, "send", f"这条私信已经回过了（UID:{receiver_uid}）")

    async def _send():
        return await session.send_msg(
            credential=cred,
            receiver_id=int(receiver_uid),
            msg_type=session.EventType.TEXT,
            content=body,
        )

    outcome = await _guarded_send(guard, reservation, _send, {"uid": receiver_uid, "msg_seqno": msg_seqno})
    if outcome["guard_status"] != "sent":
        payload = {
            "success": False,
            "error": outcome["error"],
            "code": outcome.get("code"),
            "guard_status": outcome["guard_status"],
            "retry_blocked": outcome["retry_blocked"],
            "already_replied": outcome["guard_status"] == "unknown",
        }
        payload.update({name: outcome[name] for name in ("pace", "reason", "pace_kind", "retry_at", "retryAt",
                        "wait_ms", "waitMs", "wait_seconds", "waitSec") if name in outcome})
        if outcome.get("limit_reached"):
            payload["limit_reached"] = True
            payload["limit_kind"] = outcome.get("limit_kind") or "comment"
        return json.dumps(payload, ensure_ascii=False)
    result = outcome["result"]
    return json.dumps({
        "success": True,
        "message": f"私信已发送给UID:{receiver_uid}",
        "guard_status": "sent",
        "pace_token": outcome["pace_token"],
        "data": result if isinstance(result, dict) else str(result),
    }, ensure_ascii=False)



# Incremental inbox cursors carry only routing facts. They never authorize a send.
# Bounded calls return all fetched rows and an exact continuation; num is a soft
# batch target, never an instruction to silently discard the rest of an API page.
def _inbox_cursor(value, kind):
    if not value:
        return {}
    if not isinstance(value, str) or len(value) > 64000:
        raise ValueError("Invalid inbox cursor")
    data = json.loads(value)
    if not isinstance(data, dict) or data.get("kind") != kind:
        raise ValueError("Inbox cursor belongs to a different source")
    return data


def _cursor_text(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def _more_comments(result, count, page):
    meta = result.get("page") or {}
    total = meta.get("count")
    size = meta.get("size")
    if total is not None and size:
        return page * int(size) < int(total)
    cursor = result.get("cursor") or {}
    if "is_end" in cursor:
        return not cursor["is_end"]
    # Without a trustworthy total, one additional empty request proves the end.
    return count > 0


def _comment_item(row, *, kind, resource_id, me, bvid="", title="", thread_root="0"):
    member = row.get("member") or {}
    rpid = str(row.get("rpid_str") or row.get("rpid") or "0")
    root = str(row.get("root") or thread_root or "0")
    uid = str(member.get("mid") or "0")
    target = {"kind": kind, "rpid": rpid, "root": root}
    if kind == "opus":
        target["opus_id"] = resource_id
    else:
        target.update({"bvid": bvid, "aid": resource_id})
    text = str((row.get("content") or {}).get("message") or "")[:4000]
    item = {"id": (f"opus:{resource_id}:{rpid}" if kind == "opus" else f"comment:{rpid}"),
            "source": kind, "target": target, "rpid": rpid, "root": root,
            "parent": str(row.get("parent") or "0"), "uid": uid,
            "user": str(member.get("uname") or ""), "is_me": uid == str(me),
            "said": text, "rcount": int(row.get("rcount") or 0),
            "like": int(row.get("like") or 0), "time": int(row.get("ctime") or 0),
            "time_str": ts_to_day(row.get("ctime") or 0), "days_ago": _days_ago(row.get("ctime") or 0)}
    if kind == "opus":
        item["opus_id"] = resource_id
        item["how_to_reply"] = f"bili_reply_opus(opus_id='{resource_id}', rpid='{rpid}', root='{root}', text='…')"
    else:
        item.update({"aid": resource_id, "bvid": bvid, "title": title})
        item["how_to_reply"] = f"bili_reply(bvid='{bvid}', rpid='{rpid}', root='{root}', text='…')"
    return item


async def _scan_inbox_comments(*, oid, resource, kind, resource_id, credential, me,
                               cursor="", num=30, max_pages=3, bvid="", title=""):
    state = _inbox_cursor(cursor, "comments") if cursor else {}
    if state and (state.get("resource") != resource_id or state.get("channel") != kind):
        raise ValueError("Comment cursor belongs to another resource")
    tasks = state.get("tasks", [{"root": "0", "page": 1}])
    if not isinstance(tasks, list) or len(tasks) > 2000:
        raise ValueError("Invalid comment cursor tasks")
    tasks = [{"root": normalize_id(t.get("root", "0")), "page": max(1, int(t.get("page", 1)))} for t in tasks]
    items, found, errors = [], set(), []
    calls = 0
    budget = max(1, min(int(max_pages or 3), 10))
    target_count = max(1, min(int(num or 30), 200))
    while tasks and calls < budget and len(items) < target_count:
        task = tasks.pop(0)
        root, page = task["root"], task["page"]
        try:
            calls += 1
            if root == "0":
                result = await comment.get_comments(int(oid), resource, page, comment.OrderType.TIME, credential=credential)
            else:
                result = await comment.Comment(int(oid), resource, int(root), credential=credential).get_sub_comments(page_index=page, page_size=20)
            if not isinstance(result, dict):
                raise ValueError("Malformed comment page")
        except Exception as error:
            tasks.insert(0, task)
            errors.append({"root": root, "page": page, "code": "fetch_failed", "error": str(error)[:200]})
            break
        rows = [row for row in result.get("replies") or [] if isinstance(row, dict)]
        for row in rows:
            item = _comment_item(row, kind=kind, resource_id=resource_id, me=me,
                                 bvid=bvid, title=title, thread_root=root)
            if item["id"] not in found:
                found.add(item["id"])
                items.append(item)
            # Query full child pages, not just the two or three previews in a root.
            if root == "0" and int(row.get("rcount") or 0) > 0:
                child = {"root": item["rpid"], "page": 1}
                if child not in tasks:
                    tasks.append(child)
        if _more_comments(result, len(rows), page):
            tasks.append({"root": root, "page": page + 1})
    next_cursor = _cursor_text({"kind": "comments", "channel": kind, "resource": resource_id, "tasks": tasks}) if tasks else ""
    return {"items": items, "count": len(items), "has_more": bool(tasks), "next_cursor": next_cursor,
            "pages_read": calls, "complete": not tasks, "partial_errors": errors}


def _dm_media(message):
    try:
        payload = message.get("content") or {}
        if isinstance(payload, str):
            payload = json.loads(payload)
    except (TypeError, ValueError):
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    kind = int(message.get("msg_type") or 0)
    if kind == 1:
        return []
    # Keep type and a readable label; do not persist signed URLs or arbitrary payloads.
    return [{"kind": {2: "image", 7: "share", 6: "sticker"}.get(kind, "attachment"),
             "label": str(payload.get("title") or payload.get("desc") or "对方发送了附件")[:200]}]


async def _dm_session_page(credential, begin_ts=0):
    if not begin_ts:
        return await session.get_sessions(credential=credential, session_type=1)
    # SDK 17.4 exposes only the first page helper. Use its same declared endpoint
    # and transport for begin_ts continuation (microseconds, not wall-clock seconds).
    return await session.Api(**session.API["session"]["get"], credential=credential).update_params(
        session_type=1, group_fold=1, unfollow_fold=0, sort_rule=2, build=0,
        mobi_app="web", begin_ts=int(begin_ts)).result


# ========== Tool 21.1: 私信会话列表（收件箱） ==========

# 昵称缓存：`get_sessions` 只给 UID 不给名字，得再摸一次用户信息。
# 一个会话列表可能十几个 talker ⇒ 每次全量请求既慢又容易撞风控，缓存住（进程生命周期内有效）。
_DM_NAME_CACHE: dict[int, str] = {}


async def _dm_nickname(uid: int, cred: Credential) -> str:
    """UID → 昵称；查不到就给空串（**绝不抛错** —— 名字只是好看，不能因为它毁掉整个列表）。"""
    if not uid:
        return ""
    hit = _DM_NAME_CACHE.get(uid)
    if hit is not None:
        return hit
    try:
        info = await user.User(uid, credential=cred).get_user_info()
        name = (info or {}).get("name") or ""
    except Exception:
        name = ""
    _DM_NAME_CACHE[uid] = name
    return name


def _dm_text_of(msg: dict) -> str:
    """把私信 `content`（一个 JSON 字符串）拆成人能读的一句话。

    真机形状（2026-10-20 抓的）：
      · msg_type 1 文本 → `{"content":"hi"}`
      · msg_type 10/系统通知 → `{"title":…,"text":…,"modules":[…]}`（会话里的「社区中心」就是这种）
      · 图片 / 分享卡片是另外的键
    拿不到就退化成原串（宁可难看也别丢内容）。
    """
    raw = msg.get("content")
    if isinstance(raw, dict):
        obj = raw
    else:
        try:
            obj = json.loads(raw or "{}")
        except (TypeError, ValueError):
            return str(raw or "")[:4000]
    if not isinstance(obj, dict):
        return str(obj)[:4000]
    for key in ("content", "text", "title", "desc"):
        v = obj.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()[:4000]
    return ""


def _ts_to_str(ts) -> str:
    """unix 秒 → `YYYY-MM-DD HH:MM`；拿不到给空串。"""
    from datetime import datetime
    try:
        return datetime.fromtimestamp(int(ts)).strftime("%Y-%m-%d %H:%M") if ts else ""
    except (TypeError, ValueError, OSError, OverflowError):
        return ""


@tool()
async def bili_dm_list(num: int = 30, cursor: str = "", max_pages: int = 3) -> str:
    """Read incoming human conversations, retaining media and an exact page cursor.

    num is a soft batch target; an API page is never truncated. Continue with
    next_cursor until has_more=false. Empty/own/system messages are not replies.
    """
    cred = get_cred()
    try:
        state = _inbox_cursor(cursor, "dm")
        begin = int(state.get("begin_ts") or 0)
    except (TypeError, ValueError) as error:
        return json.dumps({"error": str(error), "invalid_cursor": True}, ensure_ascii=False)
    out, seen, errors = [], set(), []
    has_more, calls = True, 0
    while has_more and calls < max(1, min(int(max_pages or 3), 10)) and len(out) < max(1, min(int(num or 30), 200)):
        try:
            result = await _dm_session_page(cred, begin)
            sessions = result.get("session_list")
            if not isinstance(sessions, list):
                raise ValueError("Private-message page omitted session_list")
        except Exception as error:
            errors.append({"code": "fetch_failed", "error": str(error)[:200]})
            break
        calls += 1
        for row in sessions:
            if not isinstance(row, dict) or row.get("session_type") != 1 or row.get("system_msg_type") or row.get("account_info"):
                continue
            last = row.get("last_msg") or {}
            if last.get("notify_code") or last.get("account_info") or int(last.get("msg_type") or 0) in (0, 10, 18):
                continue
            talker, sender = str(row.get("talker_id") or "0"), str(last.get("sender_uid") or "0")
            if talker == "0" or sender != talker:
                continue
            seq = str(last.get("msg_seqno") or "0")
            key = f"dm:{talker}:{seq}"
            if key in seen:
                continue
            seen.add(key)
            media = _dm_media(last)
            out.append({"id": key, "source": "dm", "target": {"kind": "dm", "uid": talker, "msg_seqno": seq},
                        "uid": talker, "name": await _dm_nickname(int(talker), cred),
                        "said": _dm_text_of(last) or (media[0]["label"] if media else ""),
                        "msg_seqno": seq, "msg_type": int(last.get("msg_type") or 0), "media": media,
                        "requires_context": True, "time": int(last.get("timestamp") or 0),
                        "time_str": _ts_to_str(last.get("timestamp") or 0), "days_ago": _days_ago(last.get("timestamp") or 0),
                        "unread": int(row.get("unread_count") or 0), "is_follow": bool(row.get("is_follow"))})
        has_more = bool(result.get("has_more"))
        if has_more:
            stamps = [int(row.get("session_ts") or 0) for row in sessions if isinstance(row, dict) and int(row.get("session_ts") or 0) > 0]
            next_begin = min(stamps) if stamps else 0
            if not next_begin or next_begin == begin:
                errors.append({"code": "cursor_stalled", "error": "平台仍有下一页，但缺少可推进的 session_ts"})
                break
            begin = next_begin
    return json.dumps({"count": len(out), "items": out, "has_more": has_more,
                       "next_cursor": _cursor_text({"kind": "dm", "begin_ts": str(begin)}) if has_more else "",
                       "pages_read": calls, "partial_errors": errors, "complete": not has_more,
                       **({"error": errors[0]["error"]} if errors and not calls else {}),
                       "hint": "有效真人来信全部进入待回队列；图片和分享先读取往来理解。has_more=true 时继续 next_cursor，不把这一批当成全部收件箱。"}, ensure_ascii=False)



# ========== Tool 21.2: 某个人的私信往来 ==========

@tool()
async def bili_dm_thread(talker_id: IdInput, num: int = 30, cursor: str = "", max_pages: int = 3) -> str:
    """Read conversation pages including images/shares; continue with next_cursor."""
    try:
        talker_id = normalize_id(talker_id, allow_zero=False)
        state = _inbox_cursor(cursor, "dm-thread")
        if state and state.get("uid") != talker_id:
            raise ValueError("Private-message cursor belongs to another conversation")
        begin = int(state.get("begin_seqno") or 0)
    except (TypeError, ValueError) as error:
        return json.dumps({"error": str(error), "invalid_cursor": True}, ensure_ascii=False)
    cred = get_cred()
    me = await _self_mid(cred)
    out, keys, errors = [], set(), []
    has_more, calls = True, 0
    while has_more and calls < max(1, min(int(max_pages or 3), 10)) and len(out) < max(1, min(int(num or 30), 200)):
        try:
            result = await session.fetch_session_msgs(talker_id=int(talker_id), credential=cred, session_type=1, begin_seqno=begin)
            rows = result.get("messages")
            if not isinstance(rows, list):
                raise ValueError("Conversation page omitted messages")
        except Exception as error:
            errors.append({"code": "fetch_failed", "error": str(error)[:200]})
            break
        calls += 1
        for row in rows:
            if not isinstance(row, dict):
                continue
            sender, seq = str(row.get("sender_uid") or "0"), str(row.get("msg_seqno") or "0")
            if seq in keys or row.get("notify_code") or row.get("account_info") or int(row.get("msg_type") or 0) in (0, 10, 18):
                continue
            keys.add(seq)
            media = _dm_media(row)
            out.append({"id": f"dm:{talker_id}:{seq}", "source": "dm", "target": {"kind": "dm", "uid": talker_id, "msg_seqno": seq},
                        "uid": talker_id, "is_me": sender == str(me), "sender_uid": sender,
                        "text": _dm_text_of(row) or (media[0]["label"] if media else ""), "media": media,
                        "msg_type": int(row.get("msg_type") or 0), "msg_seqno": seq,
                        "time": int(row.get("timestamp") or 0), "time_str": _ts_to_str(row.get("timestamp") or 0)})
        has_more = bool(result.get("has_more"))
        if has_more:
            seqs = [int(row.get("msg_seqno") or 0) for row in rows if int(row.get("msg_seqno") or 0) > 0]
            next_begin = min(seqs) if seqs else 0
            if not next_begin or next_begin == begin:
                errors.append({"code": "cursor_stalled", "error": "会话下一页缺少可推进的 msg_seqno"})
                break
            begin = next_begin
    out.sort(key=lambda row: (row["time"], int(row["msg_seqno"])))
    return json.dumps({"talker_id": talker_id, "name": await _dm_nickname(int(talker_id), cred), "count": len(out), "items": out,
                       "has_more": has_more, "next_cursor": _cursor_text({"kind": "dm-thread", "uid": talker_id, "begin_seqno": str(begin)}) if has_more else "",
                       "partial_errors": errors, "pages_read": calls,
                       **({"error": errors[0]["error"]} if errors and not calls else {}),
                       "hint": "按时间从早到晚；is_me=true 是自己发送的，只作上下文。图片/分享是真人消息，不能当空信丢弃。"}, ensure_ascii=False)



# ========== Tool 22: 未读消息 ==========

@tool()
async def bili_unread_messages() -> str:
    """
    获取B站未读消息数（私信、@、回复、点赞等）

    Returns:
        各类未读消息数量
    """
    cred = get_cred()
    try:
        result = await session.get_unread_messages(credential=cred)
        return json.dumps(stringify_ids(result), ensure_ascii=False)
    except Exception as e:
        return json.dumps({"error": str(e)}, ensure_ascii=False)


# ========== Tool 23: 最近收到的回复 ==========

@tool()
async def bili_received_replies(num: int = 30, cursor: str = "", max_pages: int = 3) -> str:
    """Read reply notifications with lossless target IDs and resumable pagination."""
    import re
    cred = get_cred()
    try:
        state = _inbox_cursor(cursor, "received")
    except (TypeError, ValueError) as error:
        return json.dumps({"error": str(error), "invalid_cursor": True}, ensure_ascii=False)
    flat, seen, errors = [], set(), []
    has_more, calls, last_view = True, 0, 0
    while has_more and calls < max(1, min(int(max_pages or 3), 10)) and len(flat) < max(1, min(int(num or 30), 200)):
        try:
            kwargs = {"credential": cred}
            if state.get("id"):
                kwargs.update(last_reply_id=int(state["id"]), reply_time=int(state.get("time") or 0))
            result = stringify_ids(await session.get_replies(**kwargs))
            rows = result.get("items")
            if not isinstance(rows, list):
                raise ValueError("Reply-notification page omitted items")
        except Exception as error:
            errors.append({"code": "fetch_failed", "error": str(error)[:200]})
            break
        calls += 1
        last_view = result.get("last_view_at", last_view)
        for notice in rows:
            item, who = notice.get("item") or {}, notice.get("user") or {}
            uri = str(item.get("uri") or "")
            match_bv = re.search(r"BV[0-9A-Za-z]{10}", uri)
            match_opus = re.search(r"(?:/opus/|t\.bilibili\.com/)(\d+)", uri)
            bvid = match_bv.group(0) if match_bv else ""
            opus_id = match_opus.group(1) if match_opus else ""
            aid = str(item.get("subject_id") or "0")
            if not bvid and not opus_id and item.get("business") != "动态" and aid != "0":
                try:
                    bvid = video.Video(aid=int(aid), credential=cred).get_bvid()
                except Exception:
                    pass
            root, rpid = str(item.get("root_id") or "0"), str(item.get("source_id") or item.get("root_id") or "0")
            target = {"kind": "opus" if opus_id else "video", "rpid": rpid, "root": root,
                      **({"opus_id": opus_id} if opus_id else {"bvid": bvid, "aid": aid})}
            key = f"opus:{opus_id}:{rpid}" if opus_id else f"comment:{rpid}"
            if key in seen:
                continue
            seen.add(key)
            t = int(notice.get("reply_time") or notice.get("ctime") or 0)
            row = {"id": key, "source": "received", "target": target, "root_rpid": root, "reply_rpid": rpid,
                   "oid": aid, "bvid": bvid, "opus_id": opus_id, "uid": str(who.get("mid") or "0"),
                   "user": str(who.get("nickname") or ""), "said": str(item.get("source_content") or "")[:4000],
                   "my_comment": str(item.get("title") or "")[:1000], "title": str(item.get("detail_title") or ""),
                   "time": t, "time_str": ts_to_day(t), "days_ago": _days_ago(t), "requires_context": not bool(bvid or opus_id)}
            if opus_id:
                row["how_to_reply"] = f"bili_reply_opus(opus_id='{opus_id}', rpid='{rpid}', root='{root}', text='…')"
            elif bvid:
                row["how_to_reply"] = f"bili_reply(bvid='{bvid}', rpid='{rpid}', root='{root}', text='…')"
            flat.append(row)
        platform_cursor = result.get("cursor") or {}
        has_more = bool(rows) and not bool(platform_cursor.get("is_end", False))
        if has_more:
            end = rows[-1]
            next_state = {"kind": "received", "id": str(platform_cursor.get("id") or end.get("id") or "0"),
                          "time": int(platform_cursor.get("time") or end.get("reply_time") or 0)}
            if next_state["id"] == "0" or next_state == state:
                errors.append({"code": "cursor_stalled", "error": "回复通知游标不能前进"})
                break
            state = next_state
    return json.dumps({"count": len(flat), "items": flat, "last_view_at": last_view, "has_more": has_more,
                       "next_cursor": _cursor_text(state) if has_more else "", "pages_read": calls, "partial_errors": errors,
                       **({"error": errors[0]["error"]} if errors and not calls else {}),
                       "hint": "有效回复全部进入待办；按 target.kind 使用视频或动态回复工具。next_cursor 保存下一页，缺失目标进入待处理而不是假装已回复。"}, ensure_ascii=False)



# ========== Tool 24: 最近收到的@和点赞 ==========

@tool()
async def bili_received_at_and_likes() -> str:
    """
    获取最近收到的@提及和点赞通知

    Returns:
        包含 at 和 likes 两部分的通知数据
    """
    cred = get_cred()
    result = {}
    try:
        result["at"] = await session.get_at(credential=cred)
    except Exception as e:
        result["at_error"] = str(e)
    try:
        result["likes"] = await session.get_likes(credential=cred)
    except Exception as e:
        result["likes_error"] = str(e)
    return json.dumps(stringify_ids(result), ensure_ascii=False)


# ========== Tool 25: 点赞 / @ 通知（拍平版） ==========

def _notice_user(u) -> dict:
    """通知里的用户对象只留要用的三样（原始对象带头像链接/粉丝数，白占 token）。"""
    if not isinstance(u, dict):
        return {"uid": 0, "name": ""}
    return {"uid": u.get("mid") or 0, "name": u.get("nickname") or ""}


@tool()
async def bili_my_notices(num: int = 10) -> str:
    """
    看最近谁赞了你、谁 @ 了你（拍平成一行一条）

    Args:
        num: 各取几条（默认 10，最多 30）

    Returns:
        点赞 / @ 两部分；count=0 是"最近没人赞/没人@"，不是工具坏了
    """
    cred = get_cred()
    n = max(1, min(int(num or 10), 30))
    out = {"likes": [], "ats": []}

    # ① 点赞：session.get_likes() → {total:{items:[{users:[…], item:{…}, counts, like_time}]}, latest:{…}}
    #    ⚠️ 一条通知里 users 是**一批人**（B站 把连着的赞合并成一条），counts 才是真赞数。
    try:
        lk = await session.get_likes(credential=cred)
        raw = ((lk.get("total") or {}).get("items")) or []
        # 按时间倒序取最新 n 条
        raw = sorted([x for x in raw if isinstance(x, dict)],
                     key=lambda x: x.get("like_time") or 0, reverse=True)[:n]
        for x in raw:
            item = x.get("item") or {}
            users = [_notice_user(u) for u in (x.get("users") or [])]
            t = x.get("like_time") or 0
            out["likes"].append({
                "count": x.get("counts") or 0,        # 这一条通知合并了几个赞
                "users": users[:3],                   # 名字只给前三个，别让模型读一串名单
                "user": (users[0]["name"] if users else ""),
                "uid": (users[0]["uid"] if users else 0),
                "business": item.get("business") or "",   # "评论" / "动态"
                "type": item.get("type") or "",
                "title": (item.get("title") or "").strip()[:200],   # 被赞的那条（她自己写的）
                "uri": item.get("uri") or "",
                "item_id": item.get("item_id") or 0,  # 被赞的 rpid（想再点进去看用得上）
                "time": t,
                "time_str": ts_to_day(t),
                "days_ago": _days_ago(t),
            })
    except Exception as e:
        out["likes_error"] = str(e)

    # ② @ 我：session.get_at() → {cursor, items:[{id, user, at_time, item:{…}}]}
    try:
        at = await session.get_at(credential=cred)
        raw = (at.get("items") if isinstance(at, dict) else None) or []
        raw = sorted([x for x in raw if isinstance(x, dict)],
                     key=lambda x: x.get("at_time") or 0, reverse=True)[:n]
        for x in raw:
            item = x.get("item") or {}
            u = _notice_user(x.get("user"))
            uri = item.get("uri") or ""
            t = x.get("at_time") or 0
            out["ats"].append({
                "user": u["name"],
                "uid": u["uid"],
                "said": (item.get("source_content") or "").strip()[:300],
                # @ 可能在视频、动态、专栏下面 —— 只给出处，不猜类型（猜错会让它去回错地方）
                "uri": uri,
                "bvid": uri.rsplit("/", 1)[-1].split("?")[0] if "/video/" in uri else "",
                "opus_id": uri.split("/opus/")[-1].split("#")[0] if "/opus/" in uri else "",
                "business": item.get("business") or "",
                "title": (item.get("title") or "").strip()[:200],
                "time": t,
                "time_str": ts_to_day(t),
                "days_ago": _days_ago(t),
            })
    except Exception as e:
        out["ats_error"] = str(e)

    out["count"] = len(out["likes"]) + len(out["ats"])
    # ⚠️ 用 .get()：两个都成功时这两个键**根本不存在**（2026-10-20 踩过一次 KeyError，
    #    工具直接崩成一堆 traceback，模型只会看到"这个工具坏了"）
    if out.get("likes_error") and out.get("ats_error"):
        return json.dumps({"error": "点赞和 @ 都没取到：" + out["likes_error"]}, ensure_ascii=False)
    # 一句人话给模型：它不需要重试一封"没人赞"的通知
    out["hint"] = ("最近没人赞也没人 @ 你（正常结果，不是失败）" if out["count"] == 0 else
                   "likes 里 count 是合并后的真赞数、title 是被赞的那条你自己写的评论；ats 里 said 是对方 @ 你说的那句话")
    return json.dumps(stringify_ids(out), ensure_ascii=False)


# ========== Tool 26: 回动态（opus）下面的评论 ==========

_OPUS_TYPE = {
    # basic.comment_type → CommentResourceType
    # 11 = 图文动态（真机验过），17 = 纯文字动态，1 = 视频，12 = 专栏
    11: comment.CommentResourceType.DYNAMIC_DRAW,
    17: comment.CommentResourceType.DYNAMIC,
    1: comment.CommentResourceType.VIDEO,
    12: comment.CommentResourceType.ARTICLE,
    14: comment.CommentResourceType.AUDIO,
}


async def _opus_comment_target(dynamic_id, cred) -> dict:
    """把「动态 id」翻译成「能评论的 oid + 评论区类型」。

    ⚠️ 动态没有 BV 号：`bilibili.com/opus/<id>` 里那串是 **dynamic_id**，
       而评论接口要 `item.basic.comment_id_str`（另一串数字）＋ `comment_type`。
       拿 dynamic_id 直接当 oid 打评论接口恒 -404（"啥都木有"）—— 2026-10-20 踩过。

    🔴🔴 **第二坑（2026-10-20 修）：opus_id 是 19 位大数（约 1.26e18），超过 JS 的
       `Number.MAX_SAFE_INTEGER`（9007199254740991 ≈ 9.0e15）**。宿主是 Node，只要
       中间经过一次 `Number()` / JSON 的 number 解析，末几位就被抹平：
       `1261215102078550023` → `1261215102078550016` ⇒ B站 只会说「没这条动态」。
       所以**整条链路（宿主传参 / 本函数 / 返回值）一律用字符串走**，
       这里只做 `int(str(x))` —— 字符串进来是精确的，转 int 也还是精确的。
    """
    # 收字符串也收 int：字符串优先（精确），int 只在调用方本来就是 Python 精确值时才安全
    did = int(normalize_id(dynamic_id, allow_zero=False))
    d = dynamic.Dynamic(dynamic_id=did, credential=cred)
    info = await d.get_info()
    item = info.get("item") or {}
    basic = item.get("basic") or {}
    mods = item.get("modules") or {}
    cid = basic.get("comment_id_str")
    ctype = basic.get("comment_type")
    if not cid:
        raise RuntimeError("这条动态没有评论区（comment_id_str 为空）")
    return {
        "oid": int(cid),
        "ctype": int(ctype or 11),
        "resource": _OPUS_TYPE.get(int(ctype or 11), comment.CommentResourceType.DYNAMIC_DRAW),
        "author_mid": (mods.get("module_author") or {}).get("mid") or 0,
        "dynamic_id": did,
    }


@tool()
async def bili_opus_comments(opus_id: IdInput, num: int = 30, cursor: str = "", max_pages: int = 3) -> str:
    """Read chronological root and nested comments. Continue next_cursor until complete."""
    try:
        oid_str = normalize_id(opus_id, allow_zero=False)
        cred = get_cred()
        target = await _opus_comment_target(oid_str, cred)
        result = await _scan_inbox_comments(oid=target["oid"], resource=target["resource"], kind="opus", resource_id=oid_str,
                                            credential=cred, me=await _self_mid(cred), cursor=cursor, num=num, max_pages=max_pages)
        return json.dumps({**result, "opus_id": oid_str, "opus_id_is_string": True,
                           "hint": "使用 bili_reply_opus；包含楼中楼，全部页读完前 has_more=true。num 为软批量，不截断已读取的页。"}, ensure_ascii=False)
    except Exception as error:
        return json.dumps({"error": str(error)[:200]}, ensure_ascii=False)



@tool()
async def bili_reply_opus(opus_id: IdInput, text: str, rpid: IdInput = "0", root: IdInput = "0") -> str:
    """
    回复动态（opus）下面的某条评论

    Args:
        opus_id: 动态 id（`bilibili.com/opus/<这串数字>`）。
                 ⚠️ 19 位大数，**必须当字符串传**（传 number 在 JS 那侧掉精度，
                    末几位变 0，B站 直接说"没这条动态"）
        text: 回复内容
        rpid: 要回的那条评论 id（0 = 直接在动态下面发一条新评论）
        root: 楼层根评论 id（回楼中楼时填；回一级评论时不用）

    Returns:
        发表结果（带 rpid 便于判重记账；带 guard_status）
    """
    try:
        oid_str = normalize_id(opus_id, allow_zero=False)
        rpid = normalize_id(rpid)
        root = normalize_id(root)
        if rpid == "0" and root != "0":
            raise ValueError("root requires a nonzero rpid")
    except (TypeError, ValueError) as e:
        return json.dumps({"success": False, "error": str(e), "invalid_id": True,
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    body = (text or "").strip()
    if not body:
        return json.dumps({"success": False, "error": "回复内容是空的",
                           "guard_status": "not_sent"}, ensure_ascii=False)
    try:
        cred = get_cred()
        tgt = await _opus_comment_target(oid_str, cred)
    except Exception as e:
        return json.dumps({"success": False, "error": f"取不到这条动态的评论区：{e}",
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)

    try:
        key = key_opus_reply(oid_str, rpid)
    except Exception as e:
        return json.dumps({"success": False, "error": str(e),
                           "guard_status": "not_sent", "retry_blocked": False}, ensure_ascii=False)
    # 新键是 opus-reply:<opus_id>:<rpid>；旧 unscoped/root 键只读兼容，
    # 否则升级那一刻，昨天回过的那些今天会再回一遍。
    # 🔁 2026-10-25（使用者报「回一个人一条评论两条消息」）：**视频通道回过的同号 rpid 也认**
    #    —— 同一条评论只回一次，不管上一次走的是 bili_reply 还是 bili_reply_opus。
    try:
        guard = _get_runtime_guard()
        # P3-46: 占坑异常（含账本库打不开）包成 fail-closed JSON，原始 traceback 不外泄
        reservation = guard.reserve_send(key, [*legacy_opus_keys(rpid, root), *cross_channel_keys(rpid)])
    except Exception as e:
        return _guard_unavailable(e)
    if not reservation.get("allowed"):
        return _guard_blocked(reservation, "send", "这条动态评论已经回过了")

    async def _send():
        if rpid == "0":
            return await comment.send_comment(
                text=body, oid=tgt["oid"], type_=tgt["resource"], credential=cred,
            )
        actual_root = int(root if root != "0" else rpid)
        return await comment.send_comment(
            text=body, oid=tgt["oid"], type_=tgt["resource"],
            root=actual_root, parent=int(rpid), credential=cred,
        )

    outcome = await _guarded_send(guard, reservation, _send, {"opus_id": oid_str, "rpid": rpid})
    if outcome["guard_status"] != "sent":
        payload = {
            "success": False,
            "error": outcome["error"],
            "code": outcome.get("code"),
            "guard_status": outcome["guard_status"],
            "retry_blocked": outcome["retry_blocked"],
            "already_replied": outcome["guard_status"] == "unknown",
        }
        payload.update({name: outcome[name] for name in ("pace", "reason", "pace_kind", "retry_at", "retryAt",
                        "wait_ms", "waitMs", "wait_seconds", "waitSec") if name in outcome})
        if outcome.get("limit_reached"):
            payload["limit_reached"] = True
            payload["limit_kind"] = outcome.get("limit_kind") or "comment"
        return json.dumps(payload, ensure_ascii=False)
    # ⭐ opus_id 一律回字符串（JS 侧 1e18 这一档 number 必掉精度，账本键会错）
    result = outcome["result"]
    out = {"success": True, "message": "动态评论回复成功", "guard_status": "sent",
           "pace_token": outcome["pace_token"],
           "opus_id": oid_str, "oid": str(tgt["oid"]), "ctype": tgt["ctype"]}
    if isinstance(result, dict):
        for name in ("rpid", "rpid_str", "root", "parent"):
            val = result.get(name)
            if isinstance(val, (int, str)) and str(val).strip() and str(val) != "0":
                out[name] = str(val)
    return json.dumps(stringify_ids(out), ensure_ascii=False)


@tool()
async def bili_my_dynamics(num: int = 30, cursor: str = "", max_pages: int = 3) -> str:
    """Read own dynamic pages; older posts remain reachable through next_cursor."""
    cred = get_cred()
    try:
        state = _inbox_cursor(cursor, "dynamics")
        offset = str(state.get("offset") or "")
        me = await _self_mid(cred)
        if not me:
            raise ValueError("拿不到自己的 UID，登录态可能过期")
        owner = user.User(me, credential=cred)
    except Exception as error:
        return json.dumps({"error": str(error)[:200]}, ensure_ascii=False)
    items, errors, seen = [], [], set()
    has_more, calls = True, 0
    while has_more and calls < max(1, min(int(max_pages or 3), 10)) and len(items) < max(1, min(int(num or 30), 200)):
        try:
            result = await owner.get_dynamics_new(offset=offset)
            rows = result.get("items")
            if not isinstance(rows, list):
                raise ValueError("Dynamic page omitted items")
        except Exception as error:
            errors.append({"code": "fetch_failed", "error": str(error)[:200]})
            break
        calls += 1
        for row in rows:
            opus_id = str(row.get("id_str") or "")
            if not opus_id or opus_id in seen:
                continue
            seen.add(opus_id)
            mods = row.get("modules") or {}
            md, stat = mods.get("module_dynamic") or {}, mods.get("module_stat") or {}
            summ = (((md.get("major") or {}).get("opus") or {}).get("summary") or {})
            text = str(summ.get("text") or (md.get("desc") or {}).get("text") or "")
            t = int((mods.get("module_author") or {}).get("pub_ts") or 0)
            count = int((stat.get("comment") or {}).get("count") or 0)
            items.append({"opus_id": opus_id, "type": row.get("type") or "", "comments": count,
                          "likes": int((stat.get("like") or {}).get("count") or 0), "text": text[:1000], "time": t,
                          "time_str": ts_to_day(t), "days_ago": _days_ago(t), "has_comments": count > 0,
                          "how_to_read": f"bili_opus_comments(opus_id='{opus_id}')"})
        next_offset = str(result.get("offset") or result.get("next_offset") or "")
        has_more = bool(result.get("has_more", bool(next_offset and rows)))
        if has_more and (not next_offset or next_offset == offset):
            errors.append({"code": "cursor_stalled", "error": "动态下一页游标不能前进"})
            break
        offset = next_offset
    return json.dumps({"count": len(items), "items": items, "has_more": has_more,
                       "next_cursor": _cursor_text({"kind": "dynamics", "offset": offset}) if has_more else "",
                       "pages_read": calls, "partial_errors": errors,
                       **({"error": errors[0]["error"]} if errors and not calls else {}),
                       "hint": "动态评论使用 bili_opus_comments。包含旧动态的分页，不以最近几条作为全部动态。"}, ensure_ascii=False)



# ========== Tool 26b: 自己投稿下的评论（2026-10-21 使用者要求：第 0 步优先级最高） ==========

@tool()
async def bili_my_video_comments(num: int = 30, videos: int = 3, cursor: str = "", max_pages: int = 3) -> str:
    """Scan all own uploads and their comment threads, preserving unfinished resources.

    The cursor rotates pending resources; all fetched rows are returned. num is
    a soft batch target rather than a cross-video truncation limit.
    """
    cred = get_cred()
    try:
        state = _inbox_cursor(cursor, "own-videos")
        page = max(1, int(state.get("video_page") or 1))
        pending = state.get("pending") or []
        if not isinstance(pending, list) or len(pending) > 100:
            raise ValueError("Invalid own-video cursor")
        me = await _self_mid(cred)
        if not me:
            raise ValueError("拿不到自己的 UID，登录态可能过期")
        video_more = bool(state.get("video_more", True))
        # A continuation keeps its original page size even if the next caller's
        # UI defaults changed, otherwise pn would jump over older uploads.
        page_size = max(1, min(int(state.get("video_page_size") or videos or 3), 30))
        if not pending and video_more:
            listing = await user.User(me, credential=cred).get_videos(pn=page, ps=page_size)
            rows = (listing.get("list") or {}).get("vlist")
            if not isinstance(rows, list):
                raise ValueError("Upload page omitted vlist")
            pending = [{"aid": str(row.get("aid") or "0"), "bvid": str(row.get("bvid") or ""),
                        "title": str(row.get("title") or "")[:300], "cursor": ""} for row in rows]
            total = (listing.get("page") or {}).get("count")
            video_more = page * page_size < int(total) if total is not None else len(rows) >= page_size
            page += 1
    except Exception as error:
        return json.dumps({"error": str(error)[:200]}, ensure_ascii=False)
    items, looked, errors = [], [], []
    calls = 0
    while pending and calls < max(1, min(int(max_pages or 3), 10)) and len(items) < max(1, min(int(num or 30), 200)):
        selected = pending.pop(0)
        try:
            aid = normalize_id(selected["aid"], allow_zero=False)
            part = await _scan_inbox_comments(oid=int(aid), resource=comment.CommentResourceType.VIDEO,
                kind="video", resource_id=aid, credential=cred, me=me, cursor=str(selected.get("cursor") or ""),
                num=num, max_pages=1, bvid=str(selected.get("bvid") or ""), title=str(selected.get("title") or ""))
        except Exception as error:
            pending.insert(0, selected)
            errors.append({"bvid": selected.get("bvid"), "code": "fetch_failed", "error": str(error)[:200]})
            break
        calls += part["pages_read"]
        items.extend(part["items"])
        looked.append({"aid": aid, "bvid": selected["bvid"], "title": selected["title"]})
        if part["has_more"]:
            pending.append({**selected, "cursor": part["next_cursor"]})
        errors.extend(part["partial_errors"])
        if part["partial_errors"]:
            break
    has_more = bool(pending or video_more)
    next_cursor = _cursor_text({"kind": "own-videos", "video_page": page, "video_page_size": page_size,
                                "video_more": video_more, "pending": pending}) if has_more else ""
    return json.dumps({"count": len(items), "items": items, "videos": looked, "has_more": has_more,
                       "next_cursor": next_cursor, "pages_read": calls, "partial_errors": errors,
                       "hint": "包含自己旧投稿及楼中楼；所有已取到的评论均返回，不再跨视频截断。继续 next_cursor 直到 has_more=false。"}, ensure_ascii=False)



# ========== Tool: 判重账本状态（只读） ==========

@tool()
async def bili_guard_status(bvids: list = None, limit: int = 200, release: list = None) -> str:
    """
    看一眼**永久判重账本**（SQLite，重启不丢、跨进程共用）

    Args:
        bvids: 想核对的 BV 号列表（给了就只查这几条；不给就返回最近刷过的一批）
        limit: 最多返回几条（默认 200，上限 500）
        release: 【unknown 槽位的人工解除入口】要解除的坑位 key 列表。只在人工核实
                 「那次结果不明的发送确实没发出去」之后才用 —— 只有 status='unknown'
                 的行会被删（pending/sent 绝不碰）；非空时本工具不再纯只读。

    Returns:
        counts（seen / sent / pending / unknown 各多少）、seenVideos（已刷过的 BV）、
        activeReads（正在读的）、recentSends（最近发过什么 —— 只有键和元信息，**不含正文**）；
        传了 release 时额外带 released：每个 key 是否真的解除了一行
    """
    guard = _get_runtime_guard()
    released = []
    if release:
        # P1-2: unknown 槽位的人工解除入口 —— release_unknown 只删 unknown 行，
        # 误传 pending/sent 的 key 时返回 false 并原样保留那行，绝不误删。
        for key in release:
            try:
                released.append({"key": str(key), "released": bool(guard.release_unknown(str(key)))})
            except Exception as e:
                released.append({"key": str(key), "released": False, "error": str(e)})
    try:
        data = guard.snapshot(bvids=bvids, limit=limit)
    except Exception as e:
        return json.dumps({"ok": False, "error": str(e), "released": released}, ensure_ascii=False)
    return json.dumps({"ok": True, "released": released, **data}, ensure_ascii=False)


# ========== 启动 ==========

if __name__ == "__main__":
    mcp.run(transport="stdio")
