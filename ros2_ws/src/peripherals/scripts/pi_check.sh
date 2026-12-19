#!/bin/bash
# ---------------------------------------------------------------------------
# ClawPi + YDLidar X3 Pro 只读体检脚本（不修改任何系统文件）
#
# 用法：
#   source ~/ros2_ws/install/setup.bash      # 先让 ROS 环境可见（若适用）
#   bash src/peripherals/scripts/pi_check.sh
#
# 注意：若你的 ROS 装在 Docker 容器里（官方镜像），请在容器内跑一次，
#       因为容器内能不能看到 /dev/lidar 才是真正决定驱动能否打开的因素。
# ---------------------------------------------------------------------------
ok()   { printf '  [OK]  %s\n' "$*"; }
warn() { printf '  [!!]  %s\n' "$*"; }
note() { printf '  [..]  %s\n' "$*"; }

echo "===== 1. 系统 / 硬件 ====="
if [ -r /proc/device-tree/model ]; then
    tr -d '\0' < /proc/device-tree/model; echo
fi
echo "  arch: $(uname -m)"
head -2 /etc/os-release 2>/dev/null | sed 's/^/  /'
if [ -f /.dockerenv ]; then
    note "当前 shell 在 Docker 容器内"
fi
echo

echo "===== 2. ROS 环境 ====="
if [ -n "${ROS_DISTRO:-}" ]; then
    ok "ROS_DISTRO=$ROS_DISTRO"
else
    warn "ROS_DISTRO 为空（还没 source /opt/ros/*/setup.bash）"
    if [ -d /opt/ros ]; then
        note "宿主机上有：$(ls /opt/ros | tr '\n' ' ')"
    fi
fi
echo

echo "===== 3. 容器情况（官方镜像） ====="
if command -v docker >/dev/null 2>&1; then
    if docker ps --format '  {{.Names}}  {{.Image}}  {{.Status}}' 2>/dev/null; then :; else
        warn "docker ps 失败（权限？）"
    fi
    if [ ! -f /.dockerenv ] && [ -z "${ROS_DISTRO:-}" ] && docker ps -q 2>/dev/null | grep -q .; then
        note "你在宿主机，ROS 在容器里：ros2 命令需要 docker exec 进容器执行"
    fi
else
    note "宿主机没有 docker"
fi
echo

echo "===== 4. 串口设备 VID/PID ====="
found=0
for d in /dev/ttyUSB* /dev/ttyACM*; do
    [ -e "$d" ] || continue
    found=1
    vline=$(udevadm info -a -n "$d" 2>/dev/null | grep -m1 'idVendor')
    pline=$(udevadm info -a -n "$d" 2>/dev/null | grep -m1 'idProduct')
    vid=$(printf '%s' "$vline" | sed -n 's/.*idVendor}=="\([^"]*\)".*/\1/p')
    pid=$(printf '%s' "$pline" | sed -n 's/.*idProduct}=="\([^"]*\)".*/\1/p')
    echo "  $d  VID:PID = ${vid:-?}:${pid:-?}"
done
[ "$found" = 0 ] && warn "没有任何 /dev/ttyUSB* 或 /dev/ttyACM*"
if command -v lsusb >/dev/null 2>&1; then
    lsusb 2>/dev/null | grep -Ei '10c4|1a86|067b|cp210|ch340|pl2303' | sed 's/^/  /'
fi
echo

echo "===== 5. 符号链接 ====="
if [ -e /dev/lidar ]; then ok "/dev/lidar -> $(readlink -f /dev/lidar)"; else warn "/dev/lidar 不存在"; fi
if [ -e /dev/rrc ];   then ok "/dev/rrc   -> $(readlink -f /dev/rrc)";   else warn "/dev/rrc 不存在（主控板 99-ttyACM0 规则没装？）"; fi
echo

echo "===== 6. udev 规则 ====="
if grep -rl 'SYMLINK+="lidar"' /etc/udev/rules.d/ >/dev/null 2>&1; then
    ok "lidar 规则：$(grep -rl 'SYMLINK+="lidar"' /etc/udev/rules.d/ | tr '\n' ' ')"
else
    warn "没有安装 lidar 规则（sudo bash src/peripherals/scripts/create_udev_rules.sh）"
fi
if grep -rlE 'SYMLINK\+="(rrc|ttyACM0)"' /etc/udev/rules.d/ >/dev/null 2>&1; then
    ok "主控板规则已装"
else
    warn "没有主控板 /dev/rrc 规则"
fi
echo

echo "===== 7. 串口权限 ====="
id -nG | grep -qw dialout && ok "当前用户在 dialout 组" || warn "当前用户不在 dialout 组"
[ -e /dev/lidar ] && note "/dev/lidar 权限：$(stat -c '%A %U:%G' /dev/lidar)"
echo

echo "===== 8. YDLidar-SDK ====="
if ls /usr/local/lib/libydlidar_sdk* >/dev/null 2>&1; then
    ok "SDK 已安装：$(ls /usr/local/lib/libydlidar_sdk* | head -1)"
else
    warn "SDK 未安装到 /usr/local/lib（setup_ydlidar.sh 第 1 步）"
fi
echo

echo "===== 9. ROS 包 ====="
if [ -n "${ROS_DISTRO:-}" ]; then
    if ros2 pkg prefix ydlidar_ros2_driver >/dev/null 2>&1; then
        ok "ydlidar_ros2_driver 可见"
    else
        warn "ydlidar_ros2_driver 不可见（未安装/未 source）"
    fi
    if ros2 pkg prefix peripherals >/dev/null 2>&1; then
        ok "peripherals 可见"
        p="$(ros2 pkg prefix peripherals)/share/peripherals/launch/lidar.launch.py"
        if grep -q LIDAR_REGISTRY "$p" 2>/dev/null; then
            ok "lidar.launch.py 是适配版（含 LIDAR_REGISTRY）"
        else
            warn "lidar.launch.py 还是原版（没有 LIDAR_REGISTRY）：代码没同步或没重编"
        fi
        if [ -f "$(ros2 pkg prefix peripherals)/share/peripherals/launch/include/ydlidar_x3pro.launch.py" ]; then
            ok "ydlidar_x3pro.launch.py 已安装"
        else
            warn "ydlidar_x3pro.launch.py 未安装"
        fi
    else
        warn "peripherals 不可见"
    fi
else
    warn "未 source ROS 2，跳过包检查"
fi
echo

echo "===== 10. ClawPi 环境变量 ====="
for v in need_compile MACHINE_TYPE DEPTH_CAMERA_TYPE LIDAR_TYPE HOST MASTER; do
    if [ -n "${!v:-}" ]; then
        echo "  $v=${!v}"
    else
        warn "$v 未导出"
    fi
done
echo

echo "===== 11. 功耗 / 温度（仅树莓派） ====="
if command -v vcgencmd >/dev/null 2>&1; then
    echo "  throttled: $(vcgencmd get_throttled)   # 0x0 正常；bit0=当前欠压，bit16=曾欠压"
    echo "  temp:      $(vcgencmd measure_temp)"
else
    note "vcgencmd 不可用"
fi
echo
echo "体检结束。把上面输出整段贴回来即可判断下一步。"
