#!/usr/bin/env python3
# encoding: utf-8
# @Author: Aiden
# @Date: 2023/08/28
# stm32 ros2 package

import os
import math
import time
import rclpy
import signal
import threading
import yaml  # 已导入 PyYAML
from pathlib import Path
from rclpy.node import Node
from std_srvs.srv import Trigger
from sensor_msgs.msg import Imu, Joy
from std_msgs.msg import UInt16, Bool
from ros_robot_controller.ros_robot_controller_sdk import Board, PacketReportKeyEvents
try:
    from sdk.qmi8658_pi import QMI8658
except ImportError:
    QMI8658 = None
from ros_robot_controller_msgs.srv import GetBusServoState, GetPWMServoState
from ros_robot_controller_msgs.msg import (
    ButtonState, BuzzerState, MotorsState, BusServoState, LedState,
    SetBusServoState, ServosPosition, SetPWMServoState, Sbus, OLEDState,
    RGBStates, PWMServoState
)

DEFAULT_BOARD_DEVICE = Path("/dev/rrc")


def board_free(path: Path = DEFAULT_BOARD_DEVICE) -> bool:
    """Check whether the board serial device is free(检查主控板串口是否空闲)."""
    try:
        device_stat = path.resolve().stat()
    except OSError:
        return False

    device_id = (device_stat.st_dev, device_stat.st_ino)
    with os.scandir("/proc") as proc_entries:
        for entry in proc_entries:
            if not entry.name.isdigit():
                continue

            try:
                fd_entries = os.scandir(f"/proc/{entry.name}/fd")
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue

            with fd_entries:
                for fd_entry in fd_entries:
                    try:
                        fd_stat = fd_entry.stat(follow_symlinks=True)
                    except (FileNotFoundError, PermissionError, ProcessLookupError):
                        continue
                    if (fd_stat.st_dev, fd_stat.st_ino) == device_id:
                        return False
    return True


def wait_board(path: Path = DEFAULT_BOARD_DEVICE, logger=None):
    """Wait until the board serial device is free twice(等待主控板串口连续两次空闲)."""
    stable_count = 0
    last_log_time = 0.0
    while rclpy.ok():
        if board_free(path):
            stable_count += 1
            if stable_count >= 2:
                return
        else:
            stable_count = 0
            now = time.time()
            if logger is not None and now - last_log_time > 2.0:
                last_log_time = now
                logger.info(f'waiting for board serial device to be released: {path}')
        time.sleep(0.2)

    raise RuntimeError(f'ROS shutdown before board serial device became available: {path}')


