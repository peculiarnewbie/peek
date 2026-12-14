"""Peek provider protocol v1. Keep stdout for frames."""
import json
import os
import re
import struct
import sys
import threading
from dataclasses import dataclass

_HEADER = struct.Struct("<IBQ")
_MAX_REQUEST = 1024 * 1024
_OPEN, _CLOSE, _TEXT, _BINARY, _LOG, _ABOUT, _OFFER, _OPERATION = 1, 2, 3, 4, 6, 7, 8, 9
_MAX_OPERATION_ARGS = 4096
_MAX_OPERATION_RESULT = 16 * 1024
_REMOTE_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,47}$")
_REMOTE_CONTRACT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")
settings = json.loads(os.environ.get("PEEK_SETTINGS", "{}"))
data_dir = os.environ.get("PEEK_DATA_DIR")
view_only = os.environ.get("PEEK_VIEW_ONLY") == "1"


def text(value):
    return {"kind": "text", "text": str(value)}


_BUTTON_OPTIONS = {"active", "disabled", "icon", "confirm", "note", "style"}

def button(label, action, args=None, options=None, **kwargs):
    command = {"t": action}
    if args is not None:
        command["args"] = args
    merged = {}
    if options is not None:
        if not isinstance(options, dict):
            raise TypeError("button options must be a dictionary")
        merged.update(options)
    merged.update(kwargs)
    return {
        "kind": "button", "label": label, "do": command,
        **{key: value for key, value in merged.items() if key in _BUTTON_OPTIONS},
    }


_ROUTE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")

def open_app(label, route=None):
    if not isinstance(label, str) or not label.strip() or len(label) > 80:
        raise TypeError("open_app needs a label of 1–80 characters")
    if route is not None and (not isinstance(route, str) or not _ROUTE.fullmatch(route)):
        raise TypeError("open_app route must be 1-96 letters, digits, underscores or dashes")
    item = {"kind": "open", "label": label}
    if route is not None:
        item["route"] = route
    return item


@dataclass
class _Download:
    path: str
    name: str


def offer(path, name=None):
    return _Download(os.fspath(path), name)


def log(line):
    _send(_LOG, 0, str(line).encode())


def _validate_remote(remote):
    if remote is None:
        return None
    if not isinstance(remote, dict) or not isinstance(remote.get("contract"), str) or not _REMOTE_CONTRACT.fullmatch(remote["contract"]):
        raise TypeError("remote.contract must be 1-96 ASCII letters, digits, dots, underscores or dashes")
    operations = remote.get("operations")
    if not isinstance(operations, dict) or not 1 <= len(operations) <= 32:
        raise TypeError("remote.operations must contain 1-32 operations")
    checked = {}
    for name, operation in operations.items():
        label = operation.get("label") if isinstance(operation, dict) else None
        effect = operation.get("effect") if isinstance(operation, dict) else None
        file = operation.get("file", False) if isinstance(operation, dict) else False
        run = operation.get("run") if isinstance(operation, dict) else None
        if (not isinstance(name, str) or not _REMOTE_NAME.fullmatch(name) or
                not isinstance(label, str) or not label.strip() or len(label) > 80 or
                any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in label) or
                effect not in ("read", "write") or not callable(run) or
                not isinstance(file, bool) or (file and effect != "write")):
            raise TypeError(f"Invalid remote operation: {name}")
        checked[name] = {"label": label, "effect": effect, "run": run, "file": file}
    return {"contract": remote["contract"], "operations": checked}


def _bounded_json(value, limit, message):
    try:
        payload = json.dumps(value, allow_nan=False, ensure_ascii=False, separators=(",", ":")).encode()
    except (TypeError, ValueError, OverflowError, RecursionError):
        raise ValueError(message)
    if len(payload) > limit:
        raise ValueError(message)
    return payload


