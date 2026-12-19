#!/usr/bin/env python3
"""ROS2 node: subscribe to image topic, forward to LCD chest display service"""
import base64
import json
import socket
import sys
import time

import rclpy
from rclpy.node import Node
from sensor_msgs.msg import CompressedImage, Image

sys.path.insert(0, '/home/ubuntu/ros2_ws/src/app')
from app.common import Heart


class DisplaySocketClient:
    def __init__(self, host="127.0.0.1", port=8765, timeout=1.0):
        self.host = host
        self.port = port
        self.timeout = timeout
        self.sock = None
        self.rfile = None

    def connect(self) -> bool:
        if self.sock is not None:
            return True
        try:
            self.sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
            self.rfile = self.sock.makefile("rb")
            self.rfile.readline()  # consume server welcome banner
            return True
        except OSError:
            self.close()
            return False

    def close(self):
        if self.rfile:
            try: self.rfile.close()
            except OSError: pass
        if self.sock:
            try: self.sock.close()
            except OSError: pass
        self.rfile = None
        self.sock = None

    def send(self, payload: dict) -> dict | None:
        if not self.connect():
            return None
        try:
            line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
            with self.sock.makefile("wb") as wf:
                wf.write(line.encode("utf-8"))
                wf.flush()
            resp_line = self.rfile.readline()
            if not resp_line:
                self.close()
                return None
            return json.loads(resp_line.decode("utf-8"))
        except (OSError, json.JSONDecodeError):
            self.close()
            return None


class ImageToLcd(Node):
    def __init__(self):
        super().__init__("image_to_lcd")

        self.declare_parameter("topic", "/image_raw")
        self.declare_parameter("image_type", "raw")
        self.declare_parameter("host", "127.0.0.1")
        self.declare_parameter("port", 8765)
        self.declare_parameter("fps", 8.0)
        self.declare_parameter("jpeg_quality", 80)

        topic = self.get_parameter("topic").get_parameter_value().string_value
        image_type = self.get_parameter("image_type").get_parameter_value().string_value
        host = self.get_parameter("host").get_parameter_value().string_value
        port = self.get_parameter("port").get_parameter_value().integer_value
        fps = self.get_parameter("fps").get_parameter_value().double_value
        self.jpeg_quality = self.get_parameter("jpeg_quality").get_parameter_value().integer_value

        self.min_interval = 1.0 / max(0.1, fps)
        self.last_sent_at = 0.0

        self.client = DisplaySocketClient(host, port)

        self.cv_bridge = None
        if image_type == "compressed":
            self.create_subscription(CompressedImage, topic, self._on_compressed, 10)
        else:
            from cv_bridge import CvBridge
            self.cv_bridge = CvBridge()
            self.create_subscription(Image, topic, self._on_raw, 10)

        self.get_logger().info(f"image_to_lcd: {topic} -> {host}:{port} @ {fps:.0f}fps")

        self.heart = Heart(self, self.get_name() + '/heartbeat', 5, self._on_heartbeat_timeout)

    def _on_heartbeat_timeout(self, heart):
        self.get_logger().info('heartbeat timeout, clearing LCD screen')
        self.client.send({"command": "clear"})

    def _should_send(self) -> bool:
        now = time.monotonic()
        if now - self.last_sent_at < self.min_interval:
            return False
        self.last_sent_at = now
        return True

    def _on_compressed(self, msg: CompressedImage):
        if not self._should_send():
            return
        self._send(bytes(msg.data))

    def _on_raw(self, msg: Image):
        if not self._should_send():
            return
        try:
            import cv2
            cv_img = self.cv_bridge.imgmsg_to_cv2(msg, desired_encoding="bgr8")
            params = [int(cv2.IMWRITE_JPEG_QUALITY), max(1, min(100, self.jpeg_quality))]
            ok, buf = cv2.imencode(".jpg", cv_img, params)
            if ok:
                self._send(buf.tobytes())
        except Exception as e:
            self.get_logger().warn(f"JPEG encode failed: {e}")

    def _send(self, jpeg_bytes: bytes):
        payload = {
            "screen": "camera",
            "title": "",
            "image_base64": base64.b64encode(jpeg_bytes).decode("ascii"),
        }
        resp = self.client.send(payload)
        if resp is None:
            self.get_logger().warn("LCD service connection failed", throttle_duration_sec=5)
        elif not resp.get("ok"):
            self.get_logger().warn(f"LCD service error: {resp}", throttle_duration_sec=5)
        else:
            self.heart.heartbeat_stamp = time.time() + self.heart.timeout

    def destroy_node(self):
        self.client.send({"command": "clear"})
        self.client.close()
        super().destroy_node()


def main():
    rclpy.init()
    node = ImageToLcd()
    try:
        rclpy.spin(node)
    finally:
        node.destroy_node()
        rclpy.shutdown()
