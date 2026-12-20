"""Minimal ClawPi bringup: chassis + lidar + depth/usb camera + LCD + joystick.

Trimmed for a ClawPi **without** the arm/gripper and **without** the voice
module. Everything that used to be launched here and is now gone:

  * arm_hand_control / body_control / face_track / color_track_pick  (example pkg, removed)
  * vocal_detect / agent_process / tts_node / lm_app                 (large_models*, removed)
  * startup_check (blocks up to 120 s waiting on /llm_control/init_finish)
  * start_app     (app-level behaviours; start them yourself if needed)

The LCD chain (lcd_display_pkg: image_to_lcd, emotion_to_lcd,
gameplay_command_server) is restored. Its menu actions that need the removed
example/large_models nodes will report those services as unavailable.

Environment variables (they are read as os.environ[...] by the included
launch files, so they must exist):

    need_compile=True
    LIDAR_TYPE=<your lidar model: X3PRO / G4 / A1 / LD19 / MS200 ...>
    DEPTH_CAMERA_TYPE=none|ascamera|aurora

Optional launch arguments:
    use_rosbridge:=true   start rosbridge_server (web UI / remote debugging)
    use_web_video:=true   start web_video_server
    use_joystick:=true    start the joystick node
"""
import os

from ament_index_python.packages import get_package_share_directory

from launch import LaunchDescription
from launch.actions import (DeclareLaunchArgument, ExecuteProcess,
                            IncludeLaunchDescription, OpaqueFunction)
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node
from launch.conditions import IfCondition


def launch_setup(context):
    compiled = os.environ.get('need_compile', 'False').strip().lower() == 'true'
    if compiled:
        controller_package_path = get_package_share_directory('controller')
        peripherals_package_path = get_package_share_directory('peripherals')
        lcd_display_package_path = get_package_share_directory('lcd_display_pkg')
    else:
        controller_package_path = '/home/ubuntu/ros2_ws/src/driver/controller'
        peripherals_package_path = '/home/ubuntu/ros2_ws/src/peripherals'
        lcd_display_package_path = '/home/ubuntu/ros2_ws/src/lcd_display_pkg'

    use_rosbridge = LaunchConfiguration('use_rosbridge')
    use_web_video = LaunchConfiguration('use_web_video')
    use_joystick = LaunchConfiguration('use_joystick')

    controller_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(controller_package_path, 'launch/controller.launch.py')),
    )

    depth_camera_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(peripherals_package_path, 'launch/depth_camera.launch.py')),
    )

    lidar_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(peripherals_package_path, 'launch/lidar.launch.py')),
    )

    joystick_control_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(peripherals_package_path, 'launch/joystick_control.launch.py')),
        condition=IfCondition(use_joystick),
    )

    rosbridge_websocket_launch = ExecuteProcess(
        cmd=['ros2', 'launch', 'rosbridge_server', 'rosbridge_websocket_launch.xml'],
        output='screen',
        condition=IfCondition(use_rosbridge),
    )

    web_video_server_node = Node(
        package='web_video_server',
        executable='web_video_server',
        output='screen',
        condition=IfCondition(use_web_video),
    )

    gameplay_command_server_node = Node(
        package='lcd_display_pkg',
        executable='gameplay_command_server',
        output='screen',
    )

    # image_to_lcd.launch.py would otherwise start its own depth_camera launch
    # (debug := true), duplicating the one started above.
    image_to_lcd_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(lcd_display_package_path, 'launch/image_to_lcd.launch.py')),
        launch_arguments={
            'debug': 'false',
            'start': 'true',
            'image_topic': '/image_result/compressed',
            'image_type': 'compressed',
            'send_fps': '60.0',
            'jpeg_quality': '60',
            'fit_mode': 'cover',
            'stale_timeout': '5.0',
            'return_to_functions_on_exit': 'true',
        }.items(),
    )

    emotion_to_lcd_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(lcd_display_package_path, 'launch/emotion_to_lcd.launch.py')),
    )

    return [
        controller_launch,
        depth_camera_launch,
        lidar_launch,
        joystick_control_launch,
        rosbridge_websocket_launch,
        web_video_server_node,
        gameplay_command_server_node,
        image_to_lcd_launch,
        emotion_to_lcd_launch,
    ]


def generate_launch_description():
    return LaunchDescription([
        DeclareLaunchArgument('use_rosbridge', default_value='true'),
        DeclareLaunchArgument('use_web_video', default_value='true'),
        DeclareLaunchArgument('use_joystick', default_value='true'),
        OpaqueFunction(function=launch_setup),
    ])
