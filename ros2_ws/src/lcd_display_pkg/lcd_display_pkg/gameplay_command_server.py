from __future__ import annotations

import argparse
import json
import socketserver
import threading
import time

import rclpy

from lcd_display_pkg.gameplay_services import GameplayServiceClient, execute_gameplay


MAX_REQUEST_BYTES = 4096


class GameplayRequestHandler(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        line = self.rfile.readline(MAX_REQUEST_BYTES + 1)
        if not line:
            return
        if len(line) > MAX_REQUEST_BYTES:
            response = {"ok": False, "error": "request is too large"}
        else:
            try:
                payload = json.loads(line.decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("request must be a JSON object")
                response = self.server.dispatch(payload)
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                response = {"ok": False, "error": str(exc)}
        self.wfile.write((json.dumps(response, ensure_ascii=False) + "\n").encode("utf-8"))


class GameplayCommandServer(socketserver.TCPServer):
    allow_reuse_address = True

    def __init__(self, address, node, default_timeout: float) -> None:
        self.node = node
        self.default_timeout = default_timeout
        self.command_lock = threading.Lock()
        super().__init__(address, GameplayRequestHandler)

    def dispatch(self, payload):
        if str(payload.get("command", "")).strip().lower() == "ping":
            return {"ok": True, "command": "ping"}

        game = str(payload.get("game", "")).strip().lower()
        action = str(payload.get("action", "")).strip().lower()
        timeout = max(0.1, min(30.0, float(payload.get("timeout", self.default_timeout))))
        state_checks = max(1, int(payload.get("state_checks", 2)))
        gap = max(0.0, min(1.0, float(payload.get("gap", 0.05))))
        run_seconds_value = payload.get("run_seconds")
        run_seconds = None if run_seconds_value is None else max(0.0, float(run_seconds_value))

        started_at = time.monotonic()
        with self.command_lock:
            try:
                result = execute_gameplay(
                    self.node,
                    game,
                    action,
                    timeout,
                    state_checks=state_checks,
                    run_seconds=run_seconds,
                    gap=gap,
                )
            except Exception as exc:
                return {
                    "ok": False,
                    "game": game,
                    "action": action,
                    "error": str(exc),
                    "elapsed_seconds": round(time.monotonic() - started_at, 4),
                }
        response = {
            "ok": True,
            "game": game,
            "action": action,
            "elapsed_seconds": round(time.monotonic() - started_at, 4),
        }
        if action == "running":
            response["running"] = bool(result)
        return response


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="Persistent TCP bridge for gameplay ROS2 services"
    )
    parser.add_argument("--host", default="127.0.0.1", help="listen address")
    parser.add_argument("--port", type=int, default=8766, help="listen port")
    parser.add_argument("--service-timeout", type=float, default=5.0)
    return parser.parse_known_args(argv)


def main(argv=None):
    args, ros_args = parse_args(argv)
    rclpy.init(args=ros_args)
    node = GameplayServiceClient("gameplay_command_server")
    server = GameplayCommandServer(
        (args.host, args.port),
        node,
        max(0.1, float(args.service_timeout)),
    )
    node.get_logger().info(f"gameplay command server listening on {args.host}:{args.port}")
    try:
        server.serve_forever(poll_interval=0.05)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
