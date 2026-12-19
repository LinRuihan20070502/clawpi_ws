# YDLidar X3 Pro 适配（src/peripherals/launch/include/ydlidar_x3pro.launch.py）
#
# 约定（与 ClawPi 其余部分保持一致，不要改）：
#   * 输出话题最终必须是 /scan_raw   （slam_toolbox 与 app 都只订阅这个名字）
#   * frame_id 必须是 lidar_frame    （URDF 中 base_link->lidar_link->lidar_frame 已定义）
#
# X3 Pro 关键参数（来源：YDLidar-SDK doc/Dataset.md，Model 6 / 115200 / SampleRate 3K /
# 0.10~8 m / 4~8 Hz(PWM 调速) / 单通道 / 无强度）：
#   baudrate    115200   （不是 G4 的 230400，波特率必须与雷达固件一致）
#   lidar_type  1        （三角测距）
#   device_type 0        （串口直连，不是网口）
#   sample_rate 3
#   isSingleChannel True  （X3/X2 等单通道雷达需要）
#   support_motor_dtr False （X3 Pro 没有电机使能 DTR，靠 PWM/转速调节）
#
# 若驱动日志里出现 "current baudrate xxxK"，说明实际波特率与这里不符，改 baudrate 即可。

from launch_ros.actions import Node
from launch.actions import DeclareLaunchArgument
from launch import LaunchDescription, LaunchService
from launch.substitutions import LaunchConfiguration
from launch_ros.parameter_descriptions import ParameterValue

def generate_launch_description():
    # 声明参数(declare parameter)
    lidar_frame = LaunchConfiguration('lidar_frame', default='lidar_frame')
    scan_raw = LaunchConfiguration('scan_raw', default='scan_raw')
    # 方向修正：ClawPi 官方 COIN-D6 是逆时针(CCW)输出，app 按非 G4 分支处理，
    # 所以这里默认 reversion=False / inverted=False 与之保持一致。
    # 若 RViz 里地图左右镜像、或障碍物方位相反，把下面两个默认值改成 'true' 即可。
    reversion = LaunchConfiguration('reversion', default='false')
    inverted = LaunchConfiguration('inverted', default='false')

    lidar_frame_arg = DeclareLaunchArgument('lidar_frame', default_value=lidar_frame)
    scan_raw_arg = DeclareLaunchArgument('scan_raw', default_value=scan_raw)
    reversion_arg = DeclareLaunchArgument('reversion', default_value='false',
                                          description='反转角度顺序（扫描方向反了时置 true）')
    inverted_arg = DeclareLaunchArgument('inverted', default_value='false',
                                         description='角度取反并左右交换（镜像时置 true）')

    # X3 Pro 节点(X3 Pro node)
    x3pro_node = Node(
        package='ydlidar_ros2_driver',
        executable='ydlidar_ros2_driver_node',
        name='ydlidar_ros2_driver_node',
        output='screen',
        parameters=[
            {'port': '/dev/lidar',
             'frame_id': lidar_frame,
             'ignore_array': '',
             'baudrate': 115200,
             'lidar_type': 1,
             'device_type': 0,
             'sample_rate': 3,
             'intensity_bit': 0,
             'abnormal_check_count': 4,
             'fixed_resolution': True,
             'auto_reconnect': True,
             'reversion': ParameterValue(reversion, value_type=bool),
             'inverted': ParameterValue(inverted, value_type=bool),
             'isSingleChannel': True,
             'intensity': False,
             'support_motor_dtr': False,
             'invalid_range_is_inf': False,
             'angle_min': -180.0,
             'angle_max': 180.0,
             'range_min': 0.10,
             'range_max': 8.0,
             'frequency': 8.0}
        ],
        remappings=[('scan', scan_raw)]
    )

    return LaunchDescription([
        lidar_frame_arg,
        scan_raw_arg,
        reversion_arg,
        inverted_arg,
        x3pro_node,
    ])

if __name__ == '__main__':
    # 创建一个LaunchDescription对象(create a LaunchDescription object)
    ld = generate_launch_description()

    ls = LaunchService()
    ls.include_launch_description(ld)
    ls.run()


