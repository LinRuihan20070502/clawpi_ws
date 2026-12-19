#!/bin/bash
# ---------------------------------------------------------------------------
# ClawPi + YDLidar (X3 Pro / G4 等) 一键安装脚本
#
# 做三件事：
#   1. 编译并安装 YDLidar-SDK（ROS 驱动包的底层依赖，必须装到系统里）
#   2. 把 ydlidar_ros2_driver 拉到 ros2_ws/src 并编译
#   3. 安装 udev 规则，把雷达串口固定成 /dev/lidar
#
# 用法（在 ros2_ws 目录外或内都行，脚本自己会定位）：
#   bash src/peripherals/scripts/setup_ydlidar.sh                # 用默认 SDK 路径
#   YDLIDAR_SDK_PATH=/path/to/YDLidar-SDK bash .../setup_ydlidar.sh
#   SKIP_SDK=1 bash .../setup_ydlidar.sh                        # 已装过 SDK，跳过第 1 步
#   SKIP_DRIVER=1 bash .../setup_ydlidar.sh                     # 已编译过驱动
# ---------------------------------------------------------------------------
set -o pipefail

WS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"   # .../ros2_ws
SRC_DIR="$WS_DIR/src"
DRIVER_DIR="$SRC_DIR/ydlidar_ros2_driver"
DRIVER_REPO="https://github.com/YDLIDAR/ydlidar_ros2_driver.git"

echo "工作空间：$WS_DIR"

# --- 0. 检查 ROS 环境 -------------------------------------------------------
if [ -z "${ROS_DISTRO:-}" ]; then
    # 不写死发行版：Humble / Jazzy ... 都从 /opt/ros/* 里挑一个
    for setup in /opt/ros/*/setup.bash; do
        if [ -f "$setup" ]; then
            # shellcheck disable=SC1090
            source "$setup"
            break
        fi
    done
    if [ -z "${ROS_DISTRO:-}" ]; then
        echo "!! 没找到 ROS 2（/opt/ros/*/setup.bash 都不存在）。" >&2
        echo "   若你用的是官方镜像，ROS 装在 Docker 容器里：先 docker exec 进容器再跑本脚本。" >&2
        exit 1
    fi
fi
echo "ROS 2：$ROS_DISTRO"

# --- 1. 编译安装 YDLidar-SDK ------------------------------------------------
if [ "${SKIP_SDK:-0}" != "1" ]; then
    SDK_PATH="${YDLIDAR_SDK_PATH:-}"
    if [ -z "$SDK_PATH" ]; then
        # 依次尝试几个常见位置
        for cand in "$WS_DIR/../YDLidar-SDK" "$HOME/YDLidar-SDK" \
                    "$HOME/ClawPi_dev_ws/YDLidar-SDK" "/opt/YDLidar-SDK"; do
            if [ -f "$cand/CMakeLists.txt" ]; then SDK_PATH="$cand"; break; fi
        done
    fi
    if [ -z "$SDK_PATH" ] || [ ! -f "$SDK_PATH/CMakeLists.txt" ]; then
        echo "!! 没找到 YDLidar-SDK。请显式指定："
        echo "   YDLIDAR_SDK_PATH=/你的/YDLidar-SDK bash $0"
        echo "   或已装过 SDK 则加 SKIP_SDK=1 跳过本步"
        exit 1
    fi

    echo "==> 编译 YDLidar-SDK：$SDK_PATH"
    mkdir -p "$SDK_PATH/build" && cd "$SDK_PATH/build" || exit 1
    cmake .. -DCMAKE_BUILD_TYPE=Release || exit 1
    make -j"$(nproc)" || exit 1
    sudo make install || exit 1
    sudo ldconfig
    cd "$WS_DIR" || exit 1
    echo "==> SDK 安装完成（/usr/local/lib 下的 libydlidar_sdk）"
else
    echo "==> 跳过 SDK 编译（SKIP_SDK=1）"
fi

# --- 2. 拉取并编译 ydlidar_ros2_driver -------------------------------------
if [ "${SKIP_DRIVER:-0}" != "1" ]; then
    if [ ! -d "$DRIVER_DIR" ]; then
        echo "==> 拉取 ydlidar_ros2_driver"
        cd "$SRC_DIR" || exit 1
        # GitHub 偶发 TLS 中断，重试 3 次
        ok=0
        for i in 1 2 3; do
            if git clone --depth 1 "$DRIVER_REPO" 2>&1; then ok=1; break; fi
            echo "   第 $i 次 clone 失败，3 秒后重试"
            sleep 3
        done
        if [ "$ok" != "1" ]; then
            echo "!! clone 失败。可在别处下载 zip 后解压到 $DRIVER_DIR，"
            echo "   或解压后直接执行：colcon build --symlink-install --packages-select ydlidar_ros2_driver"
            exit 1
        fi
        cd "$WS_DIR" || exit 1
    else
        echo "==> 驱动目录已存在：$DRIVER_DIR"
    fi

    echo "==> 编译 ydlidar_ros2_driver"
    cd "$WS_DIR" || exit 1
    colcon build --symlink-install --packages-select ydlidar_ros2_driver || exit 1
else
    echo "==> 跳过驱动编译（SKIP_DRIVER=1）"
fi

# --- 3. udev 规则 ----------------------------------------------------------
echo "==> 安装 udev 规则"
bash "$WS_DIR/src/peripherals/scripts/create_udev_rules.sh" || exit 1
echo "   重新插拔雷达后执行：ls -l /dev/lidar"
echo "   若 /dev/lidar 没出现，用下面命令查实际 VID/PID，并把新行加到"
echo "   src/peripherals/scripts/lidar.rules："
echo "     udevadm info -a -n /dev/ttyUSB0 | grep -E 'idVendor|idProduct'"

cat <<'TIP'

==================== 验证 ====================
source install/setup.bash
export need_compile=True MACHINE_TYPE=Mecanum DEPTH_CAMERA_TYPE=none
export LIDAR_TYPE=X3PRO HOST=/ MASTER=/

ros2 launch peripherals lidar.launch.py
ros2 topic hz /scan_raw                 # X3 Pro 约 4~8 Hz
ros2 topic echo /scan_raw --once | head -20   # frame_id 应为 lidar_frame
=============================================
TIP
