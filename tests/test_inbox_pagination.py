"""Real reader functions, fake SDK transport: no imports of credentials or network code."""
import ast
import json
import types
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / "vendor" / "bilibili-mcp" / "mcp_server.py"
FUNCTIONS = {"_inbox_cursor", "_cursor_text", "_more_comments", "_comment_item", "_scan_inbox_comments", "_dm_media", "_dm_session_page",
             "bili_dm_list", "bili_dm_thread", "bili_received_replies", "bili_my_dynamics", "bili_my_video_comments", "bili_opus_comments"}


def ident(value, allow_zero=True):
    if isinstance(value, bool) or not str(value).isdigit() or (not allow_zero and int(value) == 0):
        raise ValueError("Invalid ID")
    return str(int(value))


def load_readers():
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    selected = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in FUNCTIONS]
    for node in selected:
        node.decorator_list = []
    async def me(_):
        return 999
    async def name(*_):
        return "fixture"
    async def opus_target(value, _):
        return {"oid": int(value), "resource": 11}
    ns = {"json": json, "IdInput": str, "get_cred": lambda: object(), "normalize_id": ident,
          "stringify_ids": lambda value: value, "_self_mid": me, "_dm_nickname": name,
          "_dm_text_of": lambda row: (json.loads(row.get("content") or "{}") or {}).get("content", ""),
          "_ts_to_str": str, "ts_to_day": str, "_days_ago": lambda _: 0, "_opus_comment_target": opus_target}
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(SOURCE), "exec"), ns)
    return ns


def message(uid, seq, kind=1, timestamp=10):
    return {"sender_uid": uid, "msg_seqno": seq, "msg_type": kind, "timestamp": timestamp,
            "content": json.dumps({"content": "你好"} if kind == 1 else {"title": "分享视频"})}


def reply(number, children=0, me=False):
    return {"rpid": str(number), "root": 0, "ctime": number, "rcount": children,
            "member": {"mid": 999 if me else 123, "uname": "测试"}, "content": {"message": "内容"}}


