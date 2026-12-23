# 树莓派环境：Ubuntu 24.04 Server + ROS 2 Jazzy（原生，无容器）

> 适用状态：树莓派上**只有 Ubuntu 24.04 Server**（无桌面、无 Docker、无 ROS 预装）。
> 本方案直接在树莓派本体上安装 `ros-jazzy-ros-base`，不沿用官方镜像的 Docker 容器，以减少容器开销。
> 本文负责**环境安装与事实确认**；工作区部署、Jazzy 下代码移植和真机底盘/SLAM 验证见
> [workspace_description.md](workspace_description.md)、[host_docker_and_build.md](host_docker_and_build.md)、[feat_lidar.md](feat_lidar.md)。
>
> 当前状态：`ros-jazzy-ros-base` 已安装，ROS 2 冒烟测试（CLI 与 `pi_smoke_test.py`）已完成；**工作区和工程运行依赖尚未部署/移植。**

---

## 0. 结论先看

| 问题 | 结论 |
| --- | --- |
| Ubuntu 24.04 用哪个 ROS 2 | **ROS 2 Jazzy Jalisco**。Jazzy 的 apt 包面向 Ubuntu Noble（24.04）；Humble 的二进制包只面向 22.04。 |
| Jazzy 的支持期 | LTS，支持到 **2029-05**。Lyrical Luth（2026-05）对应 Ubuntu 26.04；Kilted Kaiju 已于 2026-11-30 EOL。 |
| 原生 `ros-base` 可行吗 | 可行，且是官方推荐的最小安装方式（`ros-jazzy-ros-base`，无 GUI、无 RViz）。 |
| 24.04 Server 是官方支持配置吗 | **不是**。官方只交付预装 SD 镜像，软件跑在镜像内的 Docker 容器里；官方文档没有 Ubuntu 24.04 Server 的安装或验证记录，仓库中也没有对应 Dockerfile/公开镜像。 |
| 后续工程依赖 Jazzy 有吗 | 已核对 `packages.ros.org` noble/arm64 主仓库：`robot-localization`、`slam-toolbox`、`navigation2`、`nav2-bringup`、`nav2-map-server`、`nav2-common`、`laser-filters`、`usb-cam`、`rosbridge-server`、`web-video-server`、`robot-state-publisher`、`xacro`、`joint-state-publisher`、`joy`、`teleop-twist-joy`、`tf2-tools`、`rmw-cyclonedds-cpp`、`imu-complementary-filter` **都有**。 |
| 已知缺口 | ① **`imu_calib` 不在** Jazzy apt 主仓库（`controller.launch.py` 的 IMU 滤波链需要它；`imu_complementary_filter` 可以 apt 安装）；② **`rf2o_laser_odometry` 不在** Jazzy apt 主仓库；③ `ydlidar_ros2_driver` 与 `YDLidar-SDK` 本来就要源码编译；④ 工作区代码是在 22.04 + Humble 上验证的，Jazzy 下需重编/适配；⑤ LCD 服务单独部署，本车已完成。 |
| 桌面 / RViz / VNC | 当前不装。可在安装后按需加 `ros-jazzy-rviz2`（有桌面/VNC 时），可视化也可以在兼容的主机上做。 |

---

## 1. 官方支持、路线选择与 Jazzy 选型

### 1.1 官方交付方式（先对齐事实）

【官方文档】ClawPi 整机软件都在 Docker 容器中：

- 容器开机自启，桌面有“Docker 终端”等图标；宿主用户 `pi` / `raspberrypi`，容器用户 `ubuntu`，工作区 `/home/ubuntu/ros2_ws`；
- 官方只提供 SD 卡整机镜像（附录中的 Google Drive “ClawPi Resources” + 烧录工具），没有“从零安装系统”的章节；
- 桌面自带 **Robot System Configuration Tool**（切换摄像头、雷达、车型配置等）、2D SLAM 建图/导航与舵机调试工具；
- 远程方式：连机器人热点（SSID 以 `HW` 开头，密码 `hiwonder`）→ VNC 连 `192.168.149.1`；
- 进入容器：`docker ps -a` 查容器 ID 后 `docker exec -it -u ubuntu -w /home/ubuntu <id> /bin/bash`；
- 官方文档**没有**写宿主 Ubuntu 版本，也没有写 ROS 2 发行版。

