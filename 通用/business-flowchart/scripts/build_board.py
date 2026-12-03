#!/usr/bin/env python3
"""Validate a board model and render an offline HTML document."""
import argparse
import base64
import json
import re
import sys
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[1] / "assets"
WEBP_URI = "data:image/webp;base64,"
PORTS = {"left", "right", "top", "bottom"}
CARD_WIDTH, CARD_HEIGHT, MARGIN = 216, 122, 32


def require(condition, message):
    if not condition:
        raise ValueError(message)


def identifier(obj, location):
    value = obj.get("id")
    require(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", value),
            f"{location}.id 必须由字母、数字、下划线、点或短横线组成，且以字母或数字开头")
    return value


def text_fields(obj, names, location):
    for name in names:
        require(name not in obj or isinstance(obj[name], str), f"{location}.{name} 必须是字符串")


def title(obj, location):
    require(isinstance(obj.get("title"), str) and obj["title"].strip(), f"{location}.title 不能为空")


def strings(value):
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def objects(obj, key, location, *, nonempty=False):
    value = obj.get(key)
    require(isinstance(value, list) and (value or not nonempty) and
            all(isinstance(item, dict) for item in value), f"{location}.{key} 必须是对象数组")
    return value


def number(value):
    return type(value) in (int, float) and MARGIN <= value <= 100_000


def register(obj, registered, location):
    value = identifier(obj, location)
    require(value not in registered, f"{location} 存在重复 ID {value}")
    registered.add(value)
    return value


