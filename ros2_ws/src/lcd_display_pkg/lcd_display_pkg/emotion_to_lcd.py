#!/usr/bin/env python3
from __future__ import annotations

import threading
import time
from typing import Any

import rclpy
from rclpy.node import Node
from std_msgs.msg import Bool, String

from lcd_display_pkg.heartbeat import Heart
from lcd_display_pkg.function_menu import FunctionMenuMixin
from lcd_display_pkg.lcd_socket_common import DisplaySocketClient, parse_emotion_payload, parse_emotion_text_payload


def parameter_as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def extract_response_text(raw_text: str) -> str:
    import ast
    import json

    text = str(raw_text).strip()
    if not text:
        return ""

    candidates = [text]
    left = text.find("{")
    right = text.rfind("}")
    if left != -1 and right != -1 and right > left:
        candidates.append(text[left : right + 1])

    for candidate in candidates:
        parsed = None
        try:
            parsed = json.loads(candidate)
        except json.JSONDecodeError:
            try:
                parsed = ast.literal_eval(candidate)
            except (ValueError, SyntaxError):
                parsed = None
        if isinstance(parsed, dict):
            response = parsed.get("response")
            if isinstance(response, str) and response.strip():
                return response.strip()
    return text


class EmotionToLcd(Node, FunctionMenuMixin):
    def __init__(self) -> None:
        super().__init__("emotion_to_lcd")

        self.declare_parameter("topic", "/lcd_display/emotion")
        self.declare_parameter("host", "127.0.0.1")
        self.declare_parameter("port", 8765)
        self.declare_parameter("timeout", 1.0)
        self.declare_parameter("heartbeat_timeout", 5.0)
        self.declare_parameter("default_loop_count", 1)
        self.declare_parameter("default_duration_seconds", 0.0)
        self.declare_parameter("default_fit_mode", "contain")
        self.declare_parameter("default_emotion_scale", 0.85)
        self.declare_parameter("text_topic", "/lcd_display/emotion_text")
        self.declare_parameter("enable_dialog_text", True)
        self.declare_parameter("user_topic", "vocal_detect/asr_result")
        self.declare_parameter("assistant_topic", "tts_node/tts_text")
        self.declare_parameter("assistant_extra_topic", "")
        self.declare_parameter("tts_finish_topic", "tts_node/play_finish")
        self.declare_parameter("text_duration_seconds", 6.0)
        self.declare_parameter("text_scroll_seconds", 6.0)
        self.declare_parameter("text_direction", "left_to_right")
        self.declare_parameter("text_streaming", True)
        self.declare_parameter("text_chars_per_second", 8.0)
        self.declare_parameter("text_stream_pause_seconds", 2.0)
        self.declare_parameter("text_hold_after_tts_seconds", 1.0)
        self.declare_parameter("text_max_chars", 120)
        self.setup_function_menu_parameters()

        self.topic = str(self.get_parameter("topic").value)
        host = str(self.get_parameter("host").value)
        port = int(self.get_parameter("port").value)
        timeout = float(self.get_parameter("timeout").value)
        heartbeat_timeout = float(self.get_parameter("heartbeat_timeout").value)
        self.default_loop_count = int(self.get_parameter("default_loop_count").value)
        self.default_duration_seconds = float(self.get_parameter("default_duration_seconds").value)
        self.default_fit_mode = str(self.get_parameter("default_fit_mode").value)
        self.default_emotion_scale = float(self.get_parameter("default_emotion_scale").value)
        self.text_topic = str(self.get_parameter("text_topic").value).strip()
        self.enable_dialog_text = parameter_as_bool(self.get_parameter("enable_dialog_text").value)
        self.user_topic = str(self.get_parameter("user_topic").value).strip()
        self.assistant_topic = str(self.get_parameter("assistant_topic").value).strip()
        self.assistant_extra_topic = str(self.get_parameter("assistant_extra_topic").value).strip()
        self.tts_finish_topic = str(self.get_parameter("tts_finish_topic").value).strip()
        self.text_duration_seconds = float(self.get_parameter("text_duration_seconds").value)
        self.text_scroll_seconds = float(self.get_parameter("text_scroll_seconds").value)
        self.text_direction = str(self.get_parameter("text_direction").value)
        self.text_streaming = parameter_as_bool(self.get_parameter("text_streaming").value)
        self.text_chars_per_second = max(
            1.0,
            float(self.get_parameter("text_chars_per_second").value),
        )
        self.text_stream_pause_seconds = max(
            0.0,
            float(self.get_parameter("text_stream_pause_seconds").value),
        )
        self.text_hold_after_tts_seconds = max(
            0.0,
            float(self.get_parameter("text_hold_after_tts_seconds").value),
        )
        self.text_max_chars = int(self.get_parameter("text_max_chars").value)

        self.display_active = False
        self.tts_text_active = False
        self.tts_text_generation = 0
        self.tts_clear_lock = threading.RLock()
        self.tts_clear_timer: threading.Timer | None = None
        self.client = DisplaySocketClient(host, port, timeout=timeout)
        self.create_subscription(String, self.topic, self.on_emotion, 10)
        if self.text_topic:
            self.create_subscription(String, self.text_topic, self.on_overlay_text, 10)
        if self.enable_dialog_text:
            if self.user_topic:
                self.create_subscription(String, self.user_topic, self.on_user_text, 10)
            if self.assistant_topic:
                self.create_subscription(String, self.assistant_topic, self.on_assistant_text, 10)
            if self.assistant_extra_topic and self.assistant_extra_topic != self.assistant_topic:
                self.create_subscription(String, self.assistant_extra_topic, self.on_assistant_text, 10)
            if self.tts_finish_topic:
                self.create_subscription(Bool, self.tts_finish_topic, self.on_tts_finish, 10)
        self.heart = Heart(
            self,
            self.get_name() + "/heartbeat",
            heartbeat_timeout,
            self._on_heartbeat_timeout,
            log_heartbeat=False)

        self.get_logger().info(
            "emotion_to_lcd: %s -> %s:%d, loops=%d, duration=%.1fs, fit=%s, scale=%.2f, heartbeat=%.1fs, text_topic=%s"
            % (
                self.topic,
                host,
                port,
                self.default_loop_count,
                self.default_duration_seconds,
                self.default_fit_mode,
                self.default_emotion_scale,
                heartbeat_timeout,
                self.text_topic or "<disabled>",
            )
        )
        if self.enable_dialog_text:
            self.get_logger().info(
                "emotion text dialog topics: user=%s, assistant=%s, assistant_extra=%s"
                % (
                    self.user_topic or "<disabled>",
                    self.assistant_topic or "<disabled>",
                    self.assistant_extra_topic or "<disabled>",
                )
            )

    def _mark_inactive(self) -> None:
        self.display_active = False
        if hasattr(self, "heart"):
            self.heart.heartbeat_stamp = 0

    def _refresh_heartbeat(self) -> None:
        if hasattr(self, "heart"):
            self.heart.heartbeat_stamp = time.time() + self.heart.timeout

    def _stop_emotion_display(self, log_message: str | None = None) -> None:
        self._mark_inactive()
        self._cancel_pending_tts_clear(clear_active=True)
        if log_message:
            self.get_logger().info(log_message)
        if self.return_to_functions_on_exit:
            self.client.send({"command": "stop_emotion"})
            response = self.show_function_menu()
        else:
            response = self.client.send({"command": "stop_emotion"})
        if response is None:
            self.get_logger().warn("LCD service connection failed", throttle_duration_sec=5)
        elif not response.get("ok"):
            self.get_logger().warn(f"LCD service error: {response}", throttle_duration_sec=5)

    def _on_heartbeat_timeout(self, heart) -> None:
        if not self.display_active:
            heart.heartbeat_stamp = 0
            return
        self._stop_emotion_display("heartbeat timeout, stopping emotion_to_lcd display")

    def on_emotion(self, message: String) -> None:
        try:
            payload = parse_emotion_payload(
                message.data,
                self.default_loop_count,
                self.default_duration_seconds,
                self.default_fit_mode,
                self.default_emotion_scale,
            )
        except ValueError as exc:
            self.get_logger().warn(f"ignored emotion message: {exc}", throttle_duration_sec=2)
            return

        command = str(payload.get("command", "")).strip().lower()
        is_stop_command = command in {"stop", "stop_emotion", "clear", "clear_emotion"}
        response = self.client.send(payload)
        if response is None:
            self.get_logger().warn("LCD service connection failed", throttle_duration_sec=5)
        elif not response.get("ok"):
            self.get_logger().warn(f"LCD service error: {response}", throttle_duration_sec=5)
        elif is_stop_command:
            self._cancel_pending_tts_clear(clear_active=True)
            self._mark_inactive()
        else:
            self.display_active = True
            self._refresh_heartbeat()

    def send_overlay_text(self, text: str, *, role: str, until_tts_finish: bool = False) -> None:
        generation = self._begin_subtitle_update()
        try:
            payload = parse_emotion_text_payload(
                text,
                default_duration_seconds=self.text_duration_seconds,
                default_scroll_seconds=self.text_scroll_seconds,
                default_role=role,
                default_direction=self.text_direction,
                default_streaming=self.text_streaming,
                default_chars_per_second=self.text_chars_per_second,
                default_stream_loop=until_tts_finish,
                default_stream_pause_seconds=self.text_stream_pause_seconds,
                default_hold_until_clear=until_tts_finish,
                max_chars=self.text_max_chars,
            )
        except ValueError as exc:
            self.get_logger().warn(f"ignored emotion text message: {exc}", throttle_duration_sec=2)
            return

        if payload.get("streaming") and not payload.get("hold_until_clear"):
            text_length = len(str(payload.get("text", "")))
            chars_per_second = max(1.0, float(payload.get("chars_per_second", self.text_chars_per_second)))
            stream_duration = text_length / chars_per_second + 2.0
            payload["duration_seconds"] = max(
                float(payload.get("duration_seconds", self.text_duration_seconds)),
                stream_duration,
            )

        response = self.client.send(payload)
        if response is None:
            self.get_logger().warn("LCD service connection failed", throttle_duration_sec=5)
        elif not response.get("ok"):
            self.get_logger().warn(f"LCD service error: {response}", throttle_duration_sec=5)
        elif until_tts_finish:
            with self.tts_clear_lock:
                if generation == self.tts_text_generation:
                    self.tts_text_active = True

    def on_overlay_text(self, message: String) -> None:
        self.send_overlay_text(message.data, role="assistant")

    def on_user_text(self, message: String) -> None:
        self.send_overlay_text(message.data, role="user")

    def on_assistant_text(self, message: String) -> None:
        self.send_overlay_text(
            extract_response_text(message.data),
            role="assistant",
            until_tts_finish=True,
        )

    def on_tts_finish(self, message: Bool) -> None:
        if not message.data or not self.tts_text_active:
            return
        with self.tts_clear_lock:
            generation = self.tts_text_generation
            if self.tts_clear_timer is not None:
                self.tts_clear_timer.cancel()
            timer = threading.Timer(
                self.text_hold_after_tts_seconds,
                self._clear_tts_text,
                args=(generation,),
            )
            timer.daemon = True
            self.tts_clear_timer = timer
            timer.start()

    def _begin_subtitle_update(self) -> int:
        with self.tts_clear_lock:
            self.tts_text_generation += 1
            generation = self.tts_text_generation
            timer = self.tts_clear_timer
            self.tts_clear_timer = None
            self.tts_text_active = False
        if timer is not None:
            timer.cancel()
        return generation

    def _cancel_pending_tts_clear(self, *, clear_active: bool = False) -> None:
        with self.tts_clear_lock:
            self.tts_text_generation += 1
            timer = self.tts_clear_timer
            self.tts_clear_timer = None
            if clear_active:
                self.tts_text_active = False
        if timer is not None:
            timer.cancel()

    def _clear_tts_text(self, generation: int) -> None:
        with self.tts_clear_lock:
            if generation != self.tts_text_generation or not self.tts_text_active:
                return
            response = self.client.send({"command": "clear_emotion_text"})
            if response is None:
                self.get_logger().warn("LCD service connection failed", throttle_duration_sec=5)
            elif not response.get("ok"):
                self.get_logger().warn(f"LCD service error: {response}", throttle_duration_sec=5)
            else:
                self.tts_text_active = False
            self.tts_clear_timer = None

    def destroy_node(self) -> bool:
        self._cancel_pending_tts_clear(clear_active=True)
        self._stop_emotion_display()
        self.client.close()
        return super().destroy_node()


def main() -> None:
    rclpy.init()
    node = EmotionToLcd()
    try:
        rclpy.spin(node)
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == "__main__":
    main()
