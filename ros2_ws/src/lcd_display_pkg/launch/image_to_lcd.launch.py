import os
from ament_index_python.packages import get_package_share_directory
from launch import LaunchDescription, LaunchService
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription
from launch.conditions import IfCondition
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def generate_launch_description():
    debug = LaunchConfiguration('debug', default='true')
    node_name = LaunchConfiguration('node_name', default='image_to_lcd')
    start = LaunchConfiguration('start', default='false')
    image_topic = LaunchConfiguration('image_topic', default='/image_raw')
    preview_topic = LaunchConfiguration('preview_topic', default='/image_raw')
    image_type = LaunchConfiguration('image_type', default='raw')
    lcd_host = LaunchConfiguration('lcd_host', default='127.0.0.1')
    lcd_port = LaunchConfiguration('lcd_port', default='8765')
    timeout = LaunchConfiguration('timeout', default='1.0')
    stale_timeout = LaunchConfiguration('stale_timeout', default='5.0')
    send_fps = LaunchConfiguration('send_fps', default='60.0')
    jpeg_quality = LaunchConfiguration('jpeg_quality', default='80')
    output_width = LaunchConfiguration('output_width', default='0')
    output_height = LaunchConfiguration('output_height', default='0')
    fit_mode = LaunchConfiguration('fit_mode', default='cover')
    flip_horizontal = LaunchConfiguration('flip_horizontal', default='true')
    return_to_functions_on_exit = LaunchConfiguration('return_to_functions_on_exit', default='false')
    function_selected_index = LaunchConfiguration('function_selected_index', default='-1')
    function_name = LaunchConfiguration('function_name', default='')
    function_menu_countdown_seconds = LaunchConfiguration('function_menu_countdown_seconds', default='15')

    debug_arg = DeclareLaunchArgument('debug', default_value='true')
    node_name_arg = DeclareLaunchArgument('node_name', default_value='image_to_lcd')
    start_arg = DeclareLaunchArgument('start', default_value='false')
    image_topic_arg = DeclareLaunchArgument('image_topic', default_value='/image_raw')
    preview_topic_arg = DeclareLaunchArgument('preview_topic', default_value='/image_raw')
    image_type_arg = DeclareLaunchArgument('image_type', default_value='raw')
    lcd_host_arg = DeclareLaunchArgument('lcd_host', default_value='127.0.0.1')
    lcd_port_arg = DeclareLaunchArgument('lcd_port', default_value='8765')
    timeout_arg = DeclareLaunchArgument('timeout', default_value='1.0')
    stale_timeout_arg = DeclareLaunchArgument('stale_timeout', default_value='5.0')
    send_fps_arg = DeclareLaunchArgument('send_fps', default_value='60.0')
    jpeg_quality_arg = DeclareLaunchArgument('jpeg_quality', default_value='80')
    output_width_arg = DeclareLaunchArgument('output_width', default_value='0')
    output_height_arg = DeclareLaunchArgument('output_height', default_value='0')
    fit_mode_arg = DeclareLaunchArgument('fit_mode', default_value='cover')
    flip_horizontal_arg = DeclareLaunchArgument('flip_horizontal', default_value='true')
    return_to_functions_on_exit_arg = DeclareLaunchArgument('return_to_functions_on_exit', default_value='false')
    function_selected_index_arg = DeclareLaunchArgument('function_selected_index', default_value='-1')
    function_name_arg = DeclareLaunchArgument('function_name', default_value='')
    function_menu_countdown_seconds_arg = DeclareLaunchArgument('function_menu_countdown_seconds', default_value='15')

    image_node = Node(
        package='lcd_display_pkg',
        executable='image_to_lcd',
        output='screen',
        name=node_name,
        parameters=[{
            'start': start,
            'topic': image_topic,
            'preview_topic': preview_topic,
            'image_type': image_type,
            'host': lcd_host,
            'port': lcd_port,
            'timeout': timeout,
            'stale_timeout': stale_timeout,
            'fps': send_fps,
            'jpeg_quality': jpeg_quality,
            'output_width': output_width,
            'output_height': output_height,
            'fit_mode': fit_mode,
            'flip_horizontal': flip_horizontal,
            'return_to_functions_on_exit': return_to_functions_on_exit,
            'function_selected_index': function_selected_index,
            'function_name': function_name,
            'function_menu_countdown_seconds': function_menu_countdown_seconds,
        }],
    )

    depth_camera_launch = IncludeLaunchDescription(
        PythonLaunchDescriptionSource(
            os.path.join(
                get_package_share_directory('peripherals'),
                'launch',
                'depth_camera.launch.py',
            )
        ),
        condition=IfCondition(debug),
    )

    return LaunchDescription([
        debug_arg,
        node_name_arg,
        start_arg,
        image_topic_arg,
        preview_topic_arg,
        image_type_arg,
        lcd_host_arg,
        lcd_port_arg,
        timeout_arg,
        stale_timeout_arg,
        send_fps_arg,
        jpeg_quality_arg,
        output_width_arg,
        output_height_arg,
        fit_mode_arg,
        flip_horizontal_arg,
        return_to_functions_on_exit_arg,
        function_selected_index_arg,
        function_name_arg,
        function_menu_countdown_seconds_arg,
        depth_camera_launch,
        image_node,
    ])


if __name__ == '__main__':
    ld = generate_launch_description()
    ls = LaunchService()
    ls.include_launch_description(ld)
    ls.run()