【源码】仓库中没有 `Dockerfile`、没有 compose、没有镜像地址；官方容器镜像只存在于随车 SD 卡中，因此无法在全新系统上直接“重新拉取官方镜像”。调研时官方 `main` 分支最后提交为 2026-08-27，没有 24.04 相关 CI。

### 1.2 换成 24.04 Server 会失去什么

1. **没有桌面**：官方流程依赖 VNC 桌面、桌面配置工具/建图工具和 LCD 显示服务；
2. **没有热点/网络脚本**：`hiwonder-toolbox`、AP 模式（192.168.149.1）都是镜像自带的；
3. **没有 Docker 自启与容器**：容器镜像没有公开；
4. **没有设备初始化配置**：串口权限、UART、I2C/SPI、摄像头、udev 规则、LCD 显示服务/蜂鸣器/电池 ADC 等都要自己补；
5. **ROS 版本要重选**：24.04 对应 Jazzy；源码按哪版开发官方未说明，C++ 包和厂商预编译库都需要在目标机重编。

> **LCD 实测**　原厂镜像中的服务运行于 Debian 宿主机，ROS 客户端在 host 网络容器内。本车已在 Ubuntu 独立部署服务，详见下方实测记录。

### 1.3 三条路线（供参考）

| 路线 | 做法 | 官方支持 | 工作量 | 说明 |
| --- | --- | --- | --- | --- |
| **A. 官方镜像** | 刷官方 SD 镜像，一切照官方文档 | ✅ | 最低 | 若只想先把雷达/建图跑起来，仍是最省事的验证路径 |
| **B. 24.04 宿主 + 22.04/Humble 容器** | 宿主装 24.04 Server + Docker，把官方容器 `docker save` 出来导入，或自建 22.04/Humble 镜像 | ⚠️ 宿主非官方 | 中 | 想要“新系统 + 无桌面”时较稳，官方工作区不用改 |
| **C. 24.04 原生 + Jazzy** | 在本体装 Jazzy 后全源码重编 | ❌（官方未验证） | 最高 | **当前项目选择的路线**；适合长期改代码，但需要自己填 Jazzy 移植的坑 |

当前已经选择路线 C（原生 `ros-jazzy-ros-base`）。官方镜像/Docker 的具体用法见 [host_docker_and_build.md](host_docker_and_build.md)。

---

## 2. 事实确认（只读，先采集再动手）

这一步只收集“装之前 / 装之后”的基线，不改系统。先安装 `usbutils`（提供 `lsusb`）：

```bash
sudo apt install -y usbutils
```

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

### 2.1 期望值

| 项目 | 期望 | 不符时 |
| --- | --- | --- |
| 板型 | `Raspberry Pi 5 ...`（以实际为准） | 记录即可 |
| 架构 | `aarch64`，`dpkg --print-architecture` = `arm64` | 若是 32 位 `armhf`，ROS 2 无法安装，需要重刷 64 位 24.04 |
| 系统 | `24.04.x`，`noble` | — |
| 资源 | 内存 ≥ 4 GB 更稳；`/` 剩余 ≥ 5 GB | 2GB 版必须加 swap，编译降并发 |
| Python | 3.12（Jazzy 使用 3.12） | 记录 |
| apt 源 | `Suites` 含 `noble-updates noble-backports`，`Components` 含 `universe` | 见第 3 节修正 |
| 网络/时间 | `packages.ros.org` 能解析；时间已同步（TLS 依赖时间） | 修 DNS / `sudo timedatectl set-ntp true` |
| ROS/Docker | 安装前应为 `no ros2` / `no /opt/ros` / `no docker` | 若已有 ROS，先确认发行版 |
| 用户 | 在 `dialout` 组 | `sudo usermod -aG dialout $USER`，重新登录 |
| `/dev/i2c-1` | 存在（QMI8658 走 I2C bus 1） | 在 `/boot/firmware/config.txt` 加 `dtparam=i2c_arm=on` 后重启 |
| USB 雷达 | `lsusb` 出现 CP210x（`10c4:ea60`）/ CH340（`1a86:7523`）/ PL2303（`067b:2303`） | 查线、供电、Type-C 是否带数据 |
| 主控板 | 本车使用 /dev/ttyAMA0，原厂 /dev/rrc 是其别名 | 先核对串口映射、控制台和占用情况，不以 USB 转串口是否枚举为判据 |
| 电源 | `get_throttled` 应为 `0x0` | 换 5V/5A 电源线 |

