import os
import cv2
import math
import time
import rclpy
import threading
import numpy as np
from rclpy.node import Node
from app.common import Heart
from geometry_msgs.msg import Twist
from interfaces.msg import Points
from std_srvs.srv import SetBool, Trigger
from rclpy.executors import MultiThreadedExecutor
from rclpy.callback_groups import ReentrantCallbackGroup
from ros_robot_controller_msgs.msg import SetPWMServoState, PWMServoState, MotorsState, MotorState


ENTER_POSE = [1800,1500,1200,1500]  # enter servo pose(进入时的舵机姿态)
EXIT_POSE = [1500,1500,1200,1500]  # exit servo pose(退出时的舵机姿态)

class HandGestureControlNode(Node):
    def __init__(self, name):
        rclpy.init()
        super().__init__(name)
        self.name = name
        self.image = None
        self.image_sub = None
        self.running = True
        self.last_point = [0, 0]
        self.linear_speed = 0.3
        self.angular_speed = 2
        self.th = None
        self.thread_running = True
        self.machine_type = os.environ.get('MACHINE_TYPE')
        self.mecanum_pub = self.create_publisher(Twist, '/controller/cmd_vel', 1)  # 搴曠洏鎺у埗(chassis control)
        self.pwm_pub = self.create_publisher(SetPWMServoState, 'ros_robot_controller/pwm_servo/set_state', 10)
        timer_cb_group = ReentrantCallbackGroup()
        self.create_service(Trigger, '~/enter', self.enter_srv_callback, callback_group=timer_cb_group)  # 杩涘叆鐜╂硶(enter the game)
        self.create_service(Trigger, '~/exit', self.exit_srv_callback, callback_group=timer_cb_group)  # 閫€鍑虹帺娉?exit the game)
        self.create_service(SetBool, '~/set_running', self.set_running_srv_callback)  # 寮€鍚帺娉?start the game)
        Heart(self, self.name + '/heartbeat', 5, lambda _: self.exit_srv_callback(request=Trigger.Request(), response=Trigger.Response()))  # 蹇冭烦鍖?heartbeat package)
        self.motor_pub = self.create_publisher(MotorsState, '/ros_robot_controller/set_motor', 1)
        self.servo_state_pub = self.create_publisher(SetPWMServoState, '/ros_robot_controller/pwm_servo/set_state', 1)
        self.mecanum_pub.publish(Twist())

        self.set_hand_trajectory_enter_client = self.create_client(Trigger, '/hand_trajectory/enter', callback_group=timer_cb_group)
        self.set_hand_trajectory_exit_client = self.create_client(Trigger, '/hand_trajectory/exit', callback_group=timer_cb_group)
        self.set_hand_trajectory_stop_client = self.create_client(Trigger, '/hand_trajectory/stop', callback_group=timer_cb_group)
        self.set_hand_trajectory_start_client = self.create_client(Trigger, '/hand_trajectory/start', callback_group=timer_cb_group)
        self.set_hand_trajectory_start_client.wait_for_service()
        self.set_hand_trajectory_stop_client.wait_for_service()
        self.set_hand_trajectory_enter_client.wait_for_service()
        self.set_hand_trajectory_exit_client.wait_for_service()
        self.create_service(Trigger, '~/init_finish', self.get_node_state)
        self.get_logger().info('\033[1;32m%s\033[0m' % 'start')

    def get_node_state(self, request, response):
        response.success = True
        return response

    def send_request(self, client, msg):
        future = client.call_async(msg)
        while rclpy.ok():
            if future.done() and future.result():
                return future.result()

    def enter_srv_callback(self, request, response):
        self.get_logger().info('\033[1;32m%s\033[0m' % "hand gesture control enter")
        self.mecanum_pub.publish(Twist())
        self.pwm_controller(ENTER_POSE)
        self.send_request(self.set_hand_trajectory_enter_client, Trigger.Request())
        if self.image_sub is None:
            self.image_sub = self.create_subscription(Points, '/hand_trajectory/points', self.get_hand_points_callback, 1)
        self.thread_running = False
        
        response.success = True
        response.message = "enter"
        return response

    def exit_srv_callback(self, request, response):
        self.get_logger().info('\033[1;32m%s\033[0m' % "hand gesture control exit")
        self.mecanum_pub.publish(Twist())
        self.pwm_controller(EXIT_POSE)
        self.thread_running = False
        self.send_request(self.set_hand_trajectory_exit_client, Trigger.Request())
        
        try:
            if self.image_sub is not None:
                self.destroy_subscription(self.image_sub)
                self.image_sub = None
        except Exception as e:
            self.get_logger().error(str(e))
        response.success = True
        response.message = "exit"
        return response
   
    def set_running_srv_callback(self, request, response):
        self.get_logger().info('\033[1;32m%s\033[0m' % "set_running")
        
        if request.data:
            self.thread_running = True
            self.send_request(self.set_hand_trajectory_start_client, Trigger.Request())
        else:
            self.thread_running = False
            self.send_request(self.set_hand_trajectory_stop_client, Trigger.Request())
        self.mecanum_pub.publish(Twist())
        
        response.success = True
        response.message = "set_running"
        return response

    def move_action(self, *args):
        status = 0
        t_start = time.time()
        while self.thread_running:
            current_time = time.time()
            if status == 0 and t_start < current_time:
                status = 1
                twist = args[0]
                self.mecanum_pub.publish(twist)
                t_start = current_time + args[1] / 50.0 / self.linear_speed

            elif status == 1 and t_start < current_time:
                status = 0
                break
            time.sleep(0.01)

        self.mecanum_pub.publish(Twist())


    def detect_circle(self, points):
        """
        Check if the hand-drawn points roughly form a circle.
        Supports both left and right hand gestures.

        Returns (is_circle, direction):
          - is_circle: True if points roughly form a circle
          - direction: 1 for counter-clockwise, -1 for clockwise
        """
        if len(points) < 8:
            return False, 0

        pts = np.array(points, dtype=np.float32)

        # Centroid of all points
        center = np.mean(pts, axis=0)

        # Distances from each point to centroid
        distances = np.sqrt(np.sum((pts - center) ** 2, axis=1))
        mean_dist = np.mean(distances)

        if mean_dist < 10:  # too small, likely noise
            return False, 0

        # For a circle, all points should be roughly same distance from center
        dist_std = np.std(distances)
        if dist_std / mean_dist > 0.4:
            return False, 0

        # Check angular coverage (should cover most of 360 degrees)
        angles = np.arctan2(pts[:, 1] - center[1], pts[:, 0] - center[0])
        sorted_angles = np.sort(angles)

        max_gap = 0.0
        for i in range(len(sorted_angles) - 1):
            gap = sorted_angles[i + 1] - sorted_angles[i]
            max_gap = max(max_gap, gap)
        # Wrap-around gap from last point back to first
        wrap_gap = sorted_angles[0] + 2 * np.pi - sorted_angles[-1]
        max_gap = max(max_gap, wrap_gap)

        # Max angular gap should be less than ~100 degrees
        if max_gap > 100 * np.pi / 180.0:
            return False, 0

        # Start and end points should be somewhat close (but don't need exact overlap)
        start_end_dist = np.sqrt(np.sum((pts[0] - pts[-1]) ** 2))
        if start_end_dist > mean_dist * 1.5:
            return False, 0

        # Determine rotation direction using cross product of consecutive vectors
        cross_sum = 0.0
        for i in range(len(pts) - 1):
            v1 = pts[i] - center
            v2 = pts[i + 1] - center
            cross_sum += np.cross(v1, v2)

        direction = 1 if cross_sum > 0 else -1

        # self.get_logger().info(
        #     '\033[1;34mCircle detected! Direction: %s\033[0m' %
        #     ('counter-clockwise' if direction > 0 else 'clockwise'))
        return True, direction

    def rotate_action(self, angular_z):
        """
        Rotate robot in place at given angular velocity for one full rotation (2*pi radians).
        Uses thread_running flag for cancellation support.
        """
        status = 0
        t_start = time.time()
        duration = 2 * math.pi / abs(angular_z) * 1.12  # 1.12x compensation for motor ramp-up
        # self.get_logger().info(
        #     '\033[1;34mRotating: angular.z=%.2f rad/s, duration=%.2f s\033[0m' %
        #     (angular_z, duration))
        while self.thread_running:
            current_time = time.time()
            if status == 0 and t_start < current_time:
                status = 1
                twist = Twist()
                twist.angular.z = float(angular_z)
                self.mecanum_pub.publish(twist)
                t_start = current_time + duration
            elif status == 1 and t_start < current_time:
                status = 0
                break
            time.sleep(0.01)
        self.mecanum_pub.publish(Twist())
        # self.get_logger().info('\033[1;34mRotation complete\033[0m')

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

    def get_hand_points_callback(self, msg):
        points = []
        left_and_right = [0]
        up_and_down = [0]
        if len(msg.points) >= 5:
            for i in msg.points:
                if int(i.x) - self.last_point[0] > 0:
                    left_and_right.append(1)
                else:
                    left_and_right.append(-1)
                if int(i.y) - self.last_point[1] > 0:
                    up_and_down.append(1)
                else:
                    up_and_down.append(-1)
                points.extend([(int(i.x), int(i.y))])
                self.last_point = [int(i.x), int(i.y)]

            twist = Twist()

            # Check for circle gesture first (supports both left and right hands)
            is_circle, circle_dir = self.detect_circle(points)

            if is_circle:
                # Circle gesture: rotate in place at 1.5 rad/s, one full rotation
                twist.angular.z = float(-circle_dir * 2.5)
                if self.th is None:
                    self.th = threading.Thread(target=self.rotate_action, args=(twist.angular.z,))
                    self.th.start()
                else:
                    if not self.th.is_alive():
                        self.th = threading.Thread(target=self.rotate_action, args=(twist.angular.z,))
                        self.th.start()
                    else:
                        self.thread_running = False
                        time.sleep(0.1)
            else:
                # Line detection: fit straight line and determine direction
                line = cv2.fitLine(np.array(points), cv2.DIST_L2, 0, 0.01, 0.01)
                angle = int(abs(math.degrees(math.acos(line[0][0]))))
                if 0 <= angle < 30:
                    if sum(left_and_right) > 0:
                        twist.linear.y = float(self.linear_speed)
                    else:
                        twist.linear.y = float(-self.linear_speed)
                elif 60 < angle <= 90:
                    if sum(up_and_down) > 0:
                        twist.linear.x = float(self.linear_speed)
                    else:
                        twist.linear.x = float(-self.linear_speed)
                if self.th is None:
                    self.th = threading.Thread(target=self.move_action, args=(twist, len(points)))
                    self.th.start()
                else:
                    if not self.th.is_alive():
                        self.th = threading.Thread(target=self.move_action, args=(twist, len(points)))
                        self.th.start()
                    else:
                        self.thread_running = False
                        time.sleep(0.1)


def main():
    node = HandGestureControlNode('hand_gesture')
    executor = MultiThreadedExecutor()
    executor.add_node(node)
    executor.spin()
    node.destroy_node()
 
if __name__ == "__main__":
    main()