class RosRobotController(Node):
    gravity = 9.80665

    def __init__(self, name):
        rclpy.init()
        super().__init__(name)
        wait_board(DEFAULT_BOARD_DEVICE, self.get_logger())
        self.board = Board()
        self.board.enable_reception()
        self.running = True
        self.last_time = time.time()

        self.declare_parameter('imu_frame', 'imu_link')
        self.declare_parameter('qmi8658_bus', 1)
        self.declare_parameter('qmi8658_address', -1)
        self.declare_parameter('use_qmi8658', True)
        self.declare_parameter('init_finish', False)
        self.IMU_FRAME = self.get_parameter('imu_frame').value
        self.qmi8658 = None
        self.init_qmi8658()

        self.imu_pub = self.create_publisher(Imu, '~/imu_raw', 1)
        self.joy_pub = self.create_publisher(Joy, '~/joy', 1)
        self.sbus_pub = self.create_publisher(Sbus, '~/sbus', 1)
        self.button_pub = self.create_publisher(ButtonState, '~/button', 1)
        self.battery_pub = self.create_publisher(UInt16, '~/battery', 1)
        self.create_subscription(LedState, '~/set_led', self.set_led_state, 5)
        self.create_subscription(BuzzerState, '~/set_buzzer', self.set_buzzer_state, 5)
        self.create_subscription(OLEDState, '~/set_oled', self.set_oled_state, 5)
        self.create_subscription(MotorsState, '~/set_motor', self.set_motor_state, 10)
        self.create_subscription(Bool, '~/enable_reception', self.enable_reception, 1)
        self.create_subscription(SetBusServoState, '~/bus_servo/set_state', self.set_bus_servo_state, 10)
        self.create_subscription(ServosPosition, '~/bus_servo/set_position', self.set_bus_servo_position, 10)
        self.create_subscription(SetPWMServoState, '~/pwm_servo/set_state', self.set_pwm_servo_state, 10)
        self.create_service(GetBusServoState, '~/bus_servo/get_state', self.get_bus_servo_state)
        self.create_service(GetPWMServoState, '~/pwm_servo/get_state', self.get_pwm_servo_state)
        self.create_subscription(RGBStates, '~/set_rgb', self.set_rgb_states, 10)

        # Load and set servo offsets from YAML file(加载并设置舵机偏移量从 YAML 文件)
        self.load_servo_offsets()


        self.init_arm()
        # Initialize motor speed(初始化电机速度)
        self.board.set_motor_speed([[1, 0], [2, 0], [3, 0], [4, 0]])

        self.clock = self.get_clock()
        threading.Thread(target=self.pub_callback, daemon=True).start()
        self.create_service(Trigger, '~/init_finish', self.get_node_state)
        self.get_logger().info('\033[1;32m%s\033[0m' % 'start')

    def init_qmi8658(self):
        if not self.get_parameter('use_qmi8658').value:
            self.get_logger().info('QMI8658 disabled, using board IMU fallback')
            return

        if QMI8658 is None:
            self.get_logger().warning('QMI8658 driver import failed, using board IMU fallback')
            return

        bus = self.get_parameter('qmi8658_bus').value
        address = self.get_parameter('qmi8658_address').value
        address = None if address < 0 else address

        try:
            self.qmi8658 = QMI8658(bus_number=bus, address=address)
            self.qmi8658.begin()
            self.get_logger().info(f'QMI8658 initialized at 0x{self.qmi8658.address:02x} on /dev/i2c-{bus}')
        except Exception as e:
            self.qmi8658 = None
            self.get_logger().warning(f'QMI8658 init failed, using board IMU fallback: {e}')

    def close_qmi8658(self):
        if self.qmi8658 is not None:
            try:
                self.qmi8658.close()
            except Exception as e:
                self.get_logger().warning(f'QMI8658 close failed: {e}')
            finally:
                self.qmi8658 = None

    def load_servo_offsets(self):
        """
        从 YAML 文件中读取舵机偏差设置。
        """
        config_path = '/home/ubuntu/software/Servo_upper_computer/servo_config.yaml'
        try:
            with open(config_path, 'r') as file:
                config = yaml.safe_load(file)

            # 确保config是字典
            if not isinstance(config, dict):
                self.get_logger().error(f"YAML config file format error: {config_path}, expected dict format.")
                return

            # 遍历ID1到ID4并设置偏移量
            for servo_id in range(1, 7):
                offset = config.get(servo_id, 0)  # 如果未找到，默认偏移量为0
                try:
                    self.board.pwm_servo_set_offset(servo_id, offset)
                    self.get_logger().info(f"Set servo {servo_id} offset to {offset}")
                except Exception as e:
                    self.get_logger().error(f"Error setting servo {servo_id} offset: {e}")

        except FileNotFoundError:
            self.get_logger().error(f"Config file not found: {config_path}")
        except yaml.YAMLError as e:
            self.get_logger().error(f"Error parsing YAML file: {e}")
        except Exception as e:  
            self.get_logger().error(f"Error reading config file: {e}")

    def init_arm(self):
        """Initialize arm servos (ID 1、2、3, 4) to center position 1500."""
        try:
            self.board.pwm_servo_set_position(1.0, [[1, 1500], [2, 1500],[3, 1200], [4, 1500]])
            self.get_logger().info('Arm servos (5, 6) initialized to center position 1500')
            time.sleep(1.0)
        except Exception as e:
            self.get_logger().error(f'Error initializing arm servos: {e}')

    def get_node_state(self, request, response):
        response.success = True
        return response

    def pub_callback(self):
        while self.running:
            if getattr(self, 'enable_reception', False):
                self.pub_button_data(self.button_pub)
                self.pub_joy_data(self.joy_pub)
                self.pub_imu_data(self.imu_pub)
                self.pub_sbus_data(self.sbus_pub)
                self.pub_battery_data(self.battery_pub)
                time.sleep(0.02)
            else:
                time.sleep(0.02)
        rclpy.shutdown()

    def enable_reception(self, msg):
        self.get_logger().info('\033[1;32m%s\033[0m' % ('enable_reception ' + str(msg.data)))
        self.enable_reception = msg.data
        self.board.enable_reception(msg.data)

    def set_led_state(self, msg):
        self.board.set_led(msg.on_time, msg.off_time, msg.repeat, msg.id)

    def set_buzzer_state(self, msg):
        self.board.set_buzzer(msg.freq, msg.on_time, msg.off_time, msg.repeat)
    
    def set_rgb_states(self, msg):
        pixels = []
        for state in msg.states:
            pixels.append((state.index, state.red, state.green, state.blue))
        self.board.set_rgb(pixels)

    def set_motor_state(self, msg):
        data = []
        for i in msg.data:
            data.extend([[i.id, i.rps]])
        self.board.set_motor_speed(data)

    def set_oled_state(self, msg):
        self.board.set_oled_text(int(msg.index), msg.text)

    def set_pwm_servo_state(self, msg):
        data = []
        for i in msg.state:
            if i.id and i.position:
                data.extend([[i.id[0], i.position[0]]])
            if i.id and i.offset:
                self.board.pwm_servo_set_offset(i.id[0], i.offset[0])

        if data != []:
            self.board.pwm_servo_set_position(msg.duration, data)

    def get_pwm_servo_state(self, msg):
        states = []
        for i in msg.cmd:
            data = PWMServoState()
            if i.get_position:
                state = self.board.pwm_servo_read_position(i.id)
                if state is not None:
                    data.position = state
            if i.get_offset:
                state = self.board.pwm_servo_read_offset(i.id)
                if state is not None:
                    data.offset = state
            states.append(data)
        return [True, states]

    def set_bus_servo_position(self, msg):
        data = []
        for i in msg.position:
            data.extend([[i.id, i.position]])
        if data:
            self.board.bus_servo_set_position(msg.duration, data)

    def set_bus_servo_state(self, msg):
        data = []
        servo_id = []
        for i in msg.state:
            if i.present_id:
                if i.present_id[0]:
                    if i.target_id:
                        if i.target_id[0]:
                            self.board.bus_servo_set_id(i.present_id[1], i.target_id[1])
                    if i.position:
                        if i.position[0]:
                            data.extend([[i.present_id[1], i.position[1]]])
                    if i.offset:
                        if i.offset[0]:
                            self.board.bus_servo_set_offset(i.present_id[1], i.offset[1])
                    if i.position_limit:
                        if i.position_limit[0]:
                            self.board.bus_servo_set_angle_limit(i.present_id[1], i.position_limit[1:])
                    if i.voltage_limit:
                        if i.voltage_limit[0]:
                            self.board.bus_servo_set_vin_limit(i.present_id[1], i.voltage_limit[1:])
                    if i.max_temperature_limit:
                        if i.max_temperature_limit[0]:
                            self.board.bus_servo_set_temp_limit(i.present_id[1], i.max_temperature_limit[1])
                    if i.enable_torque:
                        if i.enable_torque[0]:
                            self.board.bus_servo_enable_torque(i.present_id[1], i.enable_torque[1])
                    if i.save_offset:
                        if i.save_offset[0]:
                            self.board.bus_servo_save_offset(i.present_id[1])
                    if i.stop:
                        if i.stop[0]:
                            servo_id.append(i.present_id[1])
        if data != []:
            self.board.bus_servo_set_position(msg.duration, data)
        if servo_id != []:    
            self.board.bus_servo_stop(servo_id)

    def get_bus_servo_state(self, request, response):
        states = []
        for i in request.cmd:
            data = BusServoState()
            if i.get_id:
                state = self.board.bus_servo_read_id(i.id)
                if state is not None:
                    i.id = state[0]
                    data.present_id = state
            if i.get_position:
                state = self.board.bus_servo_read_position(i.id)
                if state is not None:
                    data.position = state
            if i.get_offset:
                state = self.board.bus_servo_read_offset(i.id)
                if state is not None:
                    data.offset = state
            if i.get_voltage:
                state = self.board.bus_servo_read_voltage(i.id)
                if state is not None:
                    data.voltage = state
            if i.get_temperature:
                state = self.board.bus_servo_read_temp(i.id)
                if state is not None:
                    data.temperature = state
            if i.get_position_limit:
                state = self.board.bus_servo_read_angle_limit(i.id)
                if state is not None:
                    data.position_limit = state
            if i.get_voltage_limit:
                state = self.board.bus_servo_read_vin_limit(i.id)
                if state is not None:
                    data.voltage_limit = state
            if i.get_max_temperature_limit:
                state = self.board.bus_servo_read_temp_limit(i.id)
                if state is not None:
                    data.max_temperature_limit = state
            if i.get_torque_state:
                state = self.board.bus_servo_read_torque(i.id)
                if state is not None:
                    data.enable_torque = state
            states.append(data)
        response.state = states
        response.success = True
        return response

    def pub_battery_data(self, pub):
        data = self.board.get_battery()
        if data is not None:
            current_time = time.time()
            if current_time > self.last_time:
                with open('/home/ubuntu/shared/battery.txt', 'w') as f:
                    f.write(str(data))
                self.last_time = current_time + 5

            msg = UInt16()
            msg.data = data
            pub.publish(msg)

    def pub_button_data(self, pub):
        data = self.board.get_button()
        if data is not None:
            key_id, key_event = data
            state_map = {
                PacketReportKeyEvents.KEY_EVENT_PRESSED: 1,
                PacketReportKeyEvents.KEY_EVENT_LONGPRESS: 2,
                PacketReportKeyEvents.KEY_EVENT_LONGPRESS_REPEAT: 3,
                PacketReportKeyEvents.KEY_EVENT_RELEASE_FROM_LP: 4,
                PacketReportKeyEvents.KEY_EVENT_RELEASE_FROM_SP: 0,
                PacketReportKeyEvents.KEY_EVENT_CLICK: 5,
                PacketReportKeyEvents.KEY_EVENT_DOUBLE_CLICK: 6,
                PacketReportKeyEvents.KEY_EVENT_TRIPLE_CLICK: 7,
            }
            state = state_map.get(key_event, -1)

            if state != -1:
                msg = ButtonState()
                msg.id = key_id
                msg.state = state
                pub.publish(msg)
            else:
                self.get_logger().error(f"Unhandled button event: {key_event}")

    def pub_joy_data(self, pub):
        data = self.board.get_gamepad()
        if data is not None:
            msg = Joy()
            msg.axes = data[0]
            msg.buttons = data[1]
            msg.header.stamp = self.clock.now().to_msg()
            pub.publish(msg)

    def pub_sbus_data(self, pub):
        data = self.board.get_sbus()
        if data is not None:
            msg = Sbus()
            msg.channel = data
            msg.header.stamp = self.clock.now().to_msg()
            pub.publish(msg)

    def pub_imu_data(self, pub):
        if self.qmi8658 is not None:
            try:
                sample = self.qmi8658.read()
                ax, ay, az = sample["accel_mps2"]
                gx, gy, gz = sample["gyro_rads"]
                msg = self.create_imu_msg(ax, ay, az, gx, gy, gz)
                pub.publish(msg)
                return
            except Exception as e:
                self.get_logger().warning(f'QMI8658 read failed, using board IMU fallback: {e}')
                self.close_qmi8658()

        data = self.board.get_imu()
        if data is not None:
            ax, ay, az, gx, gy, gz = data
            msg = self.create_imu_msg(
                ax * self.gravity,
                ay * self.gravity,
                az * self.gravity,
                math.radians(gx),
                math.radians(gy),
                math.radians(gz),
            )
            pub.publish(msg)

    def create_imu_msg(self, ax, ay, az, gx, gy, gz):
        msg = Imu()
        msg.header.frame_id = self.IMU_FRAME
        msg.header.stamp = self.clock.now().to_msg()

        msg.orientation.w = 0.0
        msg.orientation.x = 0.0
        msg.orientation.y = 0.0
        msg.orientation.z = 0.0

        msg.linear_acceleration.x = ax
        msg.linear_acceleration.y = ay
        msg.linear_acceleration.z = az

        msg.angular_velocity.x = gx
        msg.angular_velocity.y = gy
        msg.angular_velocity.z = gz

        msg.orientation_covariance = [0.01, 0.0, 0.0,
                                      0.0, 0.01, 0.0,
                                      0.0, 0.0, 0.01]
        msg.angular_velocity_covariance = [0.01, 0.0, 0.0,
                                          0.0, 0.01, 0.0,
                                          0.0, 0.0, 0.01]
        msg.linear_acceleration_covariance = [0.0004, 0.0, 0.0,
                                             0.0, 0.0004, 0.0,
                                             0.0, 0.0, 0.004]
        return msg

def main():
    node = RosRobotController('ros_robot_controller')
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        # Safely shut down motor speed(安全关闭电机速度)
        node.board.set_motor_speed([[1, 0], [2, 0], [3, 0], [4, 0]])
        node.close_qmi8658()
        node.destroy_node()
        rclpy.shutdown()
        print('shutdown')
    finally:
        print('shutdown finish')

if __name__ == '__main__':
    main()
