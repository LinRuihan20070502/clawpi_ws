#!/usr/bin/env python3
from __future__ import annotations

import ast
import base64
import json
import os
import time
import unicodedata
from collections import deque
from typing import Any, Iterator

import rclpy
from rclpy.node import Node
from sensor_msgs.msg import CompressedImage, Image
from std_msgs.msg import String, Bool
from std_srvs.srv import SetBool, Trigger

from lcd_display_pkg.heartbeat import Heart
from lcd_display_pkg.function_menu import FunctionMenuMixin, parameter_as_bool
from lcd_display_pkg.lcd_socket_common import DisplaySocketClient, parse_emotion_payload


def normalize_unicode_text(text: str, *, preserve_newlines: bool = False) -> str:
    normalized = unicodedata.normalize("NFKC", str(text)).replace("\ufffd", "?")
    allowed_controls = {"\r", "\n", "\t"} if preserve_newlines else set()
    return "".join(
        char
        for char in normalized
        if char in allowed_controls
        or (
            not unicodedata.category(char).startswith("C")
            and not 0xFE00 <= ord(char) <= 0xFE0F
            and not 0xE0100 <= ord(char) <= 0xE01EF
        )
    )


def normalize_inline_text(text: str) -> str:
    return " ".join(normalize_unicode_text(text).strip().split())


def normalize_dialog_text(text: str) -> str:
    normalized = normalize_unicode_text(text, preserve_newlines=True)
    normalized = normalized.replace("\r\n", "\n").replace("\r", "\n").replace("\t", "    ")
    lines = [line.rstrip() for line in normalized.split("\n")]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


def is_chinese_language() -> bool:
    language = os.environ.get("ASR_LANGUAGE", "Chinese").strip().lower()
    return language in {"chinese", "zh", "zh_cn", "zh-cn", "cn"}


def extract_response_text(raw_text: str) -> str:
    text = raw_text.strip()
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


