#!/usr/bin/env python3
"""Serve one generated review board and store its visitor notes locally."""

import argparse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from math import isfinite
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from threading import Lock
from urllib.parse import urlsplit
from uuid import UUID

NOTES_API = "/api/notes"


def validate_note(payload, views):
    if not isinstance(payload, dict):
        raise ValueError("留言必须是对象")
    note_id = str(UUID(payload["id"]))
    text = payload["text"].strip()
    if not 0 < len(text) <= 2000:
        raise ValueError("留言长度无效")
    note = {"id": note_id, "text": text}
    if "view" not in payload and "rect" not in payload:
        return note
    view = payload["view"]
    board_width, board_height = views[view]
    x, y, width, height = (payload["rect"][key] for key in ("x", "y", "width", "height"))
    if not (all(type(value) in (int, float) and isfinite(value) for value in (x, y, width, height))
            and x >= 0 and y >= 0 and width > 0 and height > 0
            and x + width <= board_width + 1e-7
            and y + height <= board_height + 1e-7):
        raise ValueError("备注范围超出视图")
    return {**note, "view": view, "rect": {"x": x, "y": y, "width": width, "height": height}}


class Notes:
    def __init__(self, path, views):
        self.path = path
        self.views = views
        self.lock = Lock()
        self.items = {}
        if path.exists():
            saved = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(saved, list):
                raise ValueError("留言文件必须是数组")
            for item in saved:
                note = validate_note(item, views)
                note["createdAt"] = item["createdAt"]
                self.items[note["id"]] = note

    def snapshot(self):
        with self.lock:
            return list(self.items.values())

    def add(self, note):
        with self.lock:
            existing = self.items.get(note["id"])
            if existing is not None:
                if all(existing.get(key) == note.get(key) for key in ("text", "view", "rect")):
                    return 200, existing
                return 409, {"error": "留言 ID 已被使用"}

            note = {**note, "createdAt": datetime.now(timezone.utc).isoformat()}
            updated = [*self.items.values(), note]
            temp_path = None
            try:
                with NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent, delete=False) as temp:
                    temp_path = Path(temp.name)
                    json.dump(updated, temp, ensure_ascii=False, indent=2)
                    temp.write("\n")
                os.replace(temp_path, self.path)
            finally:
                if temp_path is not None:
                    temp_path.unlink(missing_ok=True)
            self.items[note["id"]] = note
            return 201, note


class ReviewHandler(BaseHTTPRequestHandler):
    def send_content(self, status, content, media_type):
        self.send_response(status)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
        self.send_content(status, body, "application/json; charset=utf-8")

    def request_path(self):
        return self.path.partition("?")[0]

    def do_GET(self):
        path = self.request_path()
        if path == "/":
            self.send_content(200, self.server.html, "text/html; charset=utf-8")
        elif path == NOTES_API:
            self.send_json(200, self.server.notes.snapshot())
        else:
            self.send_error(404)

    do_HEAD = do_GET

    def do_POST(self):
        if self.request_path() != NOTES_API:
            self.send_error(404)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(415)
            return
        host = self.headers.get("Host", "").lower()
        try:
            origin = urlsplit(self.headers.get("Origin", ""))
        except ValueError:
            self.send_error(403)
            return
        if not host or origin.scheme not in ("http", "https") or origin.netloc.lower() != host:
            self.send_error(403)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_error(400)
            return
        if not 0 < length <= 16_384:
            self.send_error(413)
            return
        try:
            self.connection.settimeout(10)
            payload = json.loads(self.rfile.read(length))
            note = validate_note(payload, self.server.notes.views)
        except (AttributeError, KeyError, OSError, OverflowError, TypeError, ValueError):
            self.send_error(400)
            return
        try:
            status, result = self.server.notes.add(note)
        except OSError:
            self.send_error(500)
            return
        self.send_json(status, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("board", type=Path, help="用 --review 生成的 HTML")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--notes", type=Path, help="留言 JSON，默认与 HTML 同名，后缀为 .notes.json")
    args = parser.parse_args()
    note_file = args.notes or args.board.with_suffix(".notes.json")
    try:
        html = args.board.read_text(encoding="utf-8")
        data_block = re.search(r'<script id="board-data" type="application/json">(.*?)</script>', html, re.S)
        data = json.loads(data_block[1]) if data_block else {}
        if data.get("review") is not True or data.get("readOnly") is not True:
            raise ValueError("请使用 build_board.py --review 生成评审画板")
        if args.board.resolve() == note_file.resolve():
            raise ValueError("存储文件和画板文件必须是不同路径")
        if not note_file.parent.is_dir():
            raise ValueError("留言文件的目录不存在")
        views = {view["id"]: (view["width"], view["height"]) for view in data["views"]}
        notes = Notes(note_file, views)
        with ThreadingHTTPServer(("127.0.0.1", args.port), ReviewHandler) as server:
            server.html = html.encode()
            server.notes = notes
            print(f"评审画板 http://127.0.0.1:{server.server_port}/，留言文件 {note_file.resolve()}", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