> `/dev/lidar`、`/dev/rrc` 在环境安装阶段还没有是正常的，等 udev 规则和驱动安装后才会出现。
> 主控板（`1a86:55d4`）和雷达桥接芯片（如 CH340 `1a86:7523`）同属 CH 系列但 PID 不同，配置 udev 时要区分。

### 2.2 实测基线（2026-12-19，kevin-raspberry-pi-5）

| 项目 | 实测 | 影响 |
| --- | --- | --- |
| 板型/架构 | Raspberry Pi 5 Model B Rev 1.1，aarch64，`arm64` | ✅ ROS 2 可装 |
| 系统 | Ubuntu 24.04.5 LTS，noble，kernel 6.8.0-1064-raspi | ✅ 对应 Jazzy |
| Python | 3.12.3 | ✅ Jazzy 使用 3.12 |
| CPU / 磁盘 | 4 核，`/` 58G 用了 2.6G，余 54G | ✅ |
| **内存** | **1.9 GiB，swap 0 B** | ⚠️ 2GB 版 Pi 5。装/编之前**先加 2G swap**；`colcon build` 用低并发（`--parallel-workers 2`，必要时 1）；不要在 Pi 上开 RViz |
| apt 源 | `Suites: noble noble-updates noble-backports`，含 `universe`（两条重复 stanza） | ✅ 不用改；若 apt 报 “configured multiple times”，删掉重复的 `.sources` |
| ROS / Docker | 都没有 | ✅ 符合原生安装预期 |
| 网络/时间 | 时间已同步；`packages.ros.org` 解析到 IPv6 | 装之前可 `curl -sI http://packages.ros.org/ros2/ubuntu/dists/noble/Release \| head -1` 确认；不通时加 `-4` 或改用镜像 |
| 用户组 | kevin 不在 `dialout` | ⚠️ `sudo usermod -aG dialout $USER` 并**重新登录 SSH**，否则打不开 `/dev/ttyUSB0` |
| 雷达 | `/dev/ttyUSB0`，`lsusb` = `10c4:ea60 Silicon Labs CP210x UART Bridge` | ✅ 命中 `lidar.rules` 的 CP210x 规则（→ `/dev/lidar`） |
| 主控板 | 当日未见 1a86:55d4 或 /dev/ttyACM0 | 后续已通过 UART 验证底盘，303a:4001 已确认为 LCD |
| I2C | `/dev/i2c-1` 存在 | ✅ QMI8658 可用 |
| 摄像头 | `/dev/video0`、`/dev/video1`（另有 video19–37 的 Pi 编解码节点） | ✅ 后续 `usb_cam` 使用 |
| 手柄 | 无 `/dev/input/js*` | 当前无手柄，正常 |
| 启动配置 | `dtparam=i2c_arm=on`、`dtparam=spi=on`、`enable_uart=1`、`camera_auto_detect=1` | ✅ 不用改 |
| 温度/降频 | 43 °C；`vcgencmd` 报 `/dev/vcio` 不存在 | 温度正常；`vcgencmd` 不可用不影响安装，后续可改用 sysfs 读取 |

---

<a id="clawpi-test"></a>
### 2.3 实车补测（2026-12-22）

- Ubuntu 24.04.5 ARM64，ROS 2 Jazzy ros-base。LCD 的 systemd 单元为 clawpi-lcd，已设置开机启动，待重启复核。可用 systemctl is-active clawpi-lcd 及 python3 /opt/clawpi-lcd/client.py ping 检查。方向 3，320×170，RGB565，单帧 108805 字节。彩色图、中文时钟和摄像头直显已通过，直显未经过 ROS。
- 原厂规则将 /dev/rrc 指向 ttyAMA0，本车当前没有此别名，且 ttyAMA0 兼作内核控制台及串口登录端口。临时测试后登录服务已恢复。长期部署前应解决控制台冲突，并仅由一个底盘进程持有串口。
- UART 1000000 8N1，2、4 号电机组合驱动两个后轮正常。静止 4 秒、转动 2 秒、停转后 3 秒分别录得 4、2、3 帧。全部 72 字节均为电池电压帧（功能 00、子码 04），默认配置未见实测轮速上报。查询或使能接口待厂商确认。
- driver/controller/controller/odom_publisher_node.py 的 odom_raw 由速度指令积分，位置更新漏掉横移速度。导航组请勿将其当成独立编码器观测。