def validate_nodes(view, location):
    nodes = objects(view, "nodes", location, nonempty=True)
    fields_by_node = {}
    columns = min(4, len(nodes))
    for index, node in enumerate(nodes):
        node_id = register(node, set(fields_by_node), location + ".nodes")
        scope = location + "/" + node_id
        title(node, scope)
        text_fields(node, ("name", "group", "description"), scope)
        require(strings(node.get("rows", [])), f"{scope}.rows 必须是字符串数组")
        require(view["kind"] != "er" or "fields" in node, f"{scope} 缺少 ER 字段清单")
        fields = objects(node, "fields", scope) if "fields" in node else []
        names = set()
        for field in fields:
            text_fields(field, ("name", "type", "note"), scope)
            name = field.get("name")
            require(isinstance(name, str) and name.strip() and name not in names, f"{scope} 字段名缺失或重复")
            require(strings(field.get("keys", [])), f"{scope}/{name}.keys 必须是字符串数组")
            names.add(name)
        fields_by_node[node_id] = names
        require(("x" in node) == ("y" in node), f"{scope} 的 x 和 y 必须同时提供")
        node.setdefault("x", MARGIN + index % columns * (CARD_WIDTH + 104))
        node.setdefault("y", MARGIN + index // columns * (CARD_HEIGHT + 82))
        require(number(node["x"]) and number(node["y"]), f"{scope} 坐标超出范围 {MARGIN}–100000")
    for axis, dimension, size in (("x", "width", CARD_WIDTH), ("y", "height", CARD_HEIGHT)):
        minimum = max(node[axis] for node in nodes) + size + MARGIN
        view.setdefault(dimension, min(100_000, minimum + (84 if axis == "x" else 100)))
        require(number(view[dimension]) and view[dimension] >= minimum,
                f"{location}.{dimension} 必须容纳全部卡片，且不超过 100000")
    return fields_by_node


def validate_edges(view, fields_by_node, location):
    view.setdefault("edges", [])
    ids = set()
    for edge in objects(view, "edges", location):
        edge_id = register(edge, ids, location + ".edges")
        scope = location + "/" + edge_id
        text_fields(edge, ("label",), scope)
        require(type(edge.get("custom", False)) is bool, f"{scope}.custom 必须是布尔值")
        for side in ("from", "to"):
            end = edge.get(side)
            require(isinstance(end, str) and end in fields_by_node, f"{scope}.{side} 指向不存在的卡片")
            port = edge.get(side + "Port")
            require(port is None or (isinstance(port, str) and port in PORTS), f"{scope}.{side}Port 无效")
            fields = edge.get(side + "Fields", [])
            require(strings(fields) and set(fields) <= fields_by_node[end], f"{scope}.{side}Fields 含未知字段")
        require(len(edge.get("fromFields", [])) == len(edge.get("toFields", [])),
                f"{scope} 两端字段数必须相同")
        if "labelOffset" in edge:
            point = edge["labelOffset"]
            require(isinstance(point, dict) and
                    all(type(point.get(axis)) in (int, float) and abs(point[axis]) <= view[dimension]
                        for axis, dimension in (("x", "width"), ("y", "height"))),
                    f"{scope}.labelOffset 必须是画板范围内的偏移量")
        if edge.get("bends") is not None:
            for point in objects(edge, "bends", scope):
                require(all(type(point.get(axis)) in (int, float) and 0 <= point[axis] <= view[dimension]
                            for axis, dimension in (("x", "width"), ("y", "height"))),
                        f"{scope}.bends 坐标必须在画板范围内")
        require(not edge.get("custom") or edge["from"] != edge["to"], f"{scope} 自定义连线需要不同端点")


def validate(model):
    require(isinstance(model, dict), "画板模型必须是对象")
    identifier(model, "board")
    title(model, "board")
    require(type(model.get("readOnly", False)) is bool, "board.readOnly 必须是布尔值")
    view_ids = set()
    for view in objects(model, "views", "board", nonempty=True):
        location = register(view, view_ids, "board.views")
        title(view, location)
        require(view.get("kind") in ("er", "model"), f"{location}.kind 必须是 er 或 model")
        validate_edges(view, validate_nodes(view, location), location)


def embed_screenshots(model, directory):
    images = {}
    for view in model["views"]:
        for node in view["nodes"]:
            if "screenshots" not in node:
                continue
            scope = f'{view["id"]}/{node["id"]}'
            for shot in objects(node, "screenshots", scope):
                src = shot.get("src")
                require(isinstance(src, str) and src.strip(), f"{scope}.screenshots 缺少 src")
                text_fields(shot, ("caption",), scope)
                if src in images:
                    shot["src"] = images[src]
                    continue
                if src.startswith(WEBP_URI):
                    try:
                        payload = base64.b64decode(src[len(WEBP_URI):], validate=True)
                    except ValueError as exc:
                        raise ValueError(f"{scope}.screenshots 的 WebP 编码无效") from exc
                else:
                    path = Path(src)
                    require(path.suffix.lower() == ".webp" and not path.is_absolute() and
                            not re.match(r"^[a-z][a-z0-9+.-]*:", src, flags=re.I),
                            f"{scope}.screenshots 需要相对于模型 JSON 的本地 .webp 文件")
                    payload = (directory / path).read_bytes()
                require(len(payload) >= 20 and payload[:4] == b"RIFF" and payload[8:12] == b"WEBP" and
                        payload[12:16] in (b"VP8 ", b"VP8L", b"VP8X") and
                        int.from_bytes(payload[4:8], "little") + 8 == len(payload),
                        f"{scope}.screenshots 的文件内容必须是 WebP")
                images[src] = shot["src"] = WEBP_URI + base64.b64encode(payload).decode("ascii")


def build(model, *, review=False):
    document = {**model, "review": review}
    encoded = json.dumps(document, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    # Prevent input text from ending the embedded JSON block.
    encoded = encoded.replace("<", "\\u003c")
    replacements = {
        "BOARD_DATA": encoded,
        "BOARD_CSS": (ASSETS / "board.css").read_text(encoding="utf-8"),
        "BOARD_JS": (ASSETS / "board.js").read_text(encoding="utf-8"),
    }
    for slot, filename in {"REVIEW_HTML": "review.html", "REVIEW_CSS": "review.css", "REVIEW_JS": "review.js"}.items():
        replacements[slot] = (ASSETS / filename).read_text(encoding="utf-8") if review else ""
    template = (ASSETS / "board.html").read_text(encoding="utf-8")
    return re.sub(r"/\* (BOARD_DATA|BOARD_CSS|BOARD_JS|REVIEW_CSS|REVIEW_JS) \*/|<!-- (REVIEW_HTML) -->",
                  lambda token: replacements[token[1] or token[2]], template)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path, help="输入 JSON")
    parser.add_argument("output", type=Path, help="输出 HTML")
    parser.add_argument("--read-only", action="store_true", help="生成只读分享版")
    parser.add_argument("--review", action="store_true", help="生成支持访客留言和框选备注的评审版")
    args = parser.parse_args()
    try:
        model = json.loads(args.model.read_text(encoding="utf-8"))
        validate(model)
        embed_screenshots(model, args.model.parent)
        if args.read_only or args.review:
            model["readOnly"] = True
        result = build(model, review=args.review)
        with args.output.open("x", encoding="utf-8") as output:
            output.write(result)
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(args.output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
