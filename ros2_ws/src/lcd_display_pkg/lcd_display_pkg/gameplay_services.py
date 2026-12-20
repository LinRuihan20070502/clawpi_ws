from __future__ import annotations

import time

import rclpy
from interfaces.srv import SetString
from large_models_msgs.srv import SetApiKey
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import Image
from std_srvs.srv import Empty, SetBool, Trigger


GAME_NODES = {
    "arm": "/arm_hand_control",
    "arm_hand_control": "/arm_hand_control",
    "body": "/body_control",
    "body_control": "/body_control",
    "face": "/face_track",
    "face_track": "/face_track",
    "llm": "/llm_control",
    "llm_control": "/llm_control",
}
GAME_ACTIONS = {
    "state",
    "enter",
    "start",
    "stop",
    "exit",
    "exit_to_lcd",
    "cycle",
    "check_api_key",
    "running",
    "listen",
}
EMPTY_STATE_NODES = {"/llm_control"}
API_KEY_CHECK_SERVICES = (
    "/llm_control/check_api_key",
    "/lm_app/check_api_key",
)
CAMERA_PREVIEW_GAME = "camera_preview"
CAMERA_PREVIEW_TOPIC = "/image_raw"
CAMERA_TOPIC_SERVICES = (
    "/image_to_lcd/set_image_topic",
    "/key2_camera_preview/set_image_topic",
)
CAMERA_RUNNING_SERVICES = (
    "/image_to_lcd/set_running",
    "/key2_camera_preview/set_running",
)


