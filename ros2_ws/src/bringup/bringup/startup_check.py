#!/usr/bin/env python3
# encoding: utf-8

import rclpy
import time
from ros_robot_controller_msgs.msg import BuzzerState, SetPWMServoState, PWMServoState
from std_srvs.srv import Trigger
from rclpy.node import Node

class StartupCheckNode(Node):
    def __init__(self):
        super().__init__('startup_check_node')
        self.buzzer_pub = self.create_publisher(BuzzerState, '/ros_robot_controller/set_buzzer', 1)
        self.pwm_pub = self.create_publisher(SetPWMServoState, '/ros_robot_controller/pwm_servo/set_state', 10)

        # NOTE: upstream also waited for /llm_control/init_finish. The
        # large_models / llm_control packages are not part of this workspace,
        # so only the robot controller is waited for now.
        self.controller_init_client = self.create_client(
            Trigger, '/ros_robot_controller/init_finish')
        self.controller_initialized = False
        self.init_request_in_flight = False
        self.retry_count = 0
        self.max_retries = 120  # 120 seconds max wait for initialization
        self.timer = self.create_timer(1.0, self.wait_for_init)
        self.get_logger().info('waiting for ros_robot_controller...')

    def wait_for_init(self):
        if self.init_request_in_flight:
            return

        self.retry_count += 1
        if not self.controller_initialized:
            self.request_init(
                self.controller_init_client,
                'ros_robot_controller',
                Trigger,
                self.on_controller_init_response)

    def request_init(self, client, node_name, service_type, callback):
        if not client.service_is_ready():
            if self.retry_count >= self.max_retries:
                self.get_logger().error(f'timeout waiting for {node_name}')
                self.shutdown()
                return
            return

        self.init_request_in_flight = True
        req = service_type.Request()
        future = client.call_async(req)
        future.add_done_callback(callback)

    def init_response_succeeded(self, future, node_name):
        self.init_request_in_flight = False
        try:
            response = future.result()
            if hasattr(response, 'success') and not response.success:
                self.get_logger().warn(f'{node_name} init_finish returned failure')
                return False
        except Exception as e:
            self.get_logger().error(f'{node_name} init_finish call failed: {e}')
            return False
        return True

    def on_controller_init_response(self, future):
        if not self.init_response_succeeded(future, 'ros_robot_controller'):
            return
        self.controller_initialized = True
        self.retry_count = 0
        self.timer.cancel()
        self.get_logger().info('ros_robot_controller initialization check completed')
        self.publish_control()

    def shutdown(self):
        self.timer.cancel()
        rclpy.shutdown()

    def publish_control(self):
        # buzzer
        msg = BuzzerState()
        msg.freq = 1900
        msg.on_time = 0.2
        msg.off_time = 0.01
        msg.repeat = 1
        self.buzzer_pub.publish(msg)

        # pwm servo
        self.pwm_controller([1, 1500], [2, 1500])

        self.get_logger().info('startup check done')
        time.sleep(1.0)
        self.shutdown()

    def pwm_controller(self, *position_data):
        pwm_list = []
        msg = SetPWMServoState()
        msg.duration = 0.5
        for position in position_data:
            pos = PWMServoState()
            pos.id = [position[0]]
            pos.position = [int(position[1])]
            pwm_list.append(pos)
        msg.state = pwm_list
        self.pwm_pub.publish(msg)

def main():
    rclpy.init()
    node = StartupCheckNode()
    rclpy.spin(node)

if __name__ == '__main__':
    main()