## 3. 系统准备

2GB 版 Pi 5 建议先加 2G swap，再安装和编译：

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

基础包、locale、universe：

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl ca-certificates locales software-properties-common usbutils

# 中文环境下也建议使用 UTF-8
sudo locale-gen en_US en_US.UTF-8
sudo update-locale LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8
export LANG=en_US.UTF-8
locale

# 启用 universe（已启用可跳过）
sudo add-apt-repository universe -y
```

Ubuntu 24.04 的已知坑：如果 `ubuntu.sources` 只有 `noble` 基础套件，安装 `ros-dev-tools` 可能依赖冲突。检查：

```bash
grep -n '^Suites' /etc/apt/sources.list.d/ubuntu.sources
```

若缺 `noble-updates` / `noble-backports`：

```bash
sudo sed -i 's/^Suites:.*/Suites: noble noble-updates noble-backports/' /etc/apt/sources.list.d/ubuntu.sources
sudo apt clean && sudo apt update && sudo apt full-upgrade -y
```

若 apt 报 `configured multiple times`：说明 `.sources` 里存在重复条目，删除多余的文件或重复 stanza 后 `sudo apt update`。

---

## 4. 添加 ROS 2 软件源（官方流程）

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
# 应看到 Candidate: 3.6.x-1noble... 之类的 Jazzy 版本（版本号会随更新变化）
```

### 4.1 如果 GitHub 连不上（备选：TUNA 镜像）

本机访问 GitHub 曾出现 `GnuTLS recv error -110` 超时，树莓派也可能遇到。先重试几次；仍不行可手动写源（key 仍需从 GitHub 取；取不到时从能上网的机器拷贝 `ros.key`）：

```bash
sudo curl -sSL https://raw.githubusercontent.com/ros/rosdistro/master/ros.key \
  -o /usr/share/keyrings/ros-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/ros-archive-keyring.gpg] \
https://mirrors.tuna.tsinghua.edu.cn/ros2/ubuntu noble main" \
  | sudo tee /etc/apt/sources.list.d/ros2.list >/dev/null
sudo apt update
```

其他镜像：USTC `https://mirrors.ustc.edu.cn/ros2/ubuntu`；官方源 `http://packages.ros.org/ros2/ubuntu`。
若之前用 `ros2-apt-source` 安装过官方源，再手动加镜像会形成重复源；保留一套即可。

---

## 5. 安装 ROS 2 base 与验证

```bash
sudo apt install -y ros-dev-tools
sudo apt install -y ros-jazzy-ros-base
```

- `ros-jazzy-ros-base`：rclcpp/rclpy + 常用 CLI + `ros2` 命令，不含 RViz/rqt。
- `ros-dev-tools`：colcon、rosdep、vcstool、build-essential、cmake 等，后续编译 SDK 和雷达驱动要用。

### 5.1 基础检查

```bash
source /opt/ros/jazzy/setup.bash

ros2 --help | head -3
ros2 pkg prefix rclpy
python3 -c "import rclpy; print(rclpy.__file__)"
colcon --help | head -2
```

注意：`ros-base` **不含** `demo_nodes_cpp` / `demo_nodes_py`（官方文档里的 talker/listener 示例会报 `Package not found`），也不含 `turtlesim`、RViz、rqt。下面改用 `std_msgs` 自带的消息来测通信。

### 5.2 测试 A：纯 CLI（两个 SSH 窗口）

```bash
# 窗口 A：持续发布
source /opt/ros/jazzy/setup.bash
ros2 topic pub -r 2 /pi_smoke std_msgs/msg/String "{data: hello}"

# 窗口 B：订阅
source /opt/ros/jazzy/setup.bash
ros2 topic echo /pi_smoke std_msgs/msg/String
# 应持续打印 data: hello
```

### 5.3 测试 B：rclpy 冒烟测试

`ros2_ws/scripts/pi_smoke_test.py` 只依赖 `rclpy` 和 `std_msgs`。

工作区同步后可直接在树莓派运行；也可以用 `scp` 只拷这一个脚本：

```bash
# 在笔记本的 ClawPi_dev_ws/ 目录
scp ros2_ws/scripts/pi_smoke_test.py kevin@<树莓派>:/tmp/pi_smoke_test.py
```

树莓派上：