def _send(kind, channel, message):
    payload = message if isinstance(message, bytes) else json.dumps(message, allow_nan=False).encode()
    if kind == _ABOUT and len(payload) > 4096:
        raise ValueError("ABOUT exceeds 4096 bytes.")
    sys.stdout.buffer.write(_HEADER.pack(len(payload), kind, channel) + payload)
    sys.stdout.buffer.flush()


def _frames(stream):
    while True:
        header = stream.read(_HEADER.size)
        if len(header) < _HEADER.size:
            return
        size, kind, channel = _HEADER.unpack(header)
        if size > _MAX_REQUEST:
            while size:
                chunk = stream.read(min(size, 65536))
                if not chunk:
                    return
                size -= len(chunk)
            continue
        payload = stream.read(size)
        if len(payload) != size:
            return
        yield kind, channel, payload


# A provider process runs one plugin. Events go only to its open app pages.
_channels = {}
# A timer can call refresh while the main thread reads stdin. Screen events
# and actions can also call refresh directly from inside a callback.
_dispatch = threading.RLock()


def publish(event):
    with _dispatch:
        for channel, (place, _) in _channels.items():
            if place == "app":
                _send(_TEXT, channel, event)


def publish_binary(value):
    """Send bytes to open app pages, evaluating a callable only when needed."""
    with _dispatch:
        recipients = [channel for channel, (place, _) in _channels.items() if place == "app"]
        if not recipients:
            return 0
        data = value() if callable(value) else value
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise TypeError("publish_binary expects bytes.")
        payload = bytes(data)
        for channel in recipients:
            _send(_BINARY, channel, payload)
        return len(recipients)


def refresh():
    """Redraw open Stats views and app snapshots after an external change."""
    with _dispatch:
        for channel, (_, snapshot) in _channels.items():
            if snapshot:
                try:
                    _send(_TEXT, channel, snapshot())
                except Exception as error:
                    log(error)
                    _send(_TEXT, channel, {"t": "error", "why": "Could not refresh view."})


