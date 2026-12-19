import os
from ament_index_python.packages import get_package_share_directory, PackageNotFoundError
from launch import LaunchDescription, LaunchService
from launch_ros.actions import Node
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription, LogInfo
from launch.substitutions import LaunchConfiguration
from launch.launch_description_sources import PythonLaunchDescriptionSource

# LIDAR_TYPE -> (include launch 文件, 该型号必须存在的驱动包, 安装提示)
# 新增型号只需在这里加一行，不用再改下面的逻辑。
LIDAR_REGISTRY = {
    'MS200':  ('launch/include/ms200_scan.launch.py',    'oradar_lidar',
               'sudo apt install ros-humble-oradar-lidar'),
    'LD19':   ('launch/include/ldlidar_LD19.launch.py',  'ldlidar_ros2',
               'git clone https://github.com/ldrobotSensorTeam/ldlidar_stl_ros2.git src/ldlidar_ros2'),
    'LD14P':  ('launch/include/ldlidar_LD19.launch.py',  'ldlidar_ros2',
               'git clone https://github.com/ldrobotSensorTeam/ldlidar_stl_ros2.git src/ldlidar_ros2'),
    'G4':     ('launch/include/ydlidar_g4.launch.py',    'ydlidar_ros2_driver',
               'bash src/peripherals/scripts/setup_ydlidar.sh'),
    'X3':     ('launch/include/ydlidar_x3pro.launch.py', 'ydlidar_ros2_driver',
               'bash src/peripherals/scripts/setup_ydlidar.sh'),
    'X3PRO':  ('launch/include/ydlidar_x3pro.launch.py', 'ydlidar_ros2_driver',
               'bash src/peripherals/scripts/setup_ydlidar.sh'),
    'A1':     ('launch/include/sllidar_a1.launch.py',    'sllidar_ros2',
               'git clone https://github.com/Slamtec/sllidar_ros2.git src/sllidar_ros2'),
}

# 未登记的型号（含官方 COIN-D6）走 sclidar
LIDAR_DEFAULT = ('launch/include/sclidar.launch.py', 'sclidar_ros2',
                 '官方 COIN-D6 使用的 sclidar_ros2（ClawPi 仓库未内置）')

# LIDAR_TYPE -> laser_filters 配置。没有条目的型号不生成滤波节点。
LIDAR_FILTERS = {
    'A1':    'config/lidar_filters_config_a1.yaml',
    'G4':    'config/lidar_filters_config_g4.yaml',
    'LD14P': 'config/lidar_filters_config_ld14p.yaml',
    'LD19':  'config/lidar_filters_config_ld19.yaml',
    'MS200': 'config/lidar_filters_config_ms200.yaml',
    'X3':    'config/lidar_filters_config_x3pro.yaml',
    'X3PRO': 'config/lidar_filters_config_x3pro.yaml',
}


def generate_launch_description():
    # init param
    compiled = os.environ['need_compile']
    lidar_type = os.environ['LIDAR_TYPE']

    # Declare arguments
    lidar_frame_arg = DeclareLaunchArgument(
        'lidar_frame', default_value='lidar_frame', description='TF frame ID for the lidar')
    scan_raw_arg = DeclareLaunchArgument(
        'scan_raw', default_value='scan_raw', description='Topic name for lidar_raw scan data')
    scan_topic_arg = DeclareLaunchArgument(
        'scan_topic', default_value='scan', description='Topic name for lidar scan data')

    lidar_frame = LaunchConfiguration('lidar_frame')
    scan_raw = LaunchConfiguration('scan_raw')
    scan_topic = LaunchConfiguration('scan_topic')

    peripherals_package_path = get_package_share_directory('peripherals')
    lidar_rel_path, driver_pkg, hint = LIDAR_REGISTRY.get(lidar_type, LIDAR_DEFAULT)
    lidar_launch_path = os.path.join(peripherals_package_path, lidar_rel_path)

    # 驱动包缺失时给出可执行的提示，并跳过雷达节点，避免 launch 直接抛 package not found
    try:
        get_package_share_directory(driver_pkg)
        driver_ok = True
    except PackageNotFoundError:
        driver_ok = False

    pre_actions = []
    if driver_ok:
        pre_actions.append(LogInfo(msg='LIDAR_TYPE={} -> {} (driven by {})'.format(
            lidar_type, lidar_rel_path, driver_pkg)))
    else:
        # 没有 LogWarning 这类 action（Humble 只有 LogInfo），统一用 LogInfo 打醒目的行
        warn = ('\n'
                '========== 雷达驱动缺失 ==========\n'
                '  LIDAR_TYPE = {}\n'
                '  需要的驱动包 = {}\n'
                '  安装方法：{}\n'
                '  雷达驱动不在 ClawPi 仓库内，需单独 clone 并 colcon build 到同一个 install/ 前缀。\n'
                '  本次启动已跳过雷达节点，底盘与相机不受影响。\n'
                '=================================='.format(lidar_type, driver_pkg, hint))
        pre_actions.append(LogInfo(msg=warn))

    # Include Lidar launch file
    lidar_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(lidar_launch_path),
        launch_arguments={
            'topic_name': scan_topic,
            'frame_id': lidar_frame
        }.items()
    )

    # 滤波配置：laser_filters 节点默认不启用（与原厂一致），需要时取消下面注释即可。
    laser_filters_config = None
    if lidar_type in LIDAR_FILTERS:
        laser_filters_config = os.path.join(peripherals_package_path, LIDAR_FILTERS[lidar_type])

    laser_filter_node = None
    if laser_filters_config is not None:
        laser_filter_node = Node(
            package='laser_filters',
            executable='scan_to_scan_filter_chain',
            output='screen',
            parameters=[laser_filters_config],
            remappings=[('scan', scan_raw),
                        ('scan_filtered', scan_topic)]
        )

    actions = pre_actions + [
        scan_topic_arg,
        scan_raw_arg,
        lidar_frame_arg,
    ]
    if driver_ok:
        actions.append(lidar_launch)
        # actions.append(laser_filter_node)     # 需要激光滤波时取消注释
    return LaunchDescription(actions)


if __name__ == '__main__':
    ld = generate_launch_description()

    ls = LaunchService()
    ls.include_launch_description(ld)
    ls.run()