```bash
source /opt/ros/jazzy/setup.bash

# 单终端自收自发，收满 5 条打印 PASS，退出码 0
python3 /tmp/pi_smoke_test.py self

# 或双终端测 DDS 进程间通信：
# A: python3 /tmp/pi_smoke_test.py pub
# B: python3 /tmp/pi_smoke_test.py sub
```

参数：`--topic`（默认 `/pi_smoke`）、`--rate`（默认 5 Hz）、`--count`（默认 5）、`--timeout`（默认 15 s）。
`self` 同时验证 `rclpy`、消息序列化和 RMW；`pub`/`sub` 双终端额外验证 DDS 发现。

把环境写进 `.bashrc`：

```bash
grep -q '/opt/ros/jazzy/setup.bash' ~/.bashrc \
  || echo 'source /opt/ros/jazzy/setup.bash' >> ~/.bashrc
```

**当前验收状态**：CLI pub/echo 与 `pi_smoke_test.py` 均已完成（测试通过）；后续仍需部署工作区。

---

## 6. 后面才装：Jazzy 版 ROS 工程依赖

现在暂不移植代码时可以先不装。以下包已核对 `packages.ros.org` 的 noble/arm64 主仓库存在：

```bash
sudo apt install -y \
  ros-jazzy-robot-localization \
  ros-jazzy-slam-toolbox \
  ros-jazzy-navigation2 \
  ros-jazzy-nav2-bringup \
  ros-jazzy-nav2-map-server \
  ros-jazzy-nav2-common \
  ros-jazzy-cv-bridge \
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
  ros-jazzy-rmw-cyclonedds-cpp \
  ros-jazzy-imu-complementary-filter
```

可选：

```bash
# 可视化（需要桌面或 VNC）
sudo apt install -y ros-jazzy-rviz2
# 键盘遥控的替代实现（避免 teleop_key_control.launch.py 的 xterm 依赖）
sudo apt install -y ros-jazzy-teleop-twist-keyboard
```

**已知缺口：**

- `ros-jazzy-imu-calib` 不在 Jazzy 官方 apt 主仓库；`controller.launch.py` 的 IMU 滤波链需要它，需要源码编译或改写 launch。
- `ros-jazzy-rf2o-laser-odometry` 不在 Jazzy 官方 apt 主仓库；当前 controller 默认也不启动 rf2o，暂不影响底盘 + SLAM。
- `ydlidar_ros2_driver` 与 `YDLidar-SDK` 只能源码编译，见 [feat_lidar.md](feat_lidar.md)。
- 工作区在 22.04 + Humble 上验证；Jazzy 下必须重新编译并处理包/API 差异。

---

## 7. 系统级外设依赖

```bash
# 串口权限（重新登录后生效）
sudo usermod -aG dialout $USER

# 串口 / I2C / 摄像头 / 手柄
sudo apt install -y \
  python3-serial python3-smbus2 python3-numpy \
  python3-yaml python3-opencv joystick
```

- `python3-serial`：pyserial，主控板串口和外部脚本使用；
- `python3-smbus2`：QMI8658 的 I2C 读写；
- `python3-opencv`：摄像头/视觉；
- `joystick`：`jstest` 调试手柄（当前没有手柄可跳过）。

udev 规则和 `/dev/lidar`、`/dev/rrc` 的安装、设备权限确认见 [workspace_description.md](workspace_description.md) 与 [feat_lidar.md](feat_lidar.md)。工作区同步后运行只读体检：

```bash
source ~/ros2_ws/install/setup.bash 2>/dev/null || true
bash ~/ros2_ws/src/peripherals/scripts/pi_check.sh
```

---

## 8. 环境验收清单

| # | 检查 | 当前状态 / 期望 |
| --- | --- | --- |
| 1 | 板型 / 内存 / 架构 | Pi 5 / 2GB / arm64；已加 swap（待复核） |
| 2 | `/opt/ros/jazzy` 存在，`ros2` 可用；CLI 与 `pi_smoke_test.py self` 输出 PASS | 已完成（用户确认） |
| 3 | apt 源 `Suites` 含 `noble-updates noble-backports` | 基线已满足 |
| 4 | 雷达 USB 的 VID:PID、主控板是否出现 | 雷达 `10c4:ea60`；**主控板 `1a86:55d4` 尚未出现，需复查** |
| 5 | `/dev/i2c-1` 是否存在 | 存在 |
| 6 | `vcgencmd get_throttled` | `vcgencmd` 当前因 `/dev/vcio` 不可用，需按需修复或用 sysfs |
| 7 | `/boot/firmware/config.txt` 的 `dtparam`/`dtoverlay` | I2C、SPI、UART、摄像头已启用 |

