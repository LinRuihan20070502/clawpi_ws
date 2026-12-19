#!/usr/bin/env python3
"""ClawPi 树莓派 ROS 2 最小冒烟测试。

只用 ``rclpy`` + ``std_msgs``，因此装上 ``ros-<distro>-ros-base`` 就能运行，
不依赖 demo_nodes_cpp / demo_nodes_py（ros-base 里没有）。

用法（先 source /opt/ros/jazzy/setup.bash）::

    python3 pi_smoke_test.py self          # 单终端：自己发、自己收，PASS 退出码 0
    python3 pi_smoke_test.py pub           # 终端 A：持续发布（Ctrl+C 结束）
    python3 pi_smoke_test.py sub           # 终端 B：收满 --count 条后 PASS

退出码：0 = PASS，1 = 超时/失败，2 = 环境/参数错误。
"""

from __future__ import annotations

import argparse
import os
import sys
import time

import rclpy
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from std_msgs.msg import String

DEFAULT_TOPIC = '/pi_smoke'


class SmokeNode(Node):
    """发布 / 订阅二合一的最小节点。"""

    def __init__(self, mode: str, topic: str, rate: float, expect: int) -> None:
        super().__init__(f'pi_smoke_{mode}')
        self.mode = mode
        self.expect = expect
        self.sent = 0
        self.received = 0
        self.publisher = None

        if mode in ('pub', 'self'):
            self.publisher = self.create_publisher(String, topic, 10)
            self.create_timer(1.0 / rate, self._tick)
        if mode in ('sub', 'self'):
            self.create_subscription(String, topic, self._on_msg, 10)

        self.get_logger().info(
            'ROS_DISTRO=%s mode=%s topic=%s expect=%d'
            % (os.environ.get('ROS_DISTRO', '?'), mode, topic, expect)
        )

    def _tick(self) -> None:
        msg = String()
        msg.data = 'pi-smoke %d' % self.sent
        self.publisher.publish(msg)
        self.sent += 1
        if self.mode == 'pub' and (self.sent <= 3 or self.sent % 10 == 0):
            self.get_logger().info('sent: %s' % msg.data)
        if self.mode == 'pub' and self.sent in (5, 20, 100):
            if self.publisher.get_subscription_count() == 0:
                self.get_logger().warning('no subscriber yet (sent %d)' % self.sent)

    def _on_msg(self, msg: String) -> None:
        self.received += 1
        self.get_logger().info(
            'received [%d/%d]: %s' % (self.received, self.expect, msg.data)
        )


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description='ROS 2 minimal smoke test (rclpy + std_msgs only)'
    )
    parser.add_argument(
        'mode', nargs='?', default='self', choices=('self', 'pub', 'sub'),
        help='self=单终端自测, pub=发布端, sub=订阅端',
    )
    parser.add_argument('--topic', default=DEFAULT_TOPIC, help='topic name')
    parser.add_argument('--rate', type=float, default=5.0, help='publish rate Hz (default 5)')
    parser.add_argument('--count', type=int, default=5, help='expected messages (default 5)')
    parser.add_argument('--timeout', type=float, default=15.0, help='timeout seconds (default 15)')
    args = parser.parse_args(argv)
    if args.rate <= 0 or args.count <= 0 or args.timeout <= 0:
        parser.error('--rate / --count / --timeout must be positive')
    return args


def main(argv=None) -> int:
    args = parse_args(argv)
    try:
        rclpy.init()
    except Exception as exc:  # noqa: BLE001 - 环境错误要原样打印
        print('FAIL: rclpy.init(): %s' % exc, file=sys.stderr)
        return 2

    node = None
    ok = False
    try:
        node = SmokeNode(args.mode, args.topic, args.rate, args.count)
        if args.mode == 'pub':
            rclpy.spin(node)
            ok = True
        else:
            deadline = time.monotonic() + args.timeout
            while (
                rclpy.ok()
                and node.received < args.count
                and time.monotonic() < deadline
            ):
                rclpy.spin_once(node, timeout_sec=0.1)
            ok = node.received >= args.count
            if ok:
                node.get_logger().info(
                    'PASS: received %d/%d messages on %s'
                    % (node.received, args.count, args.topic)
                )
            else:
                node.get_logger().error(
                    'FAIL: received %d/%d within %.1fs '
                    '(is the publisher running on the same topic?)'
                    % (node.received, args.count, args.timeout)
                )
    except (KeyboardInterrupt, ExternalShutdownException):
        ok = True
    finally:
        if node is not None:
            node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
