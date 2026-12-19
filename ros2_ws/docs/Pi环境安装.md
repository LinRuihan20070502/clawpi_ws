# 树莓派环境安装：Ubuntu 24.04 Server + ROS 2 Jazzy（原生，无容器）

> 适用状态：树莓派上**只有 Ubuntu 24.04 Server**——没有 Docker、没有桌面、没有 ROS。
> 本方案直接在树莓派本体上装 `ros-jazzy-ros-base`（轻量、无 GUI），不走官方镜像的 Docker 容器。
> 本文只做**环境安装 + 事实确认**；代码移植/运行在下一步再谈。
>
> 相关文档：[Lidar.md](Lidar.md)（X3 Pro 适配结论）、[真机验证命令.md](真机验证命令.md)（环境好了之后的实车验证清单）、
> [ClawPi_裁剪工作区说明.md](ClawPi_裁剪工作区说明.md)（裁剪后的工作区）。

---

## 0. 结论先看

| 问题 | 结论 |
|---|---|
| Ubuntu 24.04 用哪个 ROS 2 | **ROS 2 Jazzy Jalisco**。Jazzy 的 apt 包只针对 Ubuntu Noble（24.04）；Humble 只有 22.04 的包。 |
| Jazzy 还维护吗 | 是，LTS，支持到 **2029-05**。Lyrical Luth（2026-05）对应 26.04；Kilted 已于 2026-11-30 EOL。 |
| 原生 ros-base 可行吗 | 可行，且是官方推荐的最小安装方式（`ros-jazzy-ros-base`，无 GUI）。 |
| 后面工程要的包 Jazzy 有吗 | 已核对 `packages.ros.org` 的 noble/arm64 包表：robot-localization、slam-toolbox、navigation2、nav2-bringup、laser-filters、usb-cam、rosbridge-server、web-video-server、robot-state-publisher、xacro、joint-state-publisher、joy、teleop-twist-joy、tf2-tools、rmw-cyclonedds-cpp、camera-ros **都有**。 |
| 有什么坑 | ① `imu_calib` / `imu_complementary_filter`（`peripherals/launch/imu_filter.launch.py` 用到）**不在** Jazzy 官方 apt 里，以后要单独处理；② `ydlidar_ros2_driver` 和 `YDLidar-SDK` 本来就只能源码编译；③ 工作区代码是在 **22.04 + Humble** 上验证的，24.04 + Jazzy 上要重编/适配，现在不碰。 |
| 桌面/RViz/VNC | 不装。可视化在笔记本上做（镜像/DDS 或 rosbridge），或以后需要时再装 `ros-jazzy-rviz2`。 |

---

## 1. 事实确认（只读，先跑，输出留档）

这一步不改系统，只收集“装之前/装之后”的基线。先装一下 `usbutils`（提供 `lsusb`）：`sudo apt install -y usbutils`。

```bash
mkdir -p ~/pi-facts
{
  echo "===== 1. 板型 / 架构 ====="
  tr -d '\0' < /proc/device-tree/model; echo
  uname -a
  dpkg --print-architecture

  echo; echo "===== 2. 系统版本 ====="
  grep -E '^(PRETTY_NAME|VERSION_ID|VERSION_CODENAME|UBUNTU_CODENAME)=' /etc/os-release

  echo; echo "===== 3. 资源 ====="
  free -h; df -h /; nproc

  echo; echo "===== 4. Python ====="
  python3 --version

  echo; echo "===== 5. apt 源 ====="
  grep -rhE '^(Types|URIs|Suites|Components):' \
    /etc/apt/sources.list.d/*.sources /etc/apt/sources.list 2>/dev/null

  echo; echo "===== 6. 是否已有 ROS / Docker ====="
  command -v ros2 || echo "no ros2"
  ls /opt/ros 2>/dev/null || echo "no /opt/ros"
  command -v docker || echo "no docker"

  echo; echo "===== 7. 网络 / 时间 ====="
  getent hosts packages.ros.org || echo "DNS fail: packages.ros.org"
  timedatectl | sed -n '1,5p'

  echo; echo "===== 8. 用户 / 权限 ====="
  id
  sudo -v && echo "sudo OK"

  echo; echo "===== 9. USB 与串口（雷达 + 主控板） ====="
  ls -l /dev/ttyUSB* /dev/ttyACM* 2>/dev/null || echo "no ttyUSB/ttyACM"
  lsusb 2>/dev/null || echo "no lsusb"

  echo; echo "===== 10. 其他外设节点 ====="
  ls -l /dev/i2c-* /dev/video* /dev/input/js* 2>/dev/null || echo "no i2c/video/js"

  echo; echo "===== 11. 启动配置 ====="
  grep -vE '^\s*(#|$)' /boot/firmware/config.txt 2>/dev/null
  echo "--- cmdline ---"
  cat /boot/firmware/cmdline.txt 2>/dev/null

  echo; echo "===== 12. 温度 / 降频 ====="
  cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null
  if command -v vcgencmd >/dev/null; then vcgencmd get_throttled; else echo "no vcgencmd"; fi
} 2>&1 | tee ~/pi-facts/facts_$(date +%F).txt
```

