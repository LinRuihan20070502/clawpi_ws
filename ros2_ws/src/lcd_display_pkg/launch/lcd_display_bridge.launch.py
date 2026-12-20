from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def generate_launch_description():
    start = LaunchConfiguration("start")
    display_host = LaunchConfiguration("display_host")
    display_port = LaunchConfiguration("display_port")
    display_timeout = LaunchConfiguration("display_timeout")
    enable_camera = LaunchConfiguration("enable_camera")
    enable_dialog = LaunchConfiguration("enable_dialog")
    camera_topic = LaunchConfiguration("camera_topic")
    camera_image_type = LaunchConfiguration("camera_image_type")
    camera_fps = LaunchConfiguration("camera_fps")
    camera_title = LaunchConfiguration("camera_title")
    user_topic = LaunchConfiguration("user_topic")
    assistant_topic = LaunchConfiguration("assistant_topic")
    assistant_extra_topic = LaunchConfiguration("assistant_extra_topic")
    dialog_hold_seconds = LaunchConfiguration("dialog_hold_seconds")
    dialog_max_messages = LaunchConfiguration("dialog_max_messages")
    dialog_page_interval = LaunchConfiguration("dialog_page_interval")
    dialog_min_page_interval = LaunchConfiguration("dialog_min_page_interval")
    tts_finish_topic = LaunchConfiguration("tts_finish_topic")
    wakeup_topic = LaunchConfiguration("wakeup_topic")
    show_wakeup_dialog = LaunchConfiguration("show_wakeup_dialog")
    wakeup_response_delay = LaunchConfiguration("wakeup_response_delay")
    wakeup_chinese_user_text = LaunchConfiguration("wakeup_chinese_user_text")
    wakeup_chinese_assistant_text = LaunchConfiguration("wakeup_chinese_assistant_text")
    wakeup_english_user_text = LaunchConfiguration("wakeup_english_user_text")
    wakeup_english_assistant_text = LaunchConfiguration("wakeup_english_assistant_text")
    publish_wakeup_response_to_tts = LaunchConfiguration("publish_wakeup_response_to_tts")
    show_thinking_message = LaunchConfiguration("show_thinking_message")
    thinking_text = LaunchConfiguration("thinking_text")
    emotion_topic = LaunchConfiguration("emotion_topic")
    emotion_default_loop_count = LaunchConfiguration("emotion_default_loop_count")
    emotion_default_duration_seconds = LaunchConfiguration("emotion_default_duration_seconds")
    emotion_default_fit_mode = LaunchConfiguration("emotion_default_fit_mode")
    emotion_default_scale = LaunchConfiguration("emotion_default_scale")
    return_to_functions_on_exit = LaunchConfiguration("return_to_functions_on_exit")
    function_selected_index = LaunchConfiguration("function_selected_index")
    function_name = LaunchConfiguration("function_name")
    function_menu_countdown_seconds = LaunchConfiguration("function_menu_countdown_seconds")

    bridge_node = Node(
        package="lcd_display_pkg",
        executable="lcd_display_bridge",
        output="screen",
        parameters=[
            {
                "start": start,
                "display_host": display_host,
                "display_port": display_port,
                "display_timeout": display_timeout,
                "enable_camera": enable_camera,
                "enable_dialog": enable_dialog,
                "camera_topic": camera_topic,
                "camera_image_type": camera_image_type,
                "camera_fps": camera_fps,
                "camera_title": camera_title,
                "user_topic": user_topic,
                "assistant_topic": assistant_topic,
                "assistant_extra_topic": assistant_extra_topic,
                "dialog_hold_seconds": dialog_hold_seconds,
                "dialog_max_messages": dialog_max_messages,
                "dialog_page_interval": dialog_page_interval,
                "dialog_min_page_interval": dialog_min_page_interval,
                "tts_finish_topic": tts_finish_topic,
                "wakeup_topic": wakeup_topic,
                "show_wakeup_dialog": show_wakeup_dialog,
                "wakeup_response_delay": wakeup_response_delay,
                "wakeup_chinese_user_text": wakeup_chinese_user_text,
                "wakeup_chinese_assistant_text": wakeup_chinese_assistant_text,
                "wakeup_english_user_text": wakeup_english_user_text,
                "wakeup_english_assistant_text": wakeup_english_assistant_text,
                "publish_wakeup_response_to_tts": publish_wakeup_response_to_tts,
                "show_thinking_message": show_thinking_message,
                "thinking_text": thinking_text,
                "emotion_topic": emotion_topic,
                "emotion_default_loop_count": emotion_default_loop_count,
                "emotion_default_duration_seconds": emotion_default_duration_seconds,
                "emotion_default_fit_mode": emotion_default_fit_mode,
                "emotion_default_scale": emotion_default_scale,
                "return_to_functions_on_exit": return_to_functions_on_exit,
                "function_selected_index": function_selected_index,
                "function_name": function_name,
                "function_menu_countdown_seconds": function_menu_countdown_seconds,
            }
        ],
    )

    return LaunchDescription(
        [
            DeclareLaunchArgument("start", default_value="false"),
            DeclareLaunchArgument("display_host", default_value="127.0.0.1"),
            DeclareLaunchArgument("display_port", default_value="8765"),
            DeclareLaunchArgument("display_timeout", default_value="1.0"),
            DeclareLaunchArgument("enable_camera", default_value="true"),
            DeclareLaunchArgument("enable_dialog", default_value="true"),
            DeclareLaunchArgument("camera_topic", default_value="/image_raw"),
            DeclareLaunchArgument("camera_image_type", default_value="raw"),
            DeclareLaunchArgument("camera_fps", default_value="30.0"),
            DeclareLaunchArgument("camera_title", default_value="ROS2 camera"),
            DeclareLaunchArgument("user_topic", default_value="vocal_detect/asr_result"),
            DeclareLaunchArgument("assistant_topic", default_value="tts_node/tts_text"),
            DeclareLaunchArgument("assistant_extra_topic", default_value="agent_process/result"),
            DeclareLaunchArgument("dialog_hold_seconds", default_value="8.0"),
            DeclareLaunchArgument("dialog_max_messages", default_value="6"),
            DeclareLaunchArgument("dialog_page_interval", default_value="3.0"),
            DeclareLaunchArgument("dialog_min_page_interval", default_value="0.25"),
            DeclareLaunchArgument("tts_finish_topic", default_value="tts_node/play_finish"),
            DeclareLaunchArgument("wakeup_topic", default_value="vocal_detect/wakeup"),
            DeclareLaunchArgument("show_wakeup_dialog", default_value="true"),
            DeclareLaunchArgument("wakeup_response_delay", default_value="0.5"),
            DeclareLaunchArgument("wakeup_chinese_user_text", default_value="小幻小幻"),
            DeclareLaunchArgument("wakeup_chinese_assistant_text", default_value="我在"),
            DeclareLaunchArgument("wakeup_english_user_text", default_value="Hello Hi Wonder"),
            DeclareLaunchArgument("wakeup_english_assistant_text", default_value="I'm here"),
            DeclareLaunchArgument("publish_wakeup_response_to_tts", default_value="false"),
            DeclareLaunchArgument("show_thinking_message", default_value="false"),
            DeclareLaunchArgument("thinking_text", default_value="正在思考..."),
            DeclareLaunchArgument("emotion_topic", default_value="/lcd_display/emotion"),
            DeclareLaunchArgument("emotion_default_loop_count", default_value="1"),
            DeclareLaunchArgument("emotion_default_duration_seconds", default_value="0.0"),
            DeclareLaunchArgument("emotion_default_fit_mode", default_value="contain"),
            DeclareLaunchArgument("emotion_default_scale", default_value="0.85"),
            DeclareLaunchArgument("return_to_functions_on_exit", default_value="false"),
            DeclareLaunchArgument("function_selected_index", default_value="-1"),
            DeclareLaunchArgument("function_name", default_value=""),
            DeclareLaunchArgument("function_menu_countdown_seconds", default_value="15"),
            bridge_node,
        ]
    )
