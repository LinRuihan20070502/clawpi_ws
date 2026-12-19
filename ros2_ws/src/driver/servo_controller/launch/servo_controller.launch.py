import os
from launch_ros.actions import Node
from launch import LaunchDescription, LaunchService
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration


def generate_launch_description():
    namespace = LaunchConfiguration('namespace', default='')
    namespace_arg = DeclareLaunchArgument('namespace', default_value=namespace)

    pwm_topic = LaunchConfiguration('pwm_topic', default='/ros_robot_controller/pwm_servo/set_state')
    pwm_topic_arg = DeclareLaunchArgument('pwm_topic', default_value=pwm_topic)

    pkg_path = os.path.dirname(os.path.dirname(__file__))
    config_path = os.path.join(pkg_path, 'config', 'servo_controller.yaml')

    node = Node(
        package='servo_controller',
        executable='servo_controller',
        namespace=namespace,
        output='screen',
        parameters=[config_path],
        remappings=[('pwm_command', pwm_topic)],
    )

    return LaunchDescription([namespace_arg, pwm_topic_arg, node])


if __name__ == '__main__':
    ld = generate_launch_description()
    ls = LaunchService()
    ls.include_launch_description(ld)
    ls.run()
