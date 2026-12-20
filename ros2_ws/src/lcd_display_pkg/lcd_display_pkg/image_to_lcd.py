#!/usr/bin/env python3
"""ROS2 node: subscribe to image topic, forward to LCD chest display service"""
import base64
import threading
import time

import rclpy
from interfaces.srv import SetString
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import CompressedImage, Image
from std_srvs.srv import SetBool, Trigger

from lcd_display_pkg.heartbeat import Heart
from lcd_display_pkg.function_menu import FunctionMenuMixin
from lcd_display_pkg.lcd_socket_common import DisplaySocketClient


def parameter_as_bool(value) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


class ImageToLcd(Node, FunctionMenuMixin):
    def __init__(self):
        super().__init__("image_to_lcd")

        self.declare_parameter("start", False)
        self.declare_parameter("topic", "/image_raw")
        self.declare_parameter("preview_topic", "/image_raw")
        self.declare_parameter("image_type", "raw")
        self.declare_parameter("host", "127.0.0.1")
        self.declare_parameter("port", 8765)
        self.declare_parameter("fps", 60.0)
        self.declare_parameter("jpeg_quality", 80)
        self.declare_parameter("output_width", 0)
        self.declare_parameter("output_height", 0)
        self.declare_parameter("fit_mode", "cover")
        self.declare_parameter("flip_horizontal", True)
        self.declare_parameter("timeout", 1.0)
        self.declare_parameter("stale_timeout", 5.0)
        self.setup_function_menu_parameters()

        start_controlled = parameter_as_bool(self.get_parameter("start").value)
        topic = self.get_parameter("topic").get_parameter_value().string_value
        self.preview_topic = str(self.get_parameter("preview_topic").value).strip()
        self.image_type = self.get_parameter("image_type").get_parameter_value().string_value
        host = self.get_parameter("host").get_parameter_value().string_value
        port = self.get_parameter("port").get_parameter_value().integer_value
        fps = self.get_parameter("fps").get_parameter_value().double_value
        self.jpeg_quality = self.get_parameter("jpeg_quality").get_parameter_value().integer_value
        self.output_width = max(0, int(self.get_parameter("output_width").value))
        self.output_height = max(0, int(self.get_parameter("output_height").value))
        fit_mode = str(self.get_parameter("fit_mode").value).strip().lower()
        self.fit_mode = fit_mode if fit_mode in {"contain", "cover", "stretch"} else "cover"
        self.flip_horizontal = parameter_as_bool(
            self.get_parameter("flip_horizontal").value
        )
        timeout = self.get_parameter("timeout").get_parameter_value().double_value
        self.stale_timeout = self.get_parameter("stale_timeout").get_parameter_value().double_value

        self.min_interval = 1.0 / max(0.1, fps)
        self.last_sent_at = 0.0
        self.last_image_at = time.monotonic()
        self.running = not start_controlled
        self.preview_mode = self.running and topic == self.preview_topic
        self.image_qos = qos_profile_sensor_data
        self.node_active = True
        self.frame_lock = threading.RLock()
        self.output_lock = threading.RLock()
        self.transfer_generation = 0
        # Frame callbacks wake the sender immediately.  The sender still rate-limits
        # precisely and coalesces frames, so stale frames are never queued.
        self.frame_ready = threading.Condition(self.frame_lock)
        self.stats_lock = threading.RLock()
        self.latest_jpeg = None
        self.latest_jpeg_seq = 0
        self.sent_jpeg_seq = 0
        self.interrupt_emotion_on_next_frame = self.running
        self.stats_started_at = time.monotonic()
        self.stats_received = 0
        self.stats_sent = 0
        self.stats_send_seconds = 0.0
        self.stats_send_samples = 0

        self.client = DisplaySocketClient(host, port, timeout=timeout)
        self.create_service(SetBool, "~/set_running", self.set_running_callback)
        self.create_service(Trigger, "~/pause", self.pause_callback)
        self.create_service(SetString, "~/set_image_topic", self.set_image_topic_callback)

        self.topic = ""
        self.image_sub = None
        self.cv_bridge = None
        self.set_image_topic(topic)

        state = "waiting for ~/set_running" if start_controlled else "running"
        output_size = (
            f"{self.output_width}x{self.output_height}"
            if self.output_width > 0 and self.output_height > 0
            else "source"
        )
        self.get_logger().info(
            f"image_to_lcd: {topic} -> {host}:{port} @ {fps:.0f}fps, output={output_size}, state={state}"
        )

        self.heart = Heart(self, self.get_name() + '/heartbeat', 5, self._on_heartbeat_timeout)
        self.create_timer(0.5, self._stale_image_check)
        self.create_timer(5.0, self._log_transfer_stats)
        threading.Thread(target=self._send_loop, daemon=True).start()

    def set_running_callback(self, request, response):
        with self.frame_ready:
            self.running = bool(request.data)
            self.transfer_generation += 1
            if self.running:
                self.preview_mode = self.topic == self.preview_topic
            self.last_sent_at = 0.0
            self.last_image_at = time.monotonic()
            self.sent_jpeg_seq = self.latest_jpeg_seq
            self.interrupt_emotion_on_next_frame = self.running
            self.frame_ready.notify_all()
        if self.running:
            if hasattr(self, "heart"):
                self.heart.heartbeat_stamp = time.time() + self.heart.timeout
            self.get_logger().info("image_to_lcd transfer started")
        else:
            self.stop_transfer("image_to_lcd transfer stopped")
        response.success = True
        response.message = "running" if self.running else "stopped"
        return response

    def pause_callback(self, request, response):
        self.stop_transfer(
            "image_to_lcd transfer paused",
            hold_screen=True,
        )
        response.success = True
        response.message = "paused"
        return response

    def stop_transfer(self, log_message=None, *, hold_screen=False):
        preview_mode = self.preview_mode
        with self.frame_ready:
            self.running = False
            self.transfer_generation += 1
            self.last_sent_at = 0.0
            self.latest_jpeg = None
            self.sent_jpeg_seq = self.latest_jpeg_seq
            self.interrupt_emotion_on_next_frame = False
            self.frame_ready.notify_all()
        if hasattr(self, "heart"):
            self.heart.heartbeat_stamp = 0
        if log_message:
            if hold_screen:
                target = "keeping the current LCD screen"
            elif preview_mode:
                target = "holding the last frame until the caller selects the next screen"
            elif self.return_to_functions_on_exit:
                target = "returning to function menu"
            else:
                target = "clearing LCD screen"
            self.get_logger().info(f"{log_message}, {target}")
        with self.output_lock:
            if hold_screen:
                pass
            elif self.return_to_functions_on_exit and not preview_mode:
                self.show_function_menu()
            elif not preview_mode:
                self.client.send({"command": "clear"})
        self.preview_mode = False

    def set_image_topic_callback(self, request, response):
        topic = request.data.strip()
        if not topic:
            response.success = False
            response.message = "image topic is empty"
            return response
        if not self.set_image_topic(topic):
            response.success = False
            response.message = f"failed to switch image topic to {topic}"
            return response
        response.success = True
        response.message = f"image topic set to {topic}"
        return response

    def set_image_topic(self, topic):
        if topic == self.topic and self.image_sub is not None:
            return True
        if self.image_sub is not None:
            try:
                self.destroy_subscription(self.image_sub)
            except Exception as e:
                self.get_logger().warn(f"failed to destroy old image subscription: {e}")
            self.image_sub = None

        topic_image_type = self.image_type.strip().lower()
        if topic == self.preview_topic:
            topic_image_type = "raw"
        elif topic.endswith("/compressed"):
            topic_image_type = "compressed"

        try:
            if topic_image_type == "compressed":
                self.image_sub = self.create_subscription(
                    CompressedImage, topic, self._on_compressed, self.image_qos)
            else:
                if self.cv_bridge is None:
                    from cv_bridge import CvBridge
                    self.cv_bridge = CvBridge()
                self.image_sub = self.create_subscription(
                    Image, topic, self._on_raw, self.image_qos)
        except Exception as e:
            self.get_logger().error(f"failed to subscribe image topic {topic}: {e}")
            return False

        # Wait for an in-flight LCD send before committing the new topic. This
        # keeps an old gameplay frame from appearing after the topic switch.
        with self.output_lock:
            self.topic = topic
            self.last_sent_at = 0.0
            self.last_image_at = time.monotonic()
            with self.frame_ready:
                self.latest_jpeg = None
                self.latest_jpeg_seq += 1
                self.sent_jpeg_seq = self.latest_jpeg_seq
                self.transfer_generation += 1
                if self.running:
                    # set_running and set_image_topic are separate ROS services and
                    # can complete in either order. Keep preview ownership tied to
                    # the active topic so a gameplay stream is never reported as
                    # the Key2 camera preview.
                    self.preview_mode = self.topic == self.preview_topic
                    self.interrupt_emotion_on_next_frame = True
                self.frame_ready.notify_all()
        self.get_logger().info(
            f"image_to_lcd image topic: {self.topic} ({topic_image_type})"
        )
        return True

    def _on_heartbeat_timeout(self, heart):
        if not self.running:
            heart.heartbeat_stamp = 0
            return
        if self.preview_mode:
            heart.heartbeat_stamp = time.time() + heart.timeout
            return
        self.stop_transfer("heartbeat timeout, stopping image_to_lcd")

    def _stale_image_check(self):
        if not self.running or self.stale_timeout <= 0:
            return
        if time.monotonic() - self.last_image_at > self.stale_timeout:
            self.stop_transfer("image topic timeout, stopping image_to_lcd")

    def _log_transfer_stats(self):
        now = time.monotonic()
        with self.stats_lock:
            elapsed = max(0.001, now - self.stats_started_at)
            received = self.stats_received
            sent = self.stats_sent
            send_seconds = self.stats_send_seconds
            send_samples = self.stats_send_samples
            self.stats_started_at = now
            self.stats_received = 0
            self.stats_sent = 0
            self.stats_send_seconds = 0.0
            self.stats_send_samples = 0
        if not self.running:
            return
        self.get_logger().info(
            f"LCD frames: input={received / elapsed:.1f}fps, "
            f"sent={sent / elapsed:.1f}fps, replaced={max(0, received - sent)}, "
            f"send={send_seconds / max(1, send_samples) * 1000:.1f}ms"
        )

    def _on_compressed(self, msg: CompressedImage):
        if not self.running:
            return
        self.last_image_at = time.monotonic()
        with self.frame_ready:
            if not self.running:
                return
            self.latest_jpeg = bytes(msg.data)
            self.latest_jpeg_seq += 1
            self.frame_ready.notify()
        with self.stats_lock:
            self.stats_received += 1

    def _on_raw(self, msg: Image):
        if not self.running:
            return
        self.last_image_at = time.monotonic()
        try:
            import cv2
            cv_img = self.cv_bridge.imgmsg_to_cv2(msg, desired_encoding="bgr8")
            if (
                self.output_width > 0
                and self.output_height > 0
                and (cv_img.shape[1], cv_img.shape[0]) != (self.output_width, self.output_height)
            ):
                cv_img = cv2.resize(
                    cv_img,
                    (self.output_width, self.output_height),
                    interpolation=cv2.INTER_AREA,
                )
            params = [int(cv2.IMWRITE_JPEG_QUALITY), max(1, min(100, self.jpeg_quality))]
            ok, buf = cv2.imencode(".jpg", cv_img, params)
            if ok:
                with self.frame_ready:
                    if not self.running:
                        return
                    self.latest_jpeg = buf.tobytes()
                    self.latest_jpeg_seq += 1
                    self.frame_ready.notify()
                with self.stats_lock:
                    self.stats_received += 1
        except Exception as e:
            self.get_logger().warn(f"JPEG encode failed: {e}")

    def _send_loop(self):
        next_send_at = 0.0
        while self.node_active and rclpy.ok():
            with self.frame_ready:
                while self.node_active and rclpy.ok():
                    if not self.running:
                        next_send_at = 0.0
                        self.frame_ready.wait()
                        continue

                    jpeg_bytes = self.latest_jpeg
                    jpeg_seq = self.latest_jpeg_seq
                    if jpeg_bytes is None or jpeg_seq == self.sent_jpeg_seq:
                        self.frame_ready.wait(timeout=0.5)
                        continue

                    now = time.monotonic()
                    if now < next_send_at:
                        self.frame_ready.wait(timeout=next_send_at - now)
                        continue

                    self.sent_jpeg_seq = jpeg_seq
                    self.last_sent_at = now
                    transfer_generation = self.transfer_generation
                    next_send_at = now + self.min_interval
                    break
                else:
                    break

            if not self.node_active or not rclpy.ok():
                break
            self._send(jpeg_bytes, transfer_generation)

    def _send(self, jpeg_bytes: bytes, transfer_generation: int):
        with self.output_lock:
            with self.frame_lock:
                if not self.running or transfer_generation != self.transfer_generation:
                    return
                interrupt_emotion = self.interrupt_emotion_on_next_frame
                preview_mode = self.preview_mode
                topic = self.topic
            # Gameplay publishers already mirror their annotated result frames.
            # Raw camera topics still need one final mirror for the user-facing LCD.
            flip_horizontal = self.flip_horizontal and not topic.startswith(
                "/image_result"
            )
            payload = {
                "screen": "camera",
                "title": "",
                "image_base64": base64.b64encode(jpeg_bytes).decode("ascii"),
                "fit_mode": self.fit_mode,
                "flip_horizontal": flip_horizontal,
                "save_preview": False,
            }
            if preview_mode:
                payload["camera_owner"] = "key2_preview"
            elif topic.startswith("/lm_app/"):
                payload["camera_owner"] = "lm_app:image"
            if interrupt_emotion:
                payload["interrupt_emotion"] = True
            send_started_at = time.monotonic()
            resp = self.client.send(payload)
        send_seconds = time.monotonic() - send_started_at
        if resp is None:
            self.get_logger().warn("LCD service connection failed", throttle_duration_sec=5)
        elif not resp.get("ok"):
            self.get_logger().warn(f"LCD service error: {resp}", throttle_duration_sec=5)
        elif interrupt_emotion:
            with self.frame_lock:
                self.interrupt_emotion_on_next_frame = False
        if resp and resp.get("ok"):
            with self.stats_lock:
                self.stats_sent += 1
                self.stats_send_seconds += send_seconds
                self.stats_send_samples += 1

    def destroy_node(self):
        with self.frame_ready:
            self.node_active = False
            self.running = False
            self.transfer_generation += 1
            self.frame_ready.notify_all()
        with self.output_lock:
            if self.preview_mode:
                self.client.send({"command": "clear"})
            elif self.return_to_functions_on_exit:
                self.show_function_menu()
            else:
                self.client.send({"command": "clear"})
            self.client.close()
        super().destroy_node()


def main():
    rclpy.init()
    node = ImageToLcd()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()
