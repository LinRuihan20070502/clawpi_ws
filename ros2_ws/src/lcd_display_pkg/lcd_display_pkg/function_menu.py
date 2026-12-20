from __future__ import annotations

from typing import Any

FUNCTION_INDEX_ALIASES = {
    "face": 0,
    "face_track": 0,
    "1": 0,
    "arm": 1,
    "arm_hand_control": 1,
    "gesture": 1,
    "gesture_control": 1,
    "hand": 1,
    "hand_control": 1,
    "2": 1,
    "body": 2,
    "body_control": 2,
    "3": 2,
    "llm": 3,
    "llm_control": 3,
    "ai": 3,
    "ai_chat": 3,
    "4": 3,
    "exit": 4,
    "5": 4,
}


def parameter_as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def function_index_from_value(value: Any, default: int = 0) -> int:
    text = str(value).strip().lower()
    fallback = max(-1, min(4, int(default)))
    if not text:
        return fallback
    if text in FUNCTION_INDEX_ALIASES:
        return FUNCTION_INDEX_ALIASES[text]
    try:
        number = int(text)
    except (TypeError, ValueError):
        return fallback
    if number == -1:
        return -1
    if 1 <= number <= 5:
        number -= 1
    return max(0, min(4, number))


class FunctionMenuMixin:
    def setup_function_menu_parameters(self) -> None:
        from interfaces.srv import SetString
        from std_srvs.srv import Trigger

        self.declare_parameter("return_to_functions_on_exit", False)
        self.declare_parameter("function_selected_index", -1)
        self.declare_parameter("function_name", "")
        self.declare_parameter("function_menu_countdown_seconds", 15)

        self.return_to_functions_on_exit = parameter_as_bool(
            self.get_parameter("return_to_functions_on_exit").value
        )
        self.function_selected_index = function_index_from_value(
            self.get_parameter("function_name").value,
            function_index_from_value(self.get_parameter("function_selected_index").value, -1),
        )
        self.function_menu_countdown_seconds = max(
            0,
            int(self.get_parameter("function_menu_countdown_seconds").value),
        )
        self.create_service(Trigger, "~/show_functions", self.show_functions_callback)
        self.create_service(SetString, "~/show_function", self.show_function_callback)

    def function_menu_payload(self, selected_index: int | None = None) -> dict[str, Any]:
        if selected_index is None:
            selected_index = self.function_selected_index
        payload = {
            "screen": "functions",
            "countdown_seconds": self.function_menu_countdown_seconds,
            "function_menu_event": "gameplay_exit",
            "interrupt_emotion": True,
        }
        if selected_index >= 0:
            payload["selected_index"] = selected_index
        return payload

    def show_function_menu(
        self,
        log_message: str | None = None,
        *,
        selected: Any | None = None,
    ) -> dict[str, Any] | None:
        if selected is not None:
            self.function_selected_index = function_index_from_value(selected, self.function_selected_index)
        if log_message:
            self.get_logger().info(log_message)
        response = self.client.send(self.function_menu_payload())
        if response is None:
            self.get_logger().warn("LCD service connection failed", throttle_duration_sec=5)
        elif not response.get("ok"):
            self.get_logger().warn(f"LCD service error: {response}", throttle_duration_sec=5)
        return response

    def show_functions_callback(self, request: Any, response: Any) -> Any:
        lcd_response = self.show_function_menu("showing LCD function menu")
        response.success = bool(lcd_response and lcd_response.get("ok"))
        response.message = "functions" if response.success else "failed to show functions"
        return response

    def show_function_callback(self, request: Any, response: Any) -> Any:
        requested = str(getattr(request, "data", "")).strip()
        selected = requested or None
        lcd_response = self.show_function_menu(
            f"showing LCD function menu: {requested or self.function_selected_index}",
            selected=selected,
        )
        response.success = bool(lcd_response and lcd_response.get("ok"))
        if response.success:
            response.message = f"functions:{self.function_selected_index}"
        else:
            response.message = "failed to show functions"
        return response
