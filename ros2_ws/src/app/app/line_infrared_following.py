#!/usr/bin/env python3
import time
import rclpy
from rclpy.node import Node
from geometry_msgs.msg import Twist
from std_msgs.msg import Bool
from std_srvs.srv import Trigger, SetBool
from interfaces.srv import SetInt64, SetPoint
import sdk.FourInfrared as infrared
from sdk.pid import PID
from ros_robot_controller_msgs.msg import MotorsState, SetPWMServoState, PWMServoState

TURN_DURATION = 3.5
TURN_SPEED = -1.45
COOLDOWN = 1.0
CROSSROADS_CONFIRM = 5
CROSSROADS_STOP_DURATION = 0.5
FORWARD_BEFORE_TURN_DURATION = 0.5
FORWARD_BEFORE_TURN_SPEED = 0.17

ENTER_POSE = [1300,1500,1200,2450]  # enter servo pose(进入时的舵机姿态)
EXIT_POSE = [1500,1500,1200,1500]   # exit servo pose(退出时的舵机姿态)

class LineInfraredFollowing(Node):
    def __init__(self):
        super().__init__('line_infrared_following', allow_undeclared_parameters=True,
                         automatically_declare_parameters_from_overrides=True)
        self.cmd_pub = self.create_publisher(Twist, '/controller/cmd_vel', 1)
        self.pwm_pub = self.create_publisher(SetPWMServoState, 'ros_robot_controller/pwm_servo/set_state', 10)
        self.all_black_pub = self.create_publisher(Bool, '~/all_black', 1)
        self.line = infrared.FourInfrared()

        self.running = False
        self.detect_crossroad = self.get_parameter('detect_crossroad').value
        self.debug = self.get_parameter('debug').value
        self._pending_turn = 0

        # turn state
        self.turn_dir = 0
        self.turn_end_time = 0.0
        self.turn_start_time = 0.0
        self.cooldown_until = 0.0

        # crossroads state
        self.crossroads_phase = ''
        self.crossroads_phase_start = 0.0
        self.crossroads_confirm = 0
        self.crossroads_count = 0

        # PID
        self.pid = PID(P=0.5, I=0.00, D=0.05)
        self.pid.SetPoint = 0

        # services
        self.create_service(Trigger, '~/init_finish', self.init_finish_callback)
        self.create_service(SetInt64, '~/set_running', self.set_running_srv_callback)

        self.timer = self.create_timer(0.01, self.control_loop)
        self.cmd_pub.publish(Twist())
        self.get_logger().info('\033[1;32mLine infrared following ready\033[0m')

    # ── services ────────────────────────────
    def init_finish_callback(self, req, resp):
        resp.success = True
        return resp


    def send_request(self, client, msg):
        future = client.call_async(msg)
        while rclpy.ok():
            if future.done() and future.result():
                return future.result()

    def stop_line_following(self):
        stop_client = self.create_client(SetBool, '/line_following/set_running')
        if stop_client.wait_for_service(timeout_sec=5.0):
            fb = SetBool.Request()
            fb.data = False
            stop_client.call_async(fb)
            self.get_logger().info('Called visual line following exit')
        self.destroy_client(stop_client)

    def set_running_srv_callback(self, req, resp):
        if req.data == 1:
            self.stop_line_following()
            if self.debug:
                self.pwm_controller(ENTER_POSE)
            self.running = True
            self.pid.clear()
            self.pid.SetPoint = 0
            resp.message = 'entered'
            self.get_logger().info('\033[1;32mEntered\033[0m')
        else:
            if self.debug:
                self.pwm_controller(EXIT_POSE)
            self.running = False
            self.cmd_pub.publish(Twist())
            self.turn_dir = 0
            resp.message = 'exited'
            self.get_logger().info('\033[1;32mExited\033[0m')
        resp.success = True
        return resp

    def pwm_controller(self, position_data):
        pwm_list = []
        msg = SetPWMServoState()
        msg.duration = 0.2
        for i in range(len(position_data)):
            pos = PWMServoState()
            pos.id = [i + 1]
            pos.position = [int(position_data[i])]
            pwm_list.append(pos)
        msg.state = pwm_list
        self.pwm_pub.publish(msg)



    # ── turn helper ─────────────────────────
    def _start_turn(self, now, direction):
        self._pending_turn = direction
        self.crossroads_phase = 'forward_before_turn'
        self.crossroads_phase_start = now

    # ── main loop ───────────────────────────
    def control_loop(self):
        now = time.time()

        # turning in progress
        if self.turn_dir != 0:
            if now >= self.turn_end_time:
                self.turn_dir = 0
                self.cooldown_until = now + COOLDOWN
                self.pid.clear()
                self.pid.SetPoint = 0
                self.cmd_pub.publish(Twist())
                self.get_logger().info('\033[1;33mTurn timeout\033[0m')
            else:
                if now - self.turn_start_time >= 1.0:
                    s = [not v for v in self.line.readData()]
                    if s[1] and s[2]:
                        self.turn_dir = 0
                        self.cooldown_until = now + COOLDOWN
                        self.pid.clear()
                        self.pid.SetPoint = 0
                        self.cmd_pub.publish(Twist())
                        self.get_logger().info('\033[1;35mTurn done (line detected)\033[0m')
                        return
                twist = Twist()
                twist.angular.z = self.turn_dir * TURN_SPEED
                self.cmd_pub.publish(twist)
            return

        # crossroads stop phase
        if self.crossroads_phase == 'stopping':
            self.cmd_pub.publish(Twist())
            if now - self.crossroads_phase_start >= CROSSROADS_STOP_DURATION:
                self._start_turn(now, 1)  # always turn right
            return

        # forward nudge before pivot turn
        if self.crossroads_phase == 'forward_before_turn':
            if now - self.crossroads_phase_start >= FORWARD_BEFORE_TURN_DURATION:
                self.turn_dir = self._pending_turn
                if self._pending_turn != 0:
                    self.turn_end_time = now + TURN_DURATION
                    self.turn_start_time = now
                else:
                    self.pid.clear()
                    self.pid.SetPoint = 0
                self.crossroads_phase = ''
                self.cooldown_until = now + COOLDOWN
            else:
                twist = Twist()
                twist.linear.x = FORWARD_BEFORE_TURN_SPEED
                self.cmd_pub.publish(twist)
            return

        if not self.running:
            return

        # read sensors
        s = [not v for v in self.line.readData()]
        if self.debug:
            self.get_logger().info(
                f'S0={int(s[0])} S1={int(s[1])} S2={int(s[2])} S3={int(s[3])}')
        self.all_black_pub.publish(Bool(data=all(s)))

        # crossroads detection
        if self.detect_crossroad and now > self.cooldown_until:
            is_crossroads = (s == [False, False, False, True] or
                           s == [True, False, False, False] or
                           s == [False, False, False, False])
            if is_crossroads:
                self.crossroads_confirm += 1
                if self.crossroads_confirm >= CROSSROADS_CONFIRM:
                    self.crossroads_confirm = 0
                    self.crossroads_count += 1
                    self.get_logger().info(
                        f'\033[1;33mCrossroads #{self.crossroads_count} — turn right\033[0m')
                    self.crossroads_phase = 'stopping'
                    self.crossroads_phase_start = now
                    return
            else:
                self.crossroads_confirm = max(0, self.crossroads_confirm - 1)

        # all-black → stop
        if not any(s):
            self.cmd_pub.publish(Twist())
            return

        # PID line following
        twist = Twist()
        active = [i for i, v in enumerate(s) if v]
        if active:
            positions = [-3, -1, 1, 3]
            feedback = sum(positions[i] for i in active) / len(active)
            self.pid.update(feedback)
            twist.angular.z = max(-2.08, min(2.08, -float(self.pid.output)))
            twist.linear.x = max(0.16, 0.18 - abs(feedback) * 0.01)
        else:
            twist.linear.x = 0.16

        self.cmd_pub.publish(twist)


def main():
    rclpy.init()
    node = LineInfraredFollowing()
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