### 1.1 期望值与处理

| 项目 | 期望 | 不符时 |
|---|---|---|
| 板型 | `Raspberry Pi 5 ...`（以实际为准） | 记录即可 |
| 架构 | `aarch64` 且 `dpkg --print-architecture` = `arm64` | 若是 32 位系统（armhf），ROS 2 装不了，需要刷 64 位 24.04 |
| 系统 | `24.04.x`，`noble` | — |
| 资源 | 内存 ≥ 4 GB；`/` 剩余 ≥ 5 GB（装 ROS + 后续编译） | 清磁盘或扩容 |
| Python | 3.12（Jazzy 用 3.12） | 记录 |
| apt 源 | `Suites` 含 `noble-updates noble-backports`，`Components` 含 `universe` | 见第 2 步修正 |
| 网络/时间 | `packages.ros.org` 能解析；时间已同步（TLS 校验证书依赖时间） | 修 DNS/`sudo timedatectl set-ntp true` |
| ROS/Docker | 现在应为 `no ros2` / `no /opt/ros` / `no docker` | 若已有 ROS 先看清是哪个发行版 |
| 用户 | 在 `dialout` 组（没有的话第 6 步加，重登录生效） | `sudo usermod -aG dialout $USER` |
| `/dev/i2c-1` | 存在（QMI8658 走 I2C bus 1；缺了节点会回退到板载 IMU） | 以后在 `/boot/firmware/config.txt` 加 `dtparam=i2c_arm=on` 后重启 |
| USB 雷达 | `lsusb` 出现 CP210x（10c4）/ CH340（1a86:7523）/ PL2303（067b） | 查线、供电、Type-C 是否带数据 |
| 主控板 | `lsusb` 出现 `1a86:55d4`，`/dev/ttyACM0` 存在 | 查 USB 线；这是 `/dev/rrc` 的硬件 |
| 电源 | `get_throttled` 应为 `0x0` | 换 5V/5A 电源线 |

> 注意：`/dev/lidar`、`/dev/rrc` **现在没有是正常的**，等 udev 规则和驱动装好之后才会有。
> 主控板的 `1a86:55d4` 和雷达的 `1a86:7523` 都是 CH 系列但 PID 不同，后面配 udev 时要区分开。

### 1.2 实测结果（2026-12-19，kevin-raspberry-pi-5）

| 项目 | 实测 | 影响 |
|---|---|---|
| 板型/架构 | Raspberry Pi 5 Model B Rev 1.1，aarch64，`arm64` | ✅ ROS 2 可直接装 |
| 系统 | Ubuntu 24.04.5 LTS，noble，kernel 6.8.0-1064-raspi | ✅ Jazzy |
| Python | 3.12.3 | ✅ Jazzy 用的就是 3.12 |
| CPU / 磁盘 | 4 核，`/` 58G 用了 2.6G，余 54G | ✅ |
| **内存** | **1.9 GiB，swap 0 B** | ⚠️ 这是 2GB 版 Pi 5。装/编之前**先加 2G swap**；以后 `colcon build` 用低并发（`--parallel-workers 2` 或 1），别在 Pi 上开 RViz |
| apt 源 | `Suites: noble noble-updates noble-backports`，含 `universe`（两条重复 stanza） | ✅ 不用改；若 apt 报 "configured multiple times" 警告，删掉重复的那个 .sources 即可 |
| ROS / Docker | 都没有 | ✅ 符合预期，原生安装 |
| 网络 / 时间 | 时间已同步；`packages.ros.org` 解析到 IPv6 | 装之前可先 `curl -sI http://packages.ros.org/ros2/ubuntu/dists/noble/Release \| head -1` 确认连通；不行就加 `-4` 或配 IPv4 优先 |
| 用户组 | kevin 不在 `dialout` | ⚠️ 需 `sudo usermod -aG dialout $USER` 并**重新 SSH 登录**，否则打不开 `/dev/ttyUSB0` |
| 雷达 | `/dev/ttyUSB0`，`lsusb` = `10c4:ea60 Silicon Labs CP210x` | ✅ 正好命中 `lidar.rules` 的 CP210x 规则（→ `/dev/lidar`） |
| 主控板 | **没有 `1a86:55d4`，也没有 `/dev/ttyACM0`** | ⚠️ 这次采集时主控板未被识别，后面跑底盘前要检查那根 USB 线/供电。另一个 `303a:4001 CH32V307 USB Display` 是什么设备待确认（像是屏幕） |
| I2C | `/dev/i2c-1` 存在 | ✅ QMI8658 可用 |
| 摄像头 | `/dev/video0`、`/dev/video1`（另有 video19–37 的 Pi 编解码节点） | ✅ 以后 `usb_cam` 用视频节点 |
| 手柄 | 无 `/dev/input/js*` | 现在没有手柄，正常 |
| 启动配置 | `dtparam=i2c_arm=on`、`dtparam=spi=on`、`enable_uart=1`、`camera_auto_detect=1` | ✅ 不用改 |
| 温度 / 降频 | 43 °C；`vcgencmd` 报 `/dev/vcio` 不存在 | 温度正常；`vcgencmd` 不可用不影响安装，以后看 `get_throttled` 时再处理 `/dev/vcio` |