class GameplayServiceClient(Node):
    def __init__(self, node_name: str = "gameplay_service_client") -> None:
        super().__init__(node_name)
        self._service_clients = {}

    def _client(self, service_type, service_name):
        key = (service_type, service_name)
        client = self._service_clients.get(key)
        if client is None:
            client = self.create_client(service_type, service_name)
            self._service_clients[key] = client
        return client

    def call_trigger(self, service_name, timeout):
        client = self._client(Trigger, service_name)
        if not client.wait_for_service(timeout_sec=timeout):
            raise TimeoutError(f"{service_name} service is not ready")

        future = client.call_async(Trigger.Request())
        rclpy.spin_until_future_complete(self, future, timeout_sec=timeout)
        if not future.done():
            raise TimeoutError(f"{service_name} call timeout")
        response = future.result()
        if response is None:
            raise RuntimeError(f"{service_name} call failed")
        return response

    def call_state(self, service_name, timeout, checks):
        if checks < 1:
            raise ValueError("--state-checks must be greater than 0")

        deadline = time.monotonic() + timeout
        consecutive_successes = 0
        last_response = None
        last_error = None
        while time.monotonic() < deadline:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            attempt_timeout = min(0.25, max(0.02, remaining / 2.0))
            try:
                response = self.call_trigger(service_name, attempt_timeout)
                if not response.success:
                    raise RuntimeError(
                        f"{service_name} returned success=False: {response.message}"
                    )
                consecutive_successes += 1
                last_response = response
                if consecutive_successes >= checks:
                    return last_response
            except Exception as exc:
                consecutive_successes = 0
                last_error = str(exc)
            remaining = deadline - time.monotonic()
            if remaining > 0:
                time.sleep(min(0.1, remaining))

        detail = last_error if last_error else "state check timeout"
        raise RuntimeError(
            f"{service_name} state checks failed: "
            f"{consecutive_successes}/{checks} consecutive succeeded; {detail}"
        )

    def call_empty(self, service_name, timeout):
        client = self._client(Empty, service_name)
        if not client.wait_for_service(timeout_sec=timeout):
            raise TimeoutError(f"{service_name} service is not ready")

        future = client.call_async(Empty.Request())
        rclpy.spin_until_future_complete(self, future, timeout_sec=timeout)
        if not future.done():
            raise TimeoutError(f"{service_name} call timeout")
        response = future.result()
        if response is None:
            raise RuntimeError(f"{service_name} call failed")
        return response

    def call_empty_state(self, service_name, timeout, checks):
        if checks < 1:
            raise ValueError("--state-checks must be greater than 0")

        deadline = time.monotonic() + timeout
        consecutive_successes = 0
        last_response = None
        last_error = None
        while time.monotonic() < deadline:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            attempt_timeout = min(0.25, max(0.02, remaining / 2.0))
            try:
                last_response = self.call_empty(service_name, attempt_timeout)
                consecutive_successes += 1
                if consecutive_successes >= checks:
                    return last_response
            except Exception as exc:
                consecutive_successes = 0
                last_error = str(exc)
            remaining = deadline - time.monotonic()
            if remaining > 0:
                time.sleep(min(0.1, remaining))

        detail = last_error if last_error else "state check timeout"
        raise RuntimeError(
            f"{service_name} state checks failed: "
            f"{consecutive_successes}/{checks} consecutive succeeded; {detail}"
        )

    def call_set_running(self, service_name, running, timeout):
        client = self._client(SetBool, service_name)
        if not client.wait_for_service(timeout_sec=timeout):
            raise TimeoutError(f"{service_name} service is not ready")

        request = SetBool.Request()
        request.data = bool(running)
        future = client.call_async(request)
        rclpy.spin_until_future_complete(self, future, timeout_sec=timeout)
        if not future.done():
            raise TimeoutError(f"{service_name} call timeout")
        response = future.result()
        if response is None:
            raise RuntimeError(f"{service_name} call failed")
        return response

    def call_set_string(self, service_name, value, timeout):
        client = self._client(SetString, service_name)
        if not client.wait_for_service(timeout_sec=timeout):
            raise TimeoutError(f"{service_name} service is not ready")

        request = SetString.Request()
        request.data = str(value)
        future = client.call_async(request)
        rclpy.spin_until_future_complete(self, future, timeout_sec=timeout)
        if not future.done():
            raise TimeoutError(f"{service_name} call timeout")
        response = future.result()
        if response is None:
            raise RuntimeError(f"{service_name} call failed")
        return response

    def _first_available_service(self, service_type, service_names, timeout):
        deadline = time.monotonic() + timeout
        clients = [
            (service_name, self._client(service_type, service_name))
            for service_name in service_names
        ]
        while time.monotonic() < deadline:
            for service_name, client in clients:
                if client.service_is_ready():
                    return service_name
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            for service_name, client in clients:
                client.wait_for_service(timeout_sec=min(0.05, remaining))
                if client.service_is_ready():
                    return service_name
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
        services = ", ".join(service_names)
        raise TimeoutError(f"none of these services is ready: {services}")

    def call_first_available_set_running(self, service_names, running, timeout):
        service_name = self._first_available_service(SetBool, service_names, timeout)
        return service_name, self.call_set_running(service_name, running, timeout)

    def call_first_available_set_string(self, service_names, value, timeout):
        service_name = self._first_available_service(SetString, service_names, timeout)
        return service_name, self.call_set_string(service_name, value, timeout)

    def wait_for_image(self, topic, timeout):
        timeout = max(0.1, float(timeout))
        deadline = time.monotonic() + timeout
        publisher_deadline = min(deadline, time.monotonic() + 0.2)
        while self.count_publishers(topic) <= 0 and time.monotonic() < publisher_deadline:
            rclpy.spin_once(
                self,
                timeout_sec=min(0.03, max(0.0, publisher_deadline - time.monotonic())),
            )
        if self.count_publishers(topic) <= 0:
            raise RuntimeError(f"camera topic has no publishers: {topic}")

        received = []

        def on_image(message):
            received.append(message)

        subscription = self.create_subscription(
            Image,
            topic,
            on_image,
            qos_profile_sensor_data,
        )
        try:
            while not received and time.monotonic() < deadline:
                rclpy.spin_once(
                    self,
                    timeout_sec=min(0.05, max(0.0, deadline - time.monotonic())),
                )
        finally:
            self.destroy_subscription(subscription)
        if not received:
            raise TimeoutError(f"camera topic produced no image frame: {topic}")
        return received[0]

    def call_api_key_check(self, timeout):
        deadline = time.monotonic() + timeout
        clients = [
            (service_name, self._client(SetApiKey, service_name))
            for service_name in API_KEY_CHECK_SERVICES
        ]
        while time.monotonic() < deadline:
            for service_name, client in clients:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                if not client.service_is_ready():
                    client.wait_for_service(timeout_sec=min(0.25, remaining))
                if not client.service_is_ready():
                    continue

                future = client.call_async(SetApiKey.Request())
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                rclpy.spin_until_future_complete(self, future, timeout_sec=remaining)
                if not future.done():
                    raise TimeoutError(f"{service_name} call timeout")
                response = future.result()
                if response is None:
                    raise RuntimeError(f"{service_name} call failed")
                return service_name, response

        services = ", ".join(API_KEY_CHECK_SERVICES)
        raise TimeoutError(f"API-key check service is not ready: {services}")


def selected_nodes(game):
    if game == "all":
        return [
            ("arm_hand_control", GAME_NODES["arm_hand_control"]),
            ("body_control", GAME_NODES["body_control"]),
            ("face_track", GAME_NODES["face_track"]),
            ("llm_control", GAME_NODES["llm_control"]),
        ]
    return [(game, GAME_NODES[game])]


def log_response(node, service_name, response):
    success = getattr(response, "success", True)
    message = getattr(response, "message", "")
    node.get_logger().info(
        f'{service_name}: success={success}, message="{message}"'
    )


def execute_camera_preview(node, action, timeout):
    if action == "start":
        node.wait_for_image(CAMERA_PREVIEW_TOPIC, min(0.8, timeout))
        topic_service, topic_response = node.call_first_available_set_string(
            CAMERA_TOPIC_SERVICES, CAMERA_PREVIEW_TOPIC, timeout
        )
        log_response(node, topic_service, topic_response)
        if not topic_response.success:
            raise RuntimeError(
                f"{topic_service} returned success=False: {topic_response.message}"
            )
        running_service, running_response = node.call_first_available_set_running(
            CAMERA_RUNNING_SERVICES, True, timeout
        )
        log_response(node, running_service, running_response)
        if not running_response.success:
            raise RuntimeError(
                f"{running_service} returned success=False: {running_response.message}"
            )
        return
    if action == "stop":
        running_service, response = node.call_first_available_set_running(
            CAMERA_RUNNING_SERVICES, False, timeout
        )
        log_response(node, running_service, response)
        if not response.success:
            raise RuntimeError(
                f"{running_service} returned success=False: {response.message}"
            )
        return
    raise ValueError("camera_preview only supports start or stop")


