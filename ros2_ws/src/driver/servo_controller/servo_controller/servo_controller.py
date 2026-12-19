#!/usr/bin/env python3
"""Minimal PWM servo controller.

This workspace is a ClawPi without the arm/gripper, but the pan-tilt camera
servos (yaw / pitch) are still present. The node therefore only forwards
`sensor_msgs/JointState`-style commands to the robot controller board and
publishes feedback; the arm trajectory actions and the bus-servo (serial)
parts of the original upstream package were removed on purpose.

Publishes to ``pwm_command`` (remapped to
``/ros_robot_controller/pwm_servo/set_state`` by servo_controller.launch.py).
"""
import math
import threading
import time

import rclpy
from rclpy.node import Node
from std_srvs.srv import Trigger
from sensor_msgs.msg import JointState
from ros_robot_controller_msgs.msg import SetPWMServoState, PWMServoState

from servo_controller.joint_position_controller import JointPositionController


class PwmServoController(Node):
    def __init__(self):
        super().__init__('pwm_servo_controller',
                         allow_undeclared_parameters=True,
                         automatically_declare_parameters_from_overrides=True)

        self.controllers = {}       # joint_name -> JointPositionController
        self.positions = {}         # servo_id -> current_pulse
        self.pwm_pub = self.create_publisher(SetPWMServoState, 'pwm_command', 10)

        self.load_joints()

        # topic: camera pan/tilt command (JointState, radians)
        self.create_subscription(
            JointState, 'joint_controller', self.on_joint_command, 1)

        # publishers
        self.joint_states_pub = self.create_publisher(JointState, '~/joint_states', 1)

        # services
        self.create_service(Trigger, '~/init_finish', self.on_init_check)

        self.clock = self.get_clock()
        threading.Thread(target=self.publish_loop, daemon=True).start()

        self.get_logger().info('\033[1;32mPWM servo controller ready, %d joints\033[0m'
                               % len(self.controllers))

    def load_joints(self):
        """Load joint definitions from nested `joints.<name>.<attr>` parameters.

        A nested YAML such as ``joints: {servo_yaw: {id: 2}}`` is not always
        reported by the parameter server as a flat dotted key, so both the
        dotted and the flat layout are accepted.
        """
        all_params = self.get_parameters_by_prefix('')
        dotted = {k[len('joints.'):]: v.value for k, v in all_params.items()
                  if k.startswith('joints.')}
        if not dotted:
            dotted = {k: v.value for k, v in all_params.items()
                      if k.startswith('servo_')}

        if not dotted:
            self.get_logger().warn('No joint config found')
            return

        joint_data = {}
        for k, value in dotted.items():
            parts = k.split('.')
            if len(parts) != 2:
                continue
            joint_data.setdefault(parts[0], {})[parts[1]] = value

        for name, cfg in joint_data.items():
            ctrl = JointPositionController(cfg, name)
            self.controllers[name] = ctrl
            self.positions[ctrl.servo_id] = ctrl.init_pulse

        self.get_logger().info('joints: %s' % ', '.join(
            '%s(id=%d)' % (n, c.servo_id) for n, c in self.controllers.items()))

    def on_init_check(self, request, response):
        response.success = True
        response.message = 'ready'
        return response

    def _publish_pwm(self, duration, positions):
        msg = SetPWMServoState()
        msg.duration = float(duration)
        for sid, pulse in positions:
            s = PWMServoState()
            s.id = [int(sid)]
            s.position = [int(pulse)]
            msg.state.append(s)
        self.pwm_pub.publish(msg)

    def on_joint_command(self, msg):
        """JointState command in radians, one PWM frame per joint."""
        for name, rad in zip(msg.name, msg.position):
            if name not in self.controllers:
                continue
            ctrl = self.controllers[name]
            pulse = ctrl.rad_to_pulse(rad)
            self.positions[ctrl.servo_id] = pulse

        if self.positions:
            self._publish_pwm(0.02, list(self.positions.items()))

    def publish_loop(self):
        """Continuously publish joint_states (radians) for monitoring."""
        while rclpy.ok():
            try:
                msg = JointState()
                msg.header.stamp = self.clock.now().to_msg()
                for name, ctrl in self.controllers.items():
                    msg.name.append(name)
                    pulse = self.positions.get(ctrl.servo_id, ctrl.init_pulse)
                    msg.position.append(ctrl.pulse_to_rad(pulse))
                self.joint_states_pub.publish(msg)
            except Exception:
                pass
            time.sleep(0.02)


def main():
    rclpy.init()
    node = PwmServoController()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()