def define_plugin(*, card=None, stats=None, toolbar=None, app=None, actions=None, queries=None, remote=None,
                  on_screen=None, on_shutdown=None):
    remote = _validate_remote(remote)
    views = {"card": card, "page": stats, "toolbar": toolbar}
    about = {"places": [key for key, render in views.items() if render]}
    if app is not None:
        about["page"] = app.get("directory", "page")
    if on_screen:
        about["events"] = ["screen"]
    if remote:
        about["remote"] = {
            "contract": remote["contract"],
            "operations": {name: {"label": operation["label"], "effect": operation["effect"],
                                  **({"file": True} if operation["file"] else {})}
                            for name, operation in remote["operations"].items()},
        }
    _send(_ABOUT, 0, about)

    def reply(channel, value, message):
        if "ref" in message:
            value["ref"] = message["ref"]
        _send(_TEXT, channel, value)

    def render(place):
        result = views[place]()
        view = {"items": result} if isinstance(result, list) else dict(result)
        if view_only and place == "toolbar":
            view["items"] = [
                {**item, "disabled": "View only"}
                if item.get("kind") == "button" else item
                for item in view["items"]
            ]
        elif view_only:
            view["items"] = [item for item in view["items"] if item["kind"] != "button"]
        response = {"t": "view", "place": place, "view": view}
        for key in ("again", "record"):
            if key in view:
                response[key] = view.pop(key)
        return response

    def receive(kind, channel, message):
        def refuse(why):
            reply(channel, {"t": "error", "why": why}, message)

        if not channel:
            if (kind == _TEXT and on_screen and message.get("t") == "event"
                    and message.get("screen") in ("active", "idle")):
                on_screen(message["screen"])
            return
        if kind == _OPEN:
            page = app is not None and message.get("from") == "page"
            _channels.pop(channel, None)
            if page and app.get("snapshot"):
                _send(_TEXT, channel, app["snapshot"]())
            _channels[channel] = ("app", app.get("snapshot")) if page else ("card", None)
            return
        place, _ = _channels.get(channel, (None, None))
        if not place:
            return
        if kind == _OPERATION:
            if (not remote or message.get("t") != "operation" or message.get("contract") != remote["contract"] or
                    not isinstance(message.get("name"), str)):
                _send(_TEXT, channel, {"t": "error", "why": "Unknown operation."})
                return
            operation = remote["operations"].get(message["name"])
            if not operation or message.get("effect") != operation["effect"] or operation["file"] != ("file" in message):
                _send(_TEXT, channel, {"t": "error", "why": "Unknown operation."})
                return
            if operation["effect"] == "write" and view_only:
                _send(_TEXT, channel, {"t": "error", "why": "This machine is view-only."})
                return
            try:
                _bounded_json(message.get("args"), _MAX_OPERATION_ARGS, "Operation arguments too large.")
                if operation["file"]:
                    file = message["file"]
                    if (not isinstance(file, dict) or not isinstance(file.get("path"), str) or not file["path"] or
                            not isinstance(file.get("name"), str) or not file["name"] or
                            type(file.get("size")) is not int or file["size"] < 0):
                        raise ValueError("Invalid attachment.")
                    value = operation["run"](message.get("args"), file)
                else:
                    value = operation["run"](message.get("args"))
                result = _bounded_json({"t": "result", "value": value}, _MAX_OPERATION_RESULT, "Operation result too large.")
                _send(_TEXT, channel, result)
                if operation["effect"] == "write":
                    refresh()
            except ValueError as error:
                why = str(error) if str(error) in ("Operation arguments too large.", "Operation result too large.") else "Operation failed."
                _send(_TEXT, channel, {"t": "error", "why": why})
            except Exception:
                _send(_TEXT, channel, {"t": "error", "why": "Operation failed."})
            return
        if kind == _BINARY:
            if not view_only and place == "app" and app.get("on_binary"):
                response = app["on_binary"](message)
                if isinstance(response, (bytes, bytearray, memoryview)):
                    _send(_BINARY, channel, bytes(response))
                elif isinstance(response, dict) and isinstance(response.get("t"), str):
                    _send(_TEXT, channel, response)
            return
        if message.get("t") == "view":
            target = message.get("place", "card")
            if target not in ("card", "page", "toolbar") or not views[target]:
                return refuse("Unknown view.")
            if place != "app":
                _channels[channel] = (target, (lambda: render("page")) if target == "page" else None)
            return reply(channel, render(target), message)

        write = message.get("t") == "do"
        if write and view_only:
            return refuse("This machine is view-only.")
        if not write and (place != "app" or message.get("t") != "query"):
            return refuse("Unknown request.")
        methods = actions if write else queries
        call = message.get("do" if write else "query")
        method = call.get("t") if isinstance(call, dict) else None
        if not isinstance(method, str) or not methods or method not in methods:
            return refuse("Unknown request.")
        value = methods[method](call.get("args"))
        if place == "app" and isinstance(value, _Download):
            reply_data = {"path": value.path, "name": value.name, "ref": message.get("ref")}
            _send(_OFFER, channel, reply_data)
        elif place in ("card", "toolbar") and views[place]:
            reply(channel, render(place), message)
        elif place != "page":
            reply(channel, {"t": "result", "value": value if place == "app" else None}, message)
        if write:
            refresh()

    try:
        for kind, channel, payload in _frames(sys.stdin.buffer):
            if kind == _CLOSE:
                with _dispatch:
                    _channels.pop(channel, None)
                continue
            if kind not in (_OPEN, _TEXT, _BINARY, _OPERATION):
                continue
            message = payload
            if kind != _BINARY:
                try:
                    message = json.loads(payload)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(message, dict):
                    continue
            try:
                with _dispatch:
                    receive(kind, channel, message)
            except Exception as error:
                log(error)
                if channel:
                    reply(channel, {"t": "error", "why": "Provider failed."},
                          message if isinstance(message, dict) else {})
    finally:
        with _dispatch:
            _channels.clear()
        if on_shutdown:
            on_shutdown()