class LcdDisplayBridge(Node, FunctionMenuMixin):
    def __init__(self) -> None:
        super().__init__("lcd_display_bridge")

        self.declare_parameter("start", False)
        self.declare_parameter("display_host", "127.0.0.1")
        self.declare_parameter("display_port", 8765)
        self.declare_parameter("display_timeout", 1.0)
        self.declare_parameter("enable_camera", True)
        self.declare_parameter("enable_dialog", True)
        self.declare_parameter("camera_topic", "/depth_cam/rgb/image_raw")
        self.declare_parameter("camera_image_type", "raw")
        self.declare_parameter("camera_fps", 5.0)
        self.declare_parameter("jpeg_quality", 80)
        self.declare_parameter("camera_title", "ROS2 camera")
        self.declare_parameter("user_topic", "vocal_detect/asr_result")
        self.declare_parameter("assistant_topic", "tts_node/tts_text")
        self.declare_parameter("assistant_extra_topic", "agent_process/result")
        self.declare_parameter("dialog_hold_seconds", 8.0)
        self.declare_parameter("dialog_max_messages", 6)
        self.declare_parameter("dialog_page_interval", 2.5)
        self.declare_parameter("dialog_min_page_interval", 0.25)
        self.declare_parameter("tts_finish_topic", "tts_node/play_finish")
        self.declare_parameter("wakeup_topic", "vocal_detect/wakeup")
        self.declare_parameter("show_wakeup_dialog", True)
        self.declare_parameter("wakeup_response_delay", 0.5)
        self.declare_parameter("wakeup_chinese_user_text", "小幻小幻")
        self.declare_parameter("wakeup_chinese_assistant_text", "我在")
        self.declare_parameter("wakeup_english_user_text", "Hello HiWonder")
        self.declare_parameter("wakeup_english_assistant_text", "I'm here")
        self.declare_parameter("publish_wakeup_response_to_tts", False)
        self.declare_parameter("show_thinking_message", False)
        self.declare_parameter("thinking_text", "正在思考...")
        self.declare_parameter("emotion_topic", "/lcd_display/emotion")
        self.declare_parameter("emotion_default_loop_count", 1)
        self.declare_parameter("emotion_default_duration_seconds", 0.0)
        self.declare_parameter("emotion_default_fit_mode", "contain")
        self.declare_parameter("emotion_default_scale", 0.85)
        self.setup_function_menu_parameters()

        self.start_controlled = parameter_as_bool(self.get_parameter("start").value)
        self.display_host = str(self.get_parameter("display_host").value)
        self.display_port = int(self.get_parameter("display_port").value)
        self.display_timeout = float(self.get_parameter("display_timeout").value)
        self.enable_camera = parameter_as_bool(self.get_parameter("enable_camera").value)
        self.enable_dialog = parameter_as_bool(self.get_parameter("enable_dialog").value)
        self.camera_topic = str(self.get_parameter("camera_topic").value)
        self.camera_image_type = str(self.get_parameter("camera_image_type").value).lower()
        self.camera_fps = float(self.get_parameter("camera_fps").value)
        self.jpeg_quality = int(self.get_parameter("jpeg_quality").value)
        self.camera_title = str(self.get_parameter("camera_title").value)
        self.user_topic = str(self.get_parameter("user_topic").value)
        self.assistant_topic = str(self.get_parameter("assistant_topic").value)
        self.assistant_extra_topic = str(self.get_parameter("assistant_extra_topic").value).strip()
        self.dialog_hold_seconds = float(self.get_parameter("dialog_hold_seconds").value)
        self.dialog_max_messages = max(2, int(self.get_parameter("dialog_max_messages").value))
        self.dialog_page_interval = max(0.1, float(self.get_parameter("dialog_page_interval").value))
        self.dialog_min_page_interval = max(0.0, float(self.get_parameter("dialog_min_page_interval").value))
        self.tts_finish_topic = str(self.get_parameter("tts_finish_topic").value)
        self.wakeup_topic = str(self.get_parameter("wakeup_topic").value)
        self.show_wakeup_dialog = parameter_as_bool(self.get_parameter("show_wakeup_dialog").value)
        self.wakeup_response_delay = max(0.0, float(self.get_parameter("wakeup_response_delay").value))
        self.wakeup_chinese_user_text = normalize_inline_text(str(self.get_parameter("wakeup_chinese_user_text").value))
        self.wakeup_chinese_assistant_text = normalize_inline_text(str(self.get_parameter("wakeup_chinese_assistant_text").value))
        self.wakeup_english_user_text = normalize_inline_text(str(self.get_parameter("wakeup_english_user_text").value))
        self.wakeup_english_assistant_text = normalize_inline_text(str(self.get_parameter("wakeup_english_assistant_text").value))
        self.publish_wakeup_response_to_tts = parameter_as_bool(self.get_parameter("publish_wakeup_response_to_tts").value)
        self.show_thinking_message = parameter_as_bool(self.get_parameter("show_thinking_message").value)
        self.thinking_text = normalize_inline_text(str(self.get_parameter("thinking_text").value)) or "..."
        self.emotion_topic = str(self.get_parameter("emotion_topic").value).strip()
        self.emotion_default_loop_count = int(self.get_parameter("emotion_default_loop_count").value)
        self.emotion_default_duration_seconds = float(self.get_parameter("emotion_default_duration_seconds").value)
        self.emotion_default_fit_mode = str(self.get_parameter("emotion_default_fit_mode").value)
        self.emotion_default_scale = float(self.get_parameter("emotion_default_scale").value)

        self.client = DisplaySocketClient(
            self.display_host,
            self.display_port,
            timeout=self.display_timeout,
        )
        self.cv_bridge = None
        self.last_camera_sent_at = 0.0
        self.dialog_until = 0.0
        self.dialog_waiting_for_tts_finish = False
        self.dialog_visible = False
        self.last_warn_at = 0.0
        self.dialog_messages: deque[str] = deque(maxlen=self.dialog_max_messages)
        self.dialog_page_queue: deque[tuple[list[str], float]] = deque()
        self.last_dialog_page_sent_at = 0.0
        self.dialog_layout = self.create_dialog_layout()
        self.pending_assistant = False
        self.tts_text_pub = None
        self.dialog_stream_base_messages: list[str] = []
        self.dialog_stream_role = "assistant"
        self.dialog_stream_lines: list[str] = []
        self.dialog_stream_line_iter: Iterator[str] | None = None
        self.dialog_stream_next_line_count = 0
        self.dialog_stream_last_frame: list[str] | None = None
        self.dialog_stream_pending_frame: tuple[list[str], float] | None = None
        self.running = not self.start_controlled

        self.create_service(Trigger, "~/enter", self.enter_callback)
        self.create_service(Trigger, "~/exit", self.exit_callback)
        self.create_service(SetBool, "~/set_running", self.set_running_callback)

        if self.enable_dialog:
            self.create_subscription(String, self.user_topic, self.on_user_text, 10)
            self.create_subscription(String, self.assistant_topic, self.on_assistant_text, 10)
            if self.assistant_extra_topic and self.assistant_extra_topic != self.assistant_topic:
                self.create_subscription(String, self.assistant_extra_topic, self.on_assistant_text, 10)
            self.create_subscription(Bool, self.tts_finish_topic, self.on_tts_finish, 10)
            self.create_subscription(Bool, self.wakeup_topic, self.on_wakeup, 10)
            if self.publish_wakeup_response_to_tts:
                self.tts_text_pub = self.create_publisher(String, self.assistant_topic, 10)
            self.create_timer(0.1, self.on_dialog_page_timer)

        if self.emotion_topic:
            self.create_subscription(String, self.emotion_topic, self.on_emotion, 10)

        if self.enable_camera:
            if self.camera_image_type == "compressed":
                self.create_subscription(CompressedImage, self.camera_topic, self.on_compressed_image, 10)
            elif self.camera_image_type in {"raw", "image"}:
                self.cv_bridge = self.create_cv_bridge()
                self.create_subscription(Image, self.camera_topic, self.on_raw_image, 10)
            else:
                raise ValueError("camera_image_type must be compressed or raw")

        self.get_logger().info(
            "lcd_display_bridge started, display=%s:%d, camera=%s, dialog=%s, state=%s"
            % (
                self.display_host,
                self.display_port,
                self.enable_camera,
                self.enable_dialog,
                "waiting for ~/enter or ~/set_running" if self.start_controlled else "running",
            )
        )
        if self.enable_camera:
            self.get_logger().info(
                "camera topic=%s, type=%s, fps=%.1f"
                % (
                    self.camera_topic,
                    self.camera_image_type,
                    self.camera_fps,
                )
            )
        if self.enable_dialog:
            self.get_logger().info(
                "dialog user_topic=%s, assistant_topic=%s, assistant_extra_topic=%s, wakeup_topic=%s, tts_finish=%s, hold=%.1fs, page_interval=%.2fs, min_page_interval=%.2fs, emotion_topic=%s"
                % (
                    self.user_topic,
                    self.assistant_topic,
                    self.assistant_extra_topic or "<none>",
                    self.wakeup_topic,
                    self.tts_finish_topic,
                    self.dialog_hold_seconds,
                    self.dialog_page_interval,
                    self.dialog_min_page_interval,
                    self.emotion_topic or "<none>",
                )
            )

        self.heart = Heart(self, self.get_name() + '/heartbeat', 5, self._on_heartbeat_timeout)

    def set_running_state(self, enable: bool) -> None:
        self.running = bool(enable)
        self.last_camera_sent_at = 0.0
        if self.running:
            self.get_logger().info("lcd_display_bridge transfer started")
        else:
            target = "returning to function menu" if self.return_to_functions_on_exit else "clearing LCD screen"
            self.get_logger().info(f"lcd_display_bridge transfer stopped, {target}")
            self.dialog_until = 0.0
            self.dialog_waiting_for_tts_finish = False
            self.dialog_visible = False
            self.pending_assistant = False
            self.dialog_messages.clear()
            self.dialog_page_queue.clear()
            self.clear_dialog_stream()
            if hasattr(self, "heart"):
                self.heart.heartbeat_stamp = 0
            if self.return_to_functions_on_exit:
                self.show_function_menu()
            else:
                self.client.send({"command": "clear"})

    def enter_callback(self, request: Trigger.Request, response: Trigger.Response) -> Trigger.Response:
        self.set_running_state(True)
        response.success = True
        response.message = "enter"
        return response

    def exit_callback(self, request: Trigger.Request, response: Trigger.Response) -> Trigger.Response:
        self.set_running_state(False)
        response.success = True
        response.message = "exit"
        return response

    def set_running_callback(self, request: SetBool.Request, response: SetBool.Response) -> SetBool.Response:
        self.set_running_state(bool(request.data))
        response.success = True
        response.message = "running" if self.running else "stopped"
        return response

    def _on_heartbeat_timeout(self, heart):
        if not self.running:
            heart.heartbeat_stamp = 0
            return
        if self.enable_dialog and not self.enable_camera:
            heart.heartbeat_stamp = 0
            return
        if time.monotonic() < self.dialog_until:
            heart.heartbeat_stamp = 0
            return
        target = "returning to function menu" if self.return_to_functions_on_exit else "clearing LCD screen"
        self.get_logger().info(f"heartbeat timeout, {target}")
        if self.return_to_functions_on_exit:
            self.show_function_menu()
        else:
            self.client.send({"command": "clear"})

    def create_cv_bridge(self):
        try:
            from cv_bridge import CvBridge
        except ImportError as exc:
            raise RuntimeError(
                "camera_image_type=raw requires cv_bridge, install ros-humble-cv-bridge and python3-opencv"
            ) from exc
        return CvBridge()

    def create_dialog_layout(self) -> dict[str, Any]:
        layout = {
            "stage_height": 133,
            "line_height": 21,
            "vertical_gap": 10,
            "max_text_width": 278,
            "max_units_per_line": 32,
        }
        try:
            from PIL import Image, ImageDraw, ImageFont
        except ImportError:
            return layout

        def load_font(size: int, *, latin: bool = False):
            paths = (
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSansCondensed.ttf",
            ) if latin else (
                "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
                "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
                "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            )
            for path in paths:
                if os.path.exists(path):
                    return ImageFont.truetype(path, size=size)
            return ImageFont.load_default()

        canvas = Image.new("RGB", (320, 170))
        draw = ImageDraw.Draw(canvas)
        top_font = load_font(13)
        body_font = load_font(17)
        latin_body_font = load_font(17, latin=True)
        battery_bbox = draw.textbbox((0, 0), "12V", font=top_font)
        battery_height = battery_bbox[3] - battery_bbox[1]
        stage_height = 170 - 5 - (battery_height + 12)
        layout.update(
            {
                "draw": draw,
                "body_font": body_font,
                "latin_body_font": latin_body_font,
                "stage_height": max(80, stage_height),
                "line_height": 21,
                "vertical_gap": 10,
                "max_text_width": 278,
            }
        )
        return layout

    def should_send_camera(self) -> bool:
        if not self.running:
            return False
        if self.enable_dialog and time.monotonic() < self.dialog_until:
            return False
        min_interval = 1.0 / max(0.1, self.camera_fps)
        now = time.monotonic()
        if now - self.last_camera_sent_at < min_interval:
            return False
        self.last_camera_sent_at = now
        return True

    def on_compressed_image(self, message: CompressedImage) -> None:
        if not self.should_send_camera():
            return
        self.send_camera_image(bytes(message.data))

    def on_raw_image(self, message: Image) -> None:
        if not self.should_send_camera():
            return
        if self.cv_bridge is None:
            return
        try:
            import cv2

            cv_image = self.cv_bridge.imgmsg_to_cv2(message, desired_encoding="bgr8")
            encode_params = [int(cv2.IMWRITE_JPEG_QUALITY), max(1, min(100, self.jpeg_quality))]
            ok, encoded = cv2.imencode(".jpg", cv_image, encode_params)
            if not ok:
                self.warn_throttled("jpeg encode failed for raw camera frame")
                return
            self.send_camera_image(encoded.tobytes())
        except Exception as exc:
            self.warn_throttled(f"raw image conversion failed: {exc}")

    def send_camera_image(self, image_bytes: bytes) -> None:
        payload = {
            "screen": "camera",
            "title": self.camera_title,
            "image_base64": base64.b64encode(image_bytes).decode("ascii"),
        }
        response = self.client.send(payload)
        if response is None:
            self.warn_throttled("lcd_display service is not reachable")
        elif not response.get("ok"):
            self.warn_throttled(f"lcd_display returned error: {response}")
        else:
            self.heart.heartbeat_stamp = time.time() + self.heart.timeout

    def on_user_text(self, message: String) -> None:
        if not self.running:
            return
        text = normalize_dialog_text(message.data)
        if not text:
            return
        self.add_dialog_message("user", text)
        if self.show_thinking_message:
            self.add_dialog_message("assistant", self.thinking_text)
            self.pending_assistant = True
        self.send_dialog_messages()

    def on_assistant_text(self, message: String) -> None:
        if not self.running:
            return
        text = normalize_dialog_text(extract_response_text(message.data))
        if not text:
            return
        pending_text = f"assistant:{self.thinking_text}"
        changed = False
        if self.pending_assistant and self.dialog_messages and self.dialog_messages[-1] == pending_text:
            messages = list(self.dialog_messages)
            messages[-1] = f"assistant:{text}"
            self.dialog_messages = deque(messages, maxlen=self.dialog_max_messages)
            changed = True
        elif not self.dialog_messages or self.dialog_messages[-1] != f"assistant:{text}":
            self.add_dialog_message("assistant", text)
            changed = True
        self.pending_assistant = False
        if not changed:
            return
        self.send_dialog_messages()

    def on_tts_finish(self, message: Bool) -> None:
        if not self.running:
            return
        if message.data and self.dialog_waiting_for_tts_finish:
            self.dialog_waiting_for_tts_finish = False
            self.dialog_until = time.monotonic() + self.dialog_hold_seconds

    def on_wakeup(self, message: Bool) -> None:
        if not self.running:
            return
        if not message.data or not self.show_wakeup_dialog:
            return
        user_text, assistant_text = self.wakeup_dialog_text()
        self.get_logger().info(user_text)
        self.dialog_page_queue.clear()
        self.clear_dialog_stream()
        self.add_dialog_message("user", user_text)
        self.send_dialog_payload(self.fit_dialog_messages_to_screen(list(self.dialog_messages)))
        self.add_dialog_message("assistant", assistant_text)
        self.get_logger().info(assistant_text)
        delay = min(self.wakeup_response_delay, self.dialog_page_interval)
        self.dialog_page_queue.append((self.fit_dialog_messages_to_screen(list(self.dialog_messages)), delay))
        if self.tts_text_pub is not None:
            self.tts_text_pub.publish(String(data=assistant_text))

    def on_emotion(self, message: String) -> None:
        if not self.running:
            return
        try:
            payload = parse_emotion_payload(
                message.data,
                self.emotion_default_loop_count,
                self.emotion_default_duration_seconds,
                self.emotion_default_fit_mode,
                self.emotion_default_scale,
            )
        except ValueError as exc:
            self.warn_throttled(f"ignored emotion message: {exc}")
            return

        response = self.client.send(payload)
        if response is None:
            self.warn_throttled("lcd_display service is not reachable")
        elif not response.get("ok"):
            self.warn_throttled(f"lcd_display returned error: {response}")

    def wakeup_dialog_text(self) -> tuple[str, str]:
        if is_chinese_language():
            return self.wakeup_chinese_user_text, self.wakeup_chinese_assistant_text
        return self.wakeup_english_user_text, self.wakeup_english_assistant_text

    def add_dialog_message(self, role: str, text: str) -> None:
        text = normalize_dialog_text(text)
        if not text:
            return
        normalized = "assistant" if role != "user" else "user"
        self.dialog_messages.append(f"{normalized}:{text}")

    def push_dialog_message(self, role: str, text: str) -> None:
        self.add_dialog_message(role, text)
        self.send_dialog_messages()

    def send_dialog_messages(self) -> None:
        self.dialog_page_queue.clear()
        self.clear_dialog_stream()
        first_frame = self.start_dialog_stream(list(self.dialog_messages))
        self.send_dialog_payload(first_frame)

    def start_dialog_hold(self) -> None:
        self.dialog_waiting_for_tts_finish = True
        self.dialog_visible = True
        self.dialog_until = float("inf")

    def send_dialog_payload(self, messages: list[str], *, reset_hold: bool = True) -> None:
        payload = {
            "screen": "dialog",
            "prompt": "",
            "messages": messages,
            "replace_messages": True,
        }
        response = self.client.send(payload)
        self.last_dialog_page_sent_at = time.monotonic()
        if reset_hold:
            self.start_dialog_hold()
        elif not self.enable_camera:
            self.dialog_until = float("inf")
        if response is None:
            self.warn_throttled("lcd_display service is not reachable")
        elif not response.get("ok"):
            self.warn_throttled(f"lcd_display returned error: {response}")
        else:
            self.heart.heartbeat_stamp = 0

    def on_dialog_page_timer(self) -> None:
        if not self.running:
            return
        if not self.dialog_page_queue:
            if self.dialog_stream_pending_frame is None:
                self.clear_dialog_if_expired()
                return
            next_messages, delay = self.dialog_stream_pending_frame
            if time.monotonic() - self.last_dialog_page_sent_at < delay:
                self.clear_dialog_if_expired()
                return
            self.dialog_stream_pending_frame = None
            self.dialog_stream_last_frame = next_messages
            self.send_dialog_payload(next_messages, reset_hold=False)
            self.prepare_next_dialog_stream_frame()
            self.clear_dialog_if_expired()
            return

        next_messages, delay = self.dialog_page_queue[0]
        if time.monotonic() - self.last_dialog_page_sent_at < delay:
            self.clear_dialog_if_expired()
            return
        self.dialog_page_queue.popleft()
        self.send_dialog_payload(next_messages, reset_hold=False)
        self.clear_dialog_if_expired()

    def clear_dialog_if_expired(self) -> None:
        if not self.dialog_visible or self.dialog_waiting_for_tts_finish:
            return
        if self.dialog_page_queue or self.dialog_stream_pending_frame is not None:
            return
        if self.dialog_until == float("inf") or time.monotonic() < self.dialog_until:
            return
        self.dialog_visible = False
        self.dialog_until = 0.0
        self.clear_dialog_stream()
        if self.return_to_functions_on_exit:
            response = self.show_function_menu()
        else:
            response = self.client.send({"command": "clear"})
        if response is None:
            self.warn_throttled("lcd_display service is not reachable")
        elif not response.get("ok"):
            self.warn_throttled(f"lcd_display returned error: {response}")

    def clear_dialog_stream(self) -> None:
        self.dialog_stream_base_messages = []
        self.dialog_stream_role = "assistant"
        self.dialog_stream_lines = []
        self.dialog_stream_line_iter = None
        self.dialog_stream_next_line_count = 0
        self.dialog_stream_last_frame = None
        self.dialog_stream_pending_frame = None

    def start_dialog_stream(self, messages: list[str]) -> list[str]:
        if not messages:
            return []

        latest_role, latest_text = self.parse_dialog_message(messages[-1])
        line_iter = self.iter_dialog_text_lines(latest_text)
        latest_lines = self.read_initial_dialog_lines(line_iter)
        if not latest_lines:
            return []

        partial_text = self.join_dialog_lines(latest_lines)
        first_frame_messages = messages[:-1] + [self.format_dialog_message(latest_role, partial_text)]
        first_frame = self.fit_dialog_messages_to_screen(first_frame_messages)

        self.dialog_stream_base_messages = list(messages[:-1])
        self.dialog_stream_role = latest_role
        self.dialog_stream_lines = latest_lines
        self.dialog_stream_line_iter = line_iter
        self.dialog_stream_next_line_count = len(latest_lines) + 1
        self.dialog_stream_last_frame = first_frame
        self.prepare_next_dialog_stream_frame()
        return first_frame

    def prepare_next_dialog_stream_frame(self) -> None:
        self.dialog_stream_pending_frame = None
        while self.dialog_stream_line_iter is not None:
            try:
                next_line = next(self.dialog_stream_line_iter)
            except StopIteration:
                self.clear_dialog_stream()
                return
            self.dialog_stream_lines.append(next_line)
            line_count = len(self.dialog_stream_lines)
            self.dialog_stream_next_line_count += 1
            partial_text = self.join_dialog_lines(self.dialog_stream_lines[:line_count])
            if not partial_text:
                continue
            frame_messages = self.dialog_stream_base_messages + [
                self.format_dialog_message(self.dialog_stream_role, partial_text)
            ]
            fitted_messages = self.fit_dialog_messages_to_screen(frame_messages)
            if self.dialog_stream_last_frame is not None and fitted_messages == self.dialog_stream_last_frame:
                continue
            delay = self.dialog_line_delay(self.dialog_stream_lines[line_count - 1])
            self.dialog_stream_pending_frame = (fitted_messages, delay)
            return
        self.clear_dialog_stream()

    def read_initial_dialog_lines(self, line_iter: Iterator[str]) -> list[str]:
        lines: list[str] = []
        max_lines = self.max_visible_dialog_lines()
        for line in line_iter:
            lines.append(line)
            if len(lines) >= max_lines or self.dialog_line_has_sentence_end(line):
                break
        return lines

    def dialog_line_delay(self, line: str) -> float:
        ratio = self.dialog_line_width_ratio(line)
        delay = self.dialog_page_interval * ratio
        return min(self.dialog_page_interval, max(self.dialog_min_page_interval, delay))

    def dialog_line_width_ratio(self, line: str) -> float:
        text = line.rstrip()
        if not text:
            return 0.0
        max_width = max(1, int(self.dialog_layout["max_text_width"]))
        measured_width = self.dialog_text_width(text)
        if measured_width is not None:
            return min(1.0, max(0.0, measured_width / max_width))
        units = sum(1 if char.isascii() else 2 for char in text)
        max_units = max(1, int(self.dialog_layout["max_units_per_line"]))
        return min(1.0, max(0.0, units / max_units))

    def first_dialog_frame_line_count(self, lines: list[str]) -> int:
        max_lines = self.max_visible_dialog_lines()
        for index, line in enumerate(lines, start=1):
            if self.dialog_line_has_sentence_end(line):
                return max(1, min(index, max_lines))
        return 1

    def dialog_line_has_sentence_end(self, line: str) -> bool:
        return any(mark in line for mark in ("。", "！", "？", ".", "!", "?"))

    def join_dialog_lines(self, lines: list[str]) -> str:
        return "\n".join(lines).rstrip()

    def fit_dialog_messages_to_screen(self, messages: list[str]) -> list[str]:
        fitted = list(messages)
        stage_height = int(self.dialog_layout["stage_height"])
        while len(fitted) > 1 and self.dialog_messages_height(fitted) > stage_height - 3:
            fitted.pop(0)
        return fitted

    def dialog_messages_height(self, messages: list[str]) -> int:
        if not messages:
            return 0
        vertical_gap = int(self.dialog_layout["vertical_gap"])
        return sum(self.dialog_message_height(message) for message in messages) + vertical_gap * (len(messages) - 1)

    def dialog_message_height(self, message: str) -> int:
        _role, text = self.parse_dialog_message(message)
        lines = self.wrap_dialog_text(text)
        line_height = int(self.dialog_layout["line_height"])
        visible_lines = min(len(lines), self.max_visible_dialog_lines())
        return visible_lines * line_height + 12

    def max_visible_dialog_lines(self) -> int:
        line_height = int(self.dialog_layout["line_height"])
        stage_height = int(self.dialog_layout["stage_height"])
        return max(1, min(5, (stage_height - 12) // line_height))

    def format_dialog_message(self, role: str, text: str) -> str:
        normalized_role = "user" if role == "user" else "assistant"
        return f"{normalized_role}:{normalize_dialog_text(text)}"

    def parse_dialog_message(self, message: str) -> tuple[str, str]:
        lowered = message.lower()
        for prefix in ("user:", "assistant:", "bot:", "robot:", "ai:"):
            if lowered.startswith(prefix):
                role = "user" if prefix == "user:" else "assistant"
                return role, message[len(prefix) :].strip()
        return "assistant", message.strip()

    def wrap_dialog_text(self, text: str) -> list[str]:
        return list(self.iter_dialog_text_lines(text)) or [""]

    def iter_dialog_text_lines(self, text: str) -> Iterator[str]:
        text = normalize_dialog_text(text)
        max_width = int(self.dialog_layout["max_text_width"])
        if self.dialog_text_width("") is not None:
            for raw_line in text.split("\n"):
                if raw_line == "":
                    yield ""
                    continue
                current = ""
                for char in raw_line:
                    candidate = current + char
                    candidate_width = self.dialog_text_width(candidate) or 0
                    if current and candidate_width > max_width:
                        yield current
                        current = char
                    else:
                        current = candidate
                if current:
                    yield current
            return

        max_units = int(self.dialog_layout["max_units_per_line"])
        for raw_line in text.split("\n"):
            if raw_line == "":
                yield ""
                continue
            current = ""
            current_units = 0
            for char in raw_line:
                char_units = 1 if char.isascii() else 2
                if current and current_units + char_units > max_units:
                    yield current
                    current = char
                    current_units = char_units
                else:
                    current += char
                    current_units += char_units
            if current:
                yield current

    def dialog_text_width(self, text: str) -> int | None:
        draw = self.dialog_layout.get("draw")
        body_font = self.dialog_layout.get("body_font")
        latin_font = self.dialog_layout.get("latin_body_font")
        if draw is None or body_font is None:
            return None

        width = 0
        for char in text:
            category = unicodedata.category(char)
            use_latin = char.isascii() or (
                category.startswith(("N", "S"))
                and unicodedata.east_asian_width(char) not in {"W", "F"}
            )
            char_font = latin_font if use_latin and latin_font is not None else body_font
            bbox = draw.textbbox((0, 0), char, font=char_font)
            width += bbox[2] - bbox[0]
        return width

    def warn_throttled(self, message: str) -> None:
        now = time.monotonic()
        if now - self.last_warn_at < 2.0:
            return
        self.last_warn_at = now
        self.get_logger().warn(message)

    def destroy_node(self) -> bool:
        if self.return_to_functions_on_exit:
            self.show_function_menu()
        else:
            self.client.send({"command": "clear"})
        self.client.close()
        return super().destroy_node()


def main() -> None:
    rclpy.init()
    node = LcdDisplayBridge()
    try:
        rclpy.spin(node)
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == "__main__":
    main()