---

## 2. 系统准备

本机实测只有 **1.9 GiB 内存、无 swap**，先加 2G swap，再装东西：

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

然后：

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl ca-certificates locales software-properties-common usbutils

# 中文环境里也建议设成 UTF-8
sudo locale-gen en_US en_US.UTF-8
sudo update-locale LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8
export LANG=en_US.UTF-8
locale

# 启用 universe
sudo add-apt-repository universe -y
```

Ubuntu 24.04 的坑（官方安装文档明确警告）：如果 apt 源只有 `noble` 基础套件，装 `ros-dev-tools` 会依赖冲突。先检查：

```bash
grep -n '^Suites' /etc/apt/sources.list.d/ubuntu.sources
```

若缺 `noble-updates` / `noble-backports`，改成：

```bash
sudo sed -i 's/^Suites:.*/Suites: noble noble-updates noble-backports/' /etc/apt/sources.list.d/ubuntu.sources
sudo apt clean && sudo apt update && sudo apt full-upgrade -y
```

---

## 3. 添加 ROS 2 软件源（官方流程）

```bash
sudo apt update && sudo apt install -y curl

export ROS_APT_SOURCE_VERSION=$(curl -fsSL -o /dev/null -w '%{url_effective}' \
  https://github.com/ros-infrastructure/ros-apt-source/releases/latest | awk -F/ '{print $NF}')
echo "ROS_APT_SOURCE_VERSION=$ROS_APT_SOURCE_VERSION"

curl -L -o /tmp/ros2-apt-source.deb \
  "https://github.com/ros-infrastructure/ros-apt-source/releases/download/${ROS_APT_SOURCE_VERSION}/ros2-apt-source_${ROS_APT_SOURCE_VERSION}.$(. /etc/os-release && echo ${UBUNTU_CODENAME:-${VERSION_CODENAME}})_all.deb"

sudo dpkg -i /tmp/ros2-apt-source.deb
sudo apt update
```

确认源已生效：

```bash
apt-cache policy ros-jazzy-ros-base | head -5
# 应看到 Candidate: 3.6.x-1noble... 之类的 Jazzy 版本
```

### 3.1 如果 GitHub 连不上（备选：TUNA 镜像手动配源）

本机之前访问 GitHub 出现过 `GnuTLS recv error -110` 超时，树莓派上也可能会。可以先用 curl 重试几次；仍不行就手动写源（key 仍需从 GitHub 取，取不到时从能上网的机器拷贝 `ros.key` 过来）：

```bash
sudo curl -sSL https://raw.githubusercontent.com/ros/rosdistro/master/ros.key \
  -o /usr/share/keyrings/ros-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/ros-archive-keyring.gpg] \
https://mirrors.tuna.tsinghua.edu.cn/ros2/ubuntu noble main" \
  | sudo tee /etc/apt/sources.list.d/ros2.list >/dev/null
sudo apt update
```

（USTC 镜像：`https://mirrors.ustc.edu.cn/ros2/ubuntu`；官方源：`http://packages.ros.org/ros2/ubuntu`。）

---

## 4. 安装 ROS 2 base（含开发工具）

```bash
sudo apt install -y ros-dev-tools
sudo apt install -y ros-jazzy-ros-base
```

