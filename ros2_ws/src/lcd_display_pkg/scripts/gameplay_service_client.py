#!/usr/bin/env python3
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import rclpy


PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from lcd_display_pkg.gameplay_services import (  # noqa: E402
    CAMERA_PREVIEW_GAME,
    GAME_ACTIONS,
    GAME_NODES,
    GameplayServiceClient,
    execute_gameplay,
)


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Call state, enter, set_running and exit services for example gameplay nodes."
    )
    parser.add_argument(
        "game",
        choices=sorted(GAME_NODES.keys()) + [CAMERA_PREVIEW_GAME, "all"],
        help="gameplay node: arm, body, face, llm, camera_preview, or all",
    )
    parser.add_argument(
        "action",
        choices=sorted(GAME_ACTIONS),
        help=(
            "state(init_finish), enter, start(set_running true), "
            "stop(set_running false), exit, exit_to_lcd, cycle, check_api_key, "
            "running, or listen"
        ),
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=2.0,
        help="service wait/call timeout in seconds; state polls until consecutive checks pass",
    )
    parser.add_argument(
        "--state-checks",
        type=int,
        default=2,
        help="number of consecutive init_finish checks required for the state action",
    )
    parser.add_argument(
        "--run-seconds",
        type=float,
        default=None,
        help="running time between start and stop when action is cycle; omit to keep running",
    )
    parser.add_argument(
        "--gap",
        type=float,
        default=0.05,
        help="delay between service calls",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    rclpy.init()
    node = GameplayServiceClient()
    try:
        result = execute_gameplay(
            node,
            args.game,
            args.action,
            args.timeout,
            state_checks=args.state_checks,
            run_seconds=args.run_seconds,
            gap=args.gap,
        )
        if args.action == "running" and not result:
            node.get_logger().info("llm_control is stopped")
            return 3
    except Exception as exc:
        node.get_logger().error(str(exc))
        return 1
    finally:
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
