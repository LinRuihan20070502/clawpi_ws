#!/usr/bin/env python3
from __future__ import annotations

import json
import socket
import threading
import unicodedata
from typing import Any


class DisplaySocketClient:
    def __init__(self, host: str = "127.0.0.1", port: int = 8765, timeout: float = 1.0) -> None:
        self.host = host
        self.port = int(port)
        self.timeout = float(timeout)
        self.socket: socket.socket | None = None
        self.file = None
        self.lock = threading.RLock()

    def connect(self) -> bool:
        with self.lock:
            if self.socket is not None and self.file is not None:
                return True
            try:
                self.socket = socket.create_connection((self.host, self.port), timeout=self.timeout)
                self.socket.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
                self.file = self.socket.makefile("rwb")
                self.file.readline()
                return True
            except OSError:
                self.close()
                return False

    def close(self) -> None:
        with self.lock:
            if self.file is not None:
                try:
                    self.file.close()
                except OSError:
                    pass
            if self.socket is not None:
                try:
                    self.socket.close()
                except OSError:
                    pass
            self.file = None
            self.socket = None

    def send(self, payload: dict[str, Any]) -> dict[str, Any] | None:
        with self.lock:
            if not self.connect() or self.file is None:
                return None
            try:
                line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
                self.file.write(line.encode("utf-8"))
                self.file.flush()
                response = self.file.readline()
                if not response:
                    self.close()
                    return None
                return json.loads(response.decode("utf-8"))
            except (OSError, json.JSONDecodeError):
                self.close()
                return None


def _has_any(payload: dict[str, Any], keys: tuple[str, ...]) -> bool:
    return any(key in payload and payload[key] not in (None, "") for key in keys)


def parse_emotion_payload(
    data: str,
    default_loop_count: int = 1,
    default_duration_seconds: float = 0.0,
    default_fit_mode: str = "contain",
    default_emotion_scale: float = 0.85,
) -> dict[str, Any]:
    text = str(data).strip()
    if not text:
        raise ValueError("empty emotion message")

    lowered = text.lower()
    if lowered in {"stop", "stop_emotion", "clear_emotion"}:
        return {"command": "stop_emotion"}
    if lowered == "clear":
        return {"command": "clear"}

    if text.startswith("{"):
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid emotion JSON: {exc}") from exc
        if not isinstance(payload, dict):
            raise ValueError("emotion JSON must be an object")
        payload = dict(payload)
    else:
        payload = {"emotion": text}

    if "command" in payload and not _has_any(
        payload,
        ("emotion", "emotion_name", "emotion_id", "emotion_file", "emotion_path", "name", "id", "file", "path"),
    ):
        return payload

    payload.setdefault("screen", "emotion")

    if not _has_any(payload, ("duration", "duration_seconds", "hold_seconds", "seconds")):
        if float(default_duration_seconds) > 0:
            payload["duration_seconds"] = float(default_duration_seconds)

    if not _has_any(payload, ("loop_count", "loops", "repeat_count", "repeat")):
        payload["loop_count"] = max(0, int(default_loop_count))

    if not _has_any(payload, ("fit_mode", "fit")):
        payload["fit_mode"] = str(default_fit_mode or "contain")

    if not _has_any(payload, ("emotion_scale", "scale", "size")):
        payload["emotion_scale"] = float(default_emotion_scale)

    return payload


def normalize_overlay_text(data: str, max_chars: int = 120) -> str:
    text = unicodedata.normalize("NFKC", str(data)).replace("\ufffd", "?")
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")
    text = "".join(
        char
        for char in text
        if char in {"\n", " "}
        or (
            not unicodedata.category(char).startswith("C")
            and not 0xFE00 <= ord(char) <= 0xFE0F
            and not 0xE0100 <= ord(char) <= 0xE01EF
        )
    )
    text = " ".join(line.strip() for line in text.splitlines() if line.strip())
    text = " ".join(text.split())
    if max_chars > 0 and len(text) > max_chars:
        return text[: max(0, max_chars - 3)].rstrip() + "..."
    return text


def parse_emotion_text_payload(
    data: str,
    *,
    default_duration_seconds: float = 6.0,
    default_scroll_seconds: float = 6.0,
    default_role: str = "assistant",
    default_direction: str = "left_to_right",
    default_streaming: bool = False,
    default_chars_per_second: float = 8.0,
    default_stream_loop: bool = False,
    default_stream_pause_seconds: float = 2.0,
    default_hold_until_clear: bool = False,
    max_chars: int = 120,
) -> dict[str, Any]:
    raw_text = str(data).strip()
    if not raw_text:
        raise ValueError("empty emotion text message")

    lowered = raw_text.lower()
    if lowered in {"clear", "stop", "clear_emotion_text", "stop_emotion_text"}:
        return {"command": "clear_emotion_text"}

    if raw_text.startswith("{"):
        try:
            payload = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid emotion text JSON: {exc}") from exc
        if not isinstance(payload, dict):
            raise ValueError("emotion text JSON must be an object")
        payload = dict(payload)
        if "command" in payload and str(payload["command"]).strip().lower() in {
            "clear",
            "stop",
            "clear_emotion_text",
            "stop_emotion_text",
        }:
            return {"command": "clear_emotion_text"}
        text = normalize_overlay_text(
            payload.get("text", payload.get("caption", payload.get("message", payload.get("data", "")))),
            max_chars=max_chars,
        )
    else:
        payload = {}
        text = normalize_overlay_text(raw_text, max_chars=max_chars)

    if not text:
        raise ValueError("emotion text is empty")

    payload["command"] = "emotion_text"
    payload["text"] = text
    payload.setdefault("role", default_role)
    payload.setdefault("direction", default_direction)
    payload.setdefault("duration_seconds", float(default_duration_seconds))
    payload.setdefault("scroll_seconds", float(default_scroll_seconds))
    if default_streaming:
        payload.setdefault("streaming", True)
        payload.setdefault("chars_per_second", max(1.0, float(default_chars_per_second)))
    if default_stream_loop:
        payload.setdefault("stream_loop", True)
        payload.setdefault("stream_pause_seconds", max(0.0, float(default_stream_pause_seconds)))
    if default_hold_until_clear:
        payload.setdefault("hold_until_clear", True)
    return payload