- `ros-jazzy-ros-base`：rclcpp/rclpy + 常用 CLI + `ros2` 命令，无 RViz/rqt。
- `ros-dev-tools`：colcon、rosdep、vcstool、build-essential、cmake 等，后面编译 ydlidar 驱动、SDK 要用。

---

## 5. 验证安装

```bash
source /opt/ros/jazzy/setup.bash

ros2 --help | head -3
ros2 pkg prefix rclpy
python3 -c "import rclpy; print(rclpy.__file__)"
colcon --help | head -2
```

通信用两个 SSH 窗口测一下（验证 DDS 能跑）：

```bash
# 窗口 A
source /opt/ros/jazzy/setup.bash
ros2 run demo_nodes_cpp talker

# 窗口 B
source /opt/ros/jazzy/setup.bash
ros2 run demo_nodes_py listener
# 应持续打印 "I heard: [Hello World: ...]"
```

把环境写进 `.bashrc`：

```bash
grep -q '/opt/ros/jazzy/setup.bash' ~/.bashrc \
  || echo 'source /opt/ros/jazzy/setup.bash' >> ~/.bashrc
```

---

## 6. 现在可顺手做的系统层准备（可选）

这些是后面跑工程会用到的**系统级**依赖，与主机 22.04 上的清单对应，现在装不影响“暂不移植代码”：

```bash
# 串口 / I2C / 摄像头 / 手柄
sudo usermod -aG dialout $USER          # 重新登录后生效
sudo apt install -y python3-serial python3-smbus2 python3-numpy python3-yaml python3-opencv joystick
```

- `python3-serial`：pyserial，主控板串口、外部脚本要用。
- `python3-smbus2`：QMI8658 的 I2C 读写。
- `python3-opencv`：摄像头/视觉相关脚本。
- `joystick`：`jstest` 调试手柄（没有手柄可跳过）。
- 如果某个包名找不到（例如 `python3-smbus2` 不在源里），先跳过，后面用 pip/源码处理。

---

## 7. 后面才装：Jazzy 版 ROS 包清单（先不动）

等确定移植方案后再装，省得现在下大包。已核对 Jazzy noble/arm64 都有：

```bash
sudo apt install -y \
  ros-jazzy-robot-localization \
  ros-jazzy-slam-toolbox \
  ros-jazzy-navigation2 \
  ros-jazzy-nav2-bringup \
  ros-jazzy-laser-filters \
  ros-jazzy-usb-cam \
  ros-jazzy-rosbridge-server \
  ros-jazzy-web-video-server \
  ros-jazzy-robot-state-publisher \
  ros-jazzy-xacro \
  ros-jazzy-joint-state-publisher \
  ros-jazzy-joy \
  ros-jazzy-teleop-twist-joy \
  ros-jazzy-tf2-tools \
  ros-jazzy-rmw-cyclonedds-cpp
```

**已知缺口**：`imu_calib`、`imu_complementary_filter`（`peripherals/launch/imu_filter.launch.py` 用到）在 Jazzy 官方 apt 仓库里没有对应包；以后要么源码编译，要么绕开 IMU 滤波这条链。`ydlidar_ros2_driver` 与 `YDLidar-SDK` 仍需源码编译（见 [Lidar.md](Lidar.md) §8）。

---

## 8. 完成后应得到的事实清单

做完第 5 步，下面这些应能回答：

1. 板型/内存/架构：______（应为 Pi 5 / ≥4 GB / arm64）。
2. `/opt/ros/jazzy` 存在，`ros2` 可用，talker/listener 通。
3. `Suites` 行已含 `noble-updates noble-backports`。
4. `lsusb` 里雷达的 VID:PID 是 ______（CP210x / CH340 / PL2303 之一），主控板是 `1a86:55d4`。
5. `/dev/i2c-1` 是否存在。
6. `get_throttled` = ______（0x0 为正常）。
7. `/boot/firmware/config.txt` 里的 `dtparam`/`dtoverlay` 行（用于以后判断 I2C/摄像头/UART 是否启用）。

把 `~/pi-facts/facts_日期.txt` 贴出来或发给我，就可以据此写 Jazzy 下的移植/编译计划（到那时再动代码）。

---

## 9. 参考

- ROS 2 Jazzy 官方安装（Ubuntu Noble）：<https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html>
- ROS 2 支持平台与发行版状态（REP 2000）：<https://www.ros.org/reps/rep-2000.html>
- 官方 ClawPi wiki：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
- Jazzy arm64 包表（已核对）：`http://packages.ros.org/ros2/ubuntu/dists/noble/main/binary-arm64/Packages.gz`
