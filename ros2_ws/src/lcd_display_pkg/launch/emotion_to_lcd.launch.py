from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def generate_launch_description():
    topic = LaunchConfiguration("topic")
    lcd_host = LaunchConfiguration("lcd_host")
    lcd_port = LaunchConfiguration("lcd_port")
    timeout = LaunchConfiguration("timeout")
    default_loop_count = LaunchConfiguration("default_loop_count")
    default_duration_seconds = LaunchConfiguration("default_duration_seconds")
    default_fit_mode = LaunchConfiguration("default_fit_mode")
    default_emotion_scale = LaunchConfiguration("default_emotion_scale")
    text_topic = LaunchConfiguration("text_topic")
    enable_dialog_text = LaunchConfiguration("enable_dialog_text")
    user_topic = LaunchConfiguration("user_topic")
    assistant_topic = LaunchConfiguration("assistant_topic")
    assistant_extra_topic = LaunchConfiguration("assistant_extra_topic")
    tts_finish_topic = LaunchConfiguration("tts_finish_topic")
    text_duration_seconds = LaunchConfiguration("text_duration_seconds")
    text_scroll_seconds = LaunchConfiguration("text_scroll_seconds")
    text_direction = LaunchConfiguration("text_direction")
    text_streaming = LaunchConfiguration("text_streaming")
    text_chars_per_second = LaunchConfiguration("text_chars_per_second")
    text_stream_pause_seconds = LaunchConfiguration("text_stream_pause_seconds")
    text_hold_after_tts_seconds = LaunchConfiguration("text_hold_after_tts_seconds")
    text_max_chars = LaunchConfiguration("text_max_chars")
    return_to_functions_on_exit = LaunchConfiguration("return_to_functions_on_exit")
    function_selected_index = LaunchConfiguration("function_selected_index")
    function_name = LaunchConfiguration("function_name")
    function_menu_countdown_seconds = LaunchConfiguration("function_menu_countdown_seconds")

    emotion_node = Node(
        package="lcd_display_pkg",
        executable="emotion_to_lcd",
        output="screen",
        name="emotion_to_lcd",
        parameters=[
            {
                "topic": topic,
                "host": lcd_host,
                "port": lcd_port,
                "timeout": timeout,
                "default_loop_count": default_loop_count,
                "default_duration_seconds": default_duration_seconds,
                "default_fit_mode": default_fit_mode,
                "default_emotion_scale": default_emotion_scale,
                "text_topic": text_topic,
                "enable_dialog_text": enable_dialog_text,
                "user_topic": user_topic,
                "assistant_topic": assistant_topic,
                "assistant_extra_topic": assistant_extra_topic,
                "tts_finish_topic": tts_finish_topic,
                "text_duration_seconds": text_duration_seconds,
                "text_scroll_seconds": text_scroll_seconds,
                "text_direction": text_direction,
                "text_streaming": text_streaming,
                "text_chars_per_second": text_chars_per_second,
                "text_stream_pause_seconds": text_stream_pause_seconds,
                "text_hold_after_tts_seconds": text_hold_after_tts_seconds,
                "text_max_chars": text_max_chars,
                "return_to_functions_on_exit": return_to_functions_on_exit,
                "function_selected_index": function_selected_index,
                "function_name": function_name,
                "function_menu_countdown_seconds": function_menu_countdown_seconds,
            }
        ],
    )

    return LaunchDescription(
        [
            DeclareLaunchArgument("topic", default_value="/lcd_display/emotion"),
            DeclareLaunchArgument("lcd_host", default_value="127.0.0.1"),
            DeclareLaunchArgument("lcd_port", default_value="8765"),
            DeclareLaunchArgument("timeout", default_value="1.0"),
            DeclareLaunchArgument("default_loop_count", default_value="1"),
            DeclareLaunchArgument("default_duration_seconds", default_value="0.0"),
            DeclareLaunchArgument("default_fit_mode", default_value="contain"),
            DeclareLaunchArgument("default_emotion_scale", default_value="0.85"),
            DeclareLaunchArgument("text_topic", default_value="/lcd_display/emotion_text"),
            DeclareLaunchArgument("enable_dialog_text", default_value="true"),
            DeclareLaunchArgument("user_topic", default_value="vocal_detect/asr_result"),
            DeclareLaunchArgument("assistant_topic", default_value="tts_node/tts_text"),
            DeclareLaunchArgument("assistant_extra_topic", default_value=""),
            DeclareLaunchArgument("tts_finish_topic", default_value="tts_node/play_finish"),
            DeclareLaunchArgument("text_duration_seconds", default_value="6.0"),
            DeclareLaunchArgument("text_scroll_seconds", default_value="6.0"),
            DeclareLaunchArgument("text_direction", default_value="left_to_right"),
            DeclareLaunchArgument("text_streaming", default_value="true"),
            DeclareLaunchArgument("text_chars_per_second", default_value="8.0"),
            DeclareLaunchArgument("text_stream_pause_seconds", default_value="2.0"),
            DeclareLaunchArgument("text_hold_after_tts_seconds", default_value="1.0"),
            DeclareLaunchArgument("text_max_chars", default_value="120"),
            DeclareLaunchArgument("return_to_functions_on_exit", default_value="false"),
            DeclareLaunchArgument("function_selected_index", default_value="-1"),
            DeclareLaunchArgument("function_name", default_value=""),
            DeclareLaunchArgument("function_menu_countdown_seconds", default_value="15"),
            emotion_node,
        ]
    )