def run_action(node, node_name, namespace, action, timeout, state_checks, run_seconds, gap):
    state_srv = f"{namespace}/init_finish"
    enter_srv = f"{namespace}/enter"
    exit_srv = f"{namespace}/exit"
    exit_to_lcd_srv = f"{namespace}/exit_to_lcd"
    running_srv = f"{namespace}/set_running"
    running_state_srv = f"{namespace}/get_running"
    listen_srv = f"{namespace}/listen_once"

    node.get_logger().info(f"[{node_name}] action={action}")
    if action == "check_api_key":
        if namespace != "/llm_control":
            raise ValueError("check_api_key is only supported by llm_control")
        service_name, response = node.call_api_key_check(timeout)
        success = bool(response.success)
        network = bool(response.network)
        language = str(response.language)
        node.get_logger().info(
            f"{service_name}: success={success}, network={network}, language={language}"
        )
        if not success or not network:
            raise RuntimeError(
                f"{service_name} returned success={success}, network={network}"
            )
    elif action == "running":
        if namespace != "/llm_control":
            raise ValueError("running is only supported by llm_control")
        response = node.call_trigger(running_state_srv, timeout)
        log_response(node, running_state_srv, response)
        return bool(response.success)
    elif action == "listen":
        if namespace != "/llm_control":
            raise ValueError("listen is only supported by llm_control")
        response = node.call_trigger(listen_srv, timeout)
        log_response(node, listen_srv, response)
        if not response.success:
            raise RuntimeError(
                f"{listen_srv} returned success=False: {response.message}"
            )
    elif action == "state":
        if namespace in EMPTY_STATE_NODES:
            response = node.call_empty_state(state_srv, timeout, state_checks)
        else:
            response = node.call_state(state_srv, timeout, state_checks)
        log_response(node, state_srv, response)
    elif action == "enter":
        log_response(node, enter_srv, node.call_trigger(enter_srv, timeout))
    elif action == "start":
        log_response(node, running_srv, node.call_set_running(running_srv, True, timeout))
    elif action == "stop":
        log_response(node, running_srv, node.call_set_running(running_srv, False, timeout))
    elif action == "exit":
        log_response(node, exit_srv, node.call_trigger(exit_srv, timeout))
    elif action == "exit_to_lcd":
        if namespace != "/llm_control":
            raise ValueError("exit_to_lcd is only supported by llm_control")
        log_response(
            node,
            exit_to_lcd_srv,
            node.call_trigger(exit_to_lcd_srv, timeout),
        )
    elif action == "cycle":
        log_response(node, enter_srv, node.call_trigger(enter_srv, timeout))
        time.sleep(gap)
        log_response(node, running_srv, node.call_set_running(running_srv, True, timeout))
        if run_seconds is None:
            node.get_logger().info(
                f"[{node_name}] keep running; call stop or exit manually when needed"
            )
            return
        time.sleep(run_seconds)
        log_response(node, running_srv, node.call_set_running(running_srv, False, timeout))
        time.sleep(gap)
        log_response(node, exit_srv, node.call_trigger(exit_srv, timeout))


def execute_gameplay(node, game, action, timeout, state_checks=2, run_seconds=None, gap=0.05):
    if game == CAMERA_PREVIEW_GAME:
        execute_camera_preview(node, action, timeout)
        return
    if game not in GAME_NODES and game != "all":
        raise ValueError(f"unsupported game: {game}")
    if action not in GAME_ACTIONS:
        raise ValueError(f"unsupported action: {action}")
    if action == "check_api_key" and game not in {"llm", "llm_control"}:
        raise ValueError("check_api_key is only supported by llm_control")
    if action == "exit_to_lcd" and game not in {"llm", "llm_control"}:
        raise ValueError("exit_to_lcd is only supported by llm_control")
    if action == "listen" and game not in {"llm", "llm_control"}:
        raise ValueError("listen is only supported by llm_control")
    if action == "running" and game not in {"llm", "llm_control"}:
        raise ValueError("running is only supported by llm_control")

    failures = []
    action_result = None
    for node_name, namespace in selected_nodes(game):
        try:
            action_result = run_action(
                node,
                node_name,
                namespace,
                action,
                timeout,
                state_checks,
                run_seconds,
                gap,
            )
        except Exception as exc:
            node.get_logger().error(f"[{node_name}] {exc}")
            failures.append(f"{node_name}: {exc}")
            if game != "all" or action != "state":
                break
    if failures:
        raise RuntimeError("; ".join(failures))
    return action_result