class InboxPagination(unittest.IsolatedAsyncioTestCase):
    async def test_session_continuation_uses_sdk_endpoint_with_microsecond_cursor(self):
        ns = load_readers()
        calls = []
        async def first(**kwargs):
            calls.append(("first", kwargs))
            return {"session_list": []}
        class Api:
            def __init__(self, **kwargs):
                calls.append(("api", kwargs))
            def update_params(self, **kwargs):
                calls.append(("params", kwargs))
                return self
            @property
            def result(self):
                async def response():
                    return {"session_list": []}
                return response()
        ns["session"] = types.SimpleNamespace(get_sessions=first, Api=Api, API={"session": {"get": {"url": "fixture"}}})
        await ns["_dm_session_page"]("credential-fixture")
        await ns["_dm_session_page"]("credential-fixture", 1234567890123456)
        self.assertEqual(calls[0][0], "first")
        self.assertEqual(calls[2][1]["begin_ts"], 1234567890123456)
        self.assertEqual(calls[2][1]["session_type"], 1)

    async def test_dm_pages_include_nontext_and_filter_own_or_system(self):
        ns = load_readers()
        calls = []
        async def page(_, begin=0):
            calls.append(begin)
            if not begin:
                return {"has_more": True, "session_list": [
                    {"session_type": 1, "session_ts": 100, "talker_id": 123, "last_msg": message(123, 90, 2)},
                    {"session_type": 1, "session_ts": 101, "talker_id": 124, "last_msg": message(999, 91)},
                    {"session_type": 1, "system_msg_type": 1, "session_ts": 102, "talker_id": 125, "last_msg": message(125, 92)}]}
            return {"has_more": False, "session_list": [
                {"session_type": 1, "session_ts": 99, "talker_id": 126, "last_msg": message(126, 93, 7)}]}
        ns["_dm_session_page"] = page
        first = json.loads(await ns["bili_dm_list"](num=1, max_pages=1))
        self.assertEqual(len(first["items"]), 1)
        self.assertEqual(first["items"][0]["media"][0]["kind"], "image")
        self.assertTrue(first["has_more"])
        second = json.loads(await ns["bili_dm_list"](cursor=first["next_cursor"]))
        self.assertEqual(second["items"][0]["target"], {"kind": "dm", "uid": "126", "msg_seqno": "93"})
        self.assertEqual(calls, [0, 100])
        self.assertFalse(second["has_more"])

    async def test_thread_pages_keep_attachment_and_own_context(self):
        ns = load_readers()
        async def fetch(**kwargs):
            if not kwargs["begin_seqno"]:
                return {"has_more": True, "messages": [message(123, 92, 2), message(999, 91)]}
            return {"has_more": False, "messages": [message(123, 90, 7, 9)]}
        ns["session"] = types.SimpleNamespace(fetch_session_msgs=fetch)
        result = json.loads(await ns["bili_dm_thread"]("123", num=100))
        self.assertEqual([row["msg_seqno"] for row in result["items"]], ["90", "91", "92"])
        self.assertTrue(result["items"][1]["is_me"])
        self.assertEqual(result["items"][0]["media"][0]["kind"], "share")

    async def test_notifications_resume_and_route_dynamic_without_fake_bv(self):
        ns = load_readers()
        calls = []
        async def notices(**kwargs):
            calls.append(kwargs.get("last_reply_id"))
            second = kwargs.get("last_reply_id") == 100
            return {"cursor": {"is_end": second, "id": 99 if second else 100, "time": 20}, "items": [
                {"id": 99 if second else 100, "reply_time": 20, "user": {"mid": "123"}, "item": {
                    "uri": "https://www.bilibili.com/opus/9007199254740993" if second else "https://www.bilibili.com/video/BV1234567890",
                    "root_id": "800", "source_id": "802" if second else "801", "source_content": "消息"}}]}
        ns["session"] = types.SimpleNamespace(get_replies=notices)
        result = json.loads(await ns["bili_received_replies"](num=100))
        self.assertEqual(calls, [None, 100])
        self.assertEqual(len(result["items"]), 2)
        self.assertEqual(result["items"][1]["target"]["kind"], "opus")
        self.assertIn("bili_reply_opus", result["items"][1]["how_to_reply"])
        self.assertFalse(result["has_more"])

    async def test_comment_roots_and_subthreads_are_lossless_across_small_batches(self):
        ns = load_readers()
        calls = []
        async def roots(oid, kind, page, order, **_):
            calls.append(("root", page))
            rows = [reply(1, children=3, me=True), reply(2)] if page == 1 else [reply(3)]
            return {"page": {"count": 3, "size": 2}, "replies": rows}
        class Comment:
            def __init__(self, oid, kind, root, **_):
                self.root = root
            async def get_sub_comments(self, page_index, page_size):
                calls.append(("child", page_index))
                rows = [reply(11), reply(12)] if page_index == 1 else [reply(13)]
                return {"page": {"count": 3, "size": 2}, "replies": rows}
        ns["comment"] = types.SimpleNamespace(get_comments=roots, Comment=Comment, OrderType=types.SimpleNamespace(TIME=0))
        cursor, items = "", []
        for _ in range(10):
            result = json.loads(await ns["bili_opus_comments"]("1000", num=1, max_pages=1, cursor=cursor))
            items.extend(result["items"])
            cursor = result["next_cursor"]
            if not result["has_more"]:
                break
        self.assertEqual({row["rpid"] for row in items}, {"1", "2", "3", "11", "12", "13"})
        self.assertEqual(len(items), 6)
        self.assertEqual(next(row for row in items if row["rpid"] == "13")["root"], "1")
        self.assertEqual(len(calls), 4)

    async def test_own_video_scan_reaches_old_uploads_and_never_truncates_fetched_page(self):
        ns = load_readers()
        visited = []
        class User:
            def __init__(self, *_args, **_kwargs):
                pass
            async def get_videos(self, pn, ps):
                return {"page": {"count": 3}, "list": {"vlist": [{"aid": pn, "bvid": f"BV{pn:010d}", "title": "测试"}]}}
        async def roots(oid, kind, page, order, **_):
            visited.append(oid)
            return {"page": {"count": 2, "size": 20}, "replies": [reply(oid * 100), reply(oid * 100 + 1)]}
        ns["user"] = types.SimpleNamespace(User=User)
        ns["comment"] = types.SimpleNamespace(get_comments=roots, OrderType=types.SimpleNamespace(TIME=0),
            CommentResourceType=types.SimpleNamespace(VIDEO=1))
        cursor, items = "", []
        for _ in range(10):
            result = json.loads(await ns["bili_my_video_comments"](num=1, videos=1, max_pages=1, cursor=cursor))
            self.assertEqual(result["count"], len(result["items"]))
            items.extend(result["items"])
            cursor = result["next_cursor"]
            if not result["has_more"]:
                break
        self.assertEqual(visited, [1, 2, 3])
        self.assertEqual(len(items), 6, "both comments fetched with num=1 must survive")

    async def test_dynamic_listing_continues_older_pages_without_slicing(self):
        ns = load_readers()
        offsets = []
        class User:
            def __init__(self, *_args, **_kwargs):
                pass
            async def get_dynamics_new(self, offset=""):
                offsets.append(offset)
                return {"has_more": not bool(offset), "offset": "old" if not offset else "", "items": [
                    {"id_str": "20" if offset else "10", "modules": {}},
                    {"id_str": "21" if offset else "11", "modules": {}}]}
        ns["user"] = types.SimpleNamespace(User=User)
        first = json.loads(await ns["bili_my_dynamics"](num=1, max_pages=1))
        second = json.loads(await ns["bili_my_dynamics"](num=1, cursor=first["next_cursor"]))
        self.assertEqual(first["count"], 2)
        self.assertEqual(second["count"], 2)
        self.assertEqual(offsets, ["", "old"])
        self.assertFalse(second["has_more"])

    async def test_partial_thread_error_preserves_failed_task_and_invalid_cursor_does_not_fetch(self):
        ns = load_readers()
        calls = []
        async def roots(*args, **_):
            calls.append(args)
            raise RuntimeError("offline fixture failure")
        ns["comment"] = types.SimpleNamespace(get_comments=roots, OrderType=types.SimpleNamespace(TIME=0))
        failed = json.loads(await ns["bili_opus_comments"]("1000"))
        self.assertTrue(failed["has_more"])
        self.assertEqual(failed["partial_errors"][0]["code"], "fetch_failed")
        self.assertEqual(json.loads(failed["next_cursor"])["tasks"], [{"root": "0", "page": 1}])
        bad = json.loads(await ns["bili_opus_comments"]("2000", cursor=failed["next_cursor"]))
        self.assertIn("another resource", bad["error"])
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