环境之外仍需完成：同步并移植工作区（见 [host_docker_and_build.md](host_docker_and_build.md) / [workspace_description.md](workspace_description.md)）、安装雷达 SDK/驱动并验证（见 [feat_lidar.md](feat_lidar.md)）。

---

## 9. 常见错误排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `ros2: command not found` | 没 source 环境。每个新 shell 执行 `source /opt/ros/jazzy/setup.bash`；SSH 非交互 shell 不会自动读 `.bashrc`，需显式 source |
| `Package 'demo_nodes_cpp' not found` / 找不到 `demo_nodes_py` | `ros-base` 不含这些示例包；用本文的 `std_msgs` 测试，不要按官方 talker/listener 示例排错 |
| `apt` 报 “configured multiple times” | `/etc/apt/sources.list.d/` 有重复源（基线里就有两条相同 stanza）；删除重复的 `.sources` 或 stanza 后 `sudo apt update` |
| `ros-dev-tools` 依赖冲突 | `ubuntu.sources` 缺 `noble-updates`/`noble-backports`；按第 3 节修改并 `full-upgrade` |
| GitHub / TLS 超时（`GnuTLS recv error -110`） | 重试；改用 `curl -4`；或使用 TUNA/USTC 镜像和手动 `ros.key`（第 4.1 节） |
| `packages.ros.org` 解析不到 / IPv6 不通 | 检查 DNS；先 `curl -sI http://packages.ros.org/...`，必要时强制 IPv4 或使用镜像 |
| `sudo apt` 报源签名/时间错误 | 先 `sudo timedatectl set-ntp true` 并确认时间同步 |
| locale 警告 | 执行第 3 节的 `locale-gen` / `update-locale`，重新登录 |
| `colcon: command not found` | 安装 `ros-dev-tools`，确认 `source /opt/ros/jazzy/setup.bash` |
| 自测脚本 `FAIL` 或收不到消息 | 确认两个窗口都 source 了同一个发行版、topic 名一致、脚本退出码；`self` 模式不需要看 DDS 发现，`pub`/`sub` 需保持 topic 一致 |
| 串口 `Permission denied` | `sudo usermod -aG dialout $USER` 后重新登录；`/dev/lidar` 规则见雷达文档 |
| 编译时内存不足 / 编译被 kill | 先加 swap；`colcon build --parallel-workers 2`（或 1）；不要在 Pi 上跑 RViz/编译同时进行 |
| `vcgencmd: Can't open device file: /dev/vcio` | 当前镜像缺少 vcio 设备节点；安装不影响使用。可用 `cat /sys/class/thermal/thermal_zone0/temp`（毫摄氏度）看温度，后续再修 vcgencmd |
| `python3 -c "import rclpy"` 失败 | 用系统 `python3`（3.12），不要用 conda/自建 venv；确保 source 了 Jazzy |
| `ros-jazzy-imu-calib` 安装失败 | 该包不在 Jazzy apt 主仓库；见第 6 节，需源码编译或改 launch |
| `ros-jazzy-rf2o-laser-odometry` 安装失败 | 不在 Jazzy apt 主仓库；当前不是默认启动项 |
| `ydlidar_ros2_driver` 拉取/编译失败 | 见 [feat_lidar.md](feat_lidar.md) 的驱动安装与排障 |
| Docker 内找不到 `ros2` 或设备 | 本方案不使用 Docker；若改用官方镜像路线，见 [host_docker_and_build.md](host_docker_and_build.md) |

---

## 10. 参考

- ROS 2 Jazzy 官方安装（Ubuntu Noble）：<https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html>
- ROS 2 支持平台与发行版状态（REP 2000）：<https://www.ros.org/reps/rep-2000.html>
- 官方 ClawPi wiki：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
- Jazzy arm64 包表（已核对）：`http://packages.ros.org/ros2/ubuntu/dists/noble/main/binary-arm64/Packages.gz`
- 其他文档：[工作区说明](workspace_description.md)、[X3 Pro 雷达](feat_lidar.md)、[主机/Docker/编译](host_docker_and_build.md)
