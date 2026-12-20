# 主机、Docker 与编译部署

> 涉及三类环境：**x86 开发主机的原生环境**、**官方 SD 镜像的 Docker 容器**、**树莓派原生环境**。
>
> 当前实际路线：主机 Ubuntu 22.04 + Humble 负责开发/裁剪；树莓派 Ubuntu 24.04 + Jazzy 原生运行（不用官方镜像容器）。官方 SD 镜像路线保留作为对照与回退方案。
>
> 相关：[工作区说明](workspace_description.md) · [树莓派环境](raspberry_pi_env.md) · [激光雷达](feat_lidar.md) · [README](../../README.md)

---

## 0. 当前状态

| 环境 | 现状 |
| --- | --- |
| 主机（x86） | Ubuntu 22.04，原生 ROS 2 Humble，有 colcon、Docker；无免密 sudo。裁剪并恢复 LCD 后的 16 个 ClawPi 包已全部编译通过；运行时依赖有缺口（见 1.2） |
| 主机 Docker | 本地有 `ros:jazzy-ros-base` 等镜像；仅用于 ROS 2 Jazzy 的编译兼容性检查，尚未验证完整 Jazzy 移植 |
| 树莓派（Pi 5） | Ubuntu 24.04.5 Server，ROS 2 Jazzy 的 `ros-base` 已装，环境与通信冒烟测试已通过；**工作区尚未同步到树莓派，也尚未在树莓派上编译** |
| 官方 SD 镜像 | 厂商唯一支持的形态：整套软件运行在 Docker 容器中；镜像不在 GitHub，无法用 `docker pull` 复现；本工作区未使用该路线 |

---

## 1. 主机环境

### 1.1 主机事实与能力边界

| 项 | 值 |
| --- | --- |
| 工作区 | `/media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws` |
| 系统 / ROS | Ubuntu 22.04 / ROS 2 Humble（`/opt/ros/humble`） |
| 工具 | colcon、Docker 可用 |
| 权限 | 无免密 sudo，apt 安装需管理员配合 |
| 现有构建 | `build/ install/ log/` 存在；`install/` 里是 16 个 ClawPi 包（含 `lcd_display_pkg`、`large_models_msgs`），**不含** `ydlidar_ros2_driver` |
| YDLidar-SDK | 主机 `/usr/local` 已有 SDK（`/usr/local/lib/libydlidar_sdk.a`、`/usr/local/lib/cmake/ydlidar_sdk`）；这些是 x86 产物，**不能拷到树莓派** |

主机能做：

- 源码语法/编译检查、包间依赖检查、`colcon build`；
- 不带硬件的 ROS 节点级冒烟（例如只启动 `servo_controller` 并核对日志）；
- 若主机依赖齐全，可跑 RViz/Gazebo 仿真；**未在本次文档任务中验证仿真**；
- 生成并维护适配树莓派的源码。

主机不能做：

- 验证雷达串口、底盘主控板、摄像头、LCD 等真机链路；
- 验证树莓派的 `systemd`/udev/GPIO/I2C 行为；
- 用 x86 的 `build/` 或 `install/` 直接跑在 arm64 树莓派上。

**跨机原则**：主机与树莓派的 ROS 发行版要对应（Humble 对 Humble、Jazzy 对 Jazzy），或至少使用兼容的 RMW 配置再考虑互通信；否则跨机 `ros2 topic` 调试可能出现 QoS/消息类型兼容问题。不要用 `source` 混用两套 ROS。最终二进制始终在目标机上编译。

### 1.2 环境检查与主机缺包

```bash
cd /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws
bash scripts/host_env_check.sh
```

脚本会打印：当前用户、是否免密 sudo、`/usr/local` 下已有 YDLidar 头文件/库、`/dev/ttyUSB*` 与 `/dev/ttyACM*`、雷达 udev 规则、`swig/pkg-config/cmake/g++/make` 是否存在。它只读，不改系统。

主机已确认的运行时缺口（编译不受影响，但启动对应 launch 会报缺包）：

| 缺失包 | 影响 |
| --- | --- |
| `robot_localization` | `bringup.launch.py`（controller 段）需要 EKF |
| `usb_cam` | `depth_camera` / 相机 launch |
| `rosbridge_server`、`web_video_server` | bringup 的 rosbridge / web 视频开关 |
| `laser_filters` | 可选距离过滤 |
| `rf2o_laser_odometry` | 可选激光里程计（旧记录在主机未装；Jazzy 主源中也没有，见 1.3） |
| `imu_calib` | IMU 校准节点（`imu_filter.launch.py` 默认带） |
| `imu_complementary_filter` | IMU 滤波节点（`imu_filter.launch.py` 默认带） |

以下包在主机已确认存在：`slam_toolbox`、`nav2_bringup`、`joy`、`cv2`、`pyyaml`、`nav2_map_server`。

安装主机依赖（有管理员权限时）：

```bash
source /opt/ros/humble/setup.bash
sudo apt update
sudo apt install -y \
  ros-humble-robot-localization \
  ros-humble-usb-cam \
  ros-humble-rosbridge-server \
  ros-humble-web-video-server \
  ros-humble-laser-filters \
  ros-humble-teleop-twist-joy \
  ros-humble-slam-toolbox \
  ros-humble-nav2-bringup \
  ros-humble-joy \
  ros-humble-rf2o-laser-odometry \
  ros-humble-imu-calib \
  ros-humble-imu-complementary-filter
```

> 主机没有免密 sudo，上述命令需要人工输入密码或由管理员执行。

### 1.3 ROS 2 发行版与 Jazzy 依赖现状

| 系统 | 发行版 | 说明 |
| --- | --- | --- |
| Ubuntu 22.04 | ROS 2 Humble | EOL 2027-05；本工作区已验证 |
| Ubuntu 24.04 | ROS 2 Jazzy | 当前树莓派路线；LTS 到 2029-05；尚未完成全部包移植 |
| Ubuntu 24.04 的官方镜像容器 | 以容器内实测为准 | 官方文档不写版本；不要假设 |

已核对的 Jazzy arm64 主源（`packages.ros.org`，noble/main）结果：

| 包 | Jazzy arm64 可得 |
| --- | --- |
| `ros-jazzy-nav2-map-server` | 是 |
| `ros-jazzy-nav2-common` | 是 |
| `ros-jazzy-robot-localization` | 是 |
| `ros-jazzy-slam-toolbox` | 是 |
| `ros-jazzy-navigation2` / `nav2-bringup` | 是 |
| `ros-jazzy-usb-cam` | 是 |
| `ros-jazzy-rosbridge-server` | 是 |
| `ros-jazzy-web-video-server` | 是 |
| `ros-jazzy-laser-filters` | 是 |
| `ros-jazzy-rviz2`、`teleop-twist-keyboard` | 是 |
| `ros-jazzy-imu-calib` | **否** |
| `ros-jazzy-rf2o-laser-odometry` | **否** |
| `ros-jazzy-imu-complementary-filter` | 是 |

因此 Jazzy 移植时要处理：`imu_calib` 缺包（影响 `peripherals/launch/imu_filter.launch.py` 默认链路）、`rf2o_laser_odometry` 缺包（EKF 输入里可选）、驱动需在树莓派重新编译。

### 1.4 主机编译

推荐先跳过雷达驱动，复现已验证的 16 包构建：

```bash
cd /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws
source /opt/ros/humble/setup.bash
colcon build --symlink-install --packages-skip ydlidar_ros2_driver
```

结果正常时应看到：

```text
Summary: 16 packages finished [..]
```

> LCD 相关包（`lcd_display_pkg`、`large_models_msgs`）已包含在这 16 包内；主机上 `image_to_lcd`、`emotion_to_lcd`、`gameplay_command_server` 可以启动，但主机没有 8765 的官方 LCD Display Service，屏幕侧链路只能在真机验证。

若已经按 [feat_lidar.md](feat_lidar.md) 在主机装好 SDK，并想连 `ydlidar_ros2_driver` 一起编译，可单独执行：

```bash
colcon build --symlink-install --packages-select ydlidar_ros2_driver
```

常用选项：

```bash
# 只重编改动过的包
colcon build --symlink-install --packages-select peripherals
colcon build --symlink-install --packages-select peripherals bringup

# 限制并行度（Pi 或内存紧张的主机）
colcon build --symlink-install --parallel-workers 2

# 彻底重编（只删构建产物，不删源码；确认自己在 ros2_ws 下）
cd /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws
rm -rf build install log
colcon build --symlink-install --packages-skip ydlidar_ros2_driver
```

`--symlink-install` 的含义：Python 源文件的修改通常不需要重新编译即可生效；`setup.py`、`package.xml`、launch/config 安装项新增等仍需重建对应包。

编译后：

```bash
source install/setup.bash
ros2 pkg list | grep -E '^(peripherals|bringup|slam|navigation|servo_controller|controller)$'
```

可选的纯软件冒烟（不需要硬件，需在 workspace 的 `install` 已 source 的终端）：

```bash
source /opt/ros/humble/setup.bash
source /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws/install/setup.bash
ros2 launch servo_controller servo_controller.launch.py
```

应能看到 `joints: servo_pitch(id=1), servo_yaw(id=2)` 和 `PWM servo controller ready, 2 joints`。注意官方原版示例可能需要 `peripherals` 的 `/ros_robot_controller` 硬件节点；这里是裁剪后的纯软件节点。

### 1.5 主机仿真说明

工作区保留 `ros2_ws/src/simulations/clawpi_description`（URDF/xacro），可作模型描述来源；但主机上是否可完整启动 Gazebo/RViz 仿真取决于 Gazebo 与相关 ROS 包是否安装，**本次未做仿真验证**。主机缺少的 `robot_localization`、`usb_cam` 等包同样会阻止 bringup 启动；需要仿真时先补齐 1.2 的运行时依赖，再用相应 simulation launch。不要用主机仿真结果代替树莓派的真机雷达/底盘验证。

---

## 2. 官方 SD 镜像与 Docker 容器

### 2.1 官方形态（来自官方文档/仓库）

- 官方只提供已经装好的 SD 卡镜像；软件运行在 Docker 容器中，**容器随系统自动启动**，桌面上有“Docker 终端”图标；主机用户名 `pi`，默认密码 `raspberrypi`，容器内用户 `ubuntu`，工作区 `/home/ubuntu/ros2_ws`。
- 远程连接：官方文档给的是热点方案（SSID 以 `HW` 开头，密码 `hiwonder`）和 VNC 地址 `192.168.149.1`，不是普通家庭路由器接入。
- 桌面工具：Robot System Configuration Tool（相机/雷达/车辆参数配置）、2D SLAM 建图与导航、舵机调试等。
- **仓库里没有 Dockerfile、docker-compose、镜像仓库地址或镜像 URL**；该容器只存在于随车 SD 卡上，无法从 GitHub 重新下载/重建。官方手册也没有“从零安装”章节。
- 手册不写所用 Ubuntu/ROS 版本；调研时主分支最新提交为 2026-08-27，无 24.04 的 CI/issue 记录，不能据此推断官方容器是 22.04 或 24.04。
- 官方支持范围只有该 SD 镜像；把系统升级到 24.04、使用其他雷达、在裸系统上自装 ROS 都属于自行维护范围。

### 2.2 进入容器与确认版本

在树莓派宿主机上：

```bash
docker ps -a
docker images
docker exec -it -u ubuntu -w /home/ubuntu <容器ID或名称> /bin/bash
```

进入容器后：

```bash
cat /etc/os-release
ls /opt/ros
printenv | grep -E 'ROS_DISTRO|LIDAR_TYPE|DEPTH_CAMERA_TYPE|need_compile|MASTER|HOST'
ls /home/ubuntu/ros2_ws
```

主机侧也可以一次性查看：

```bash
docker ps -a
docker images
docker exec -it -u ubuntu -w /home/ubuntu <容器ID或名称> \
  bash -lc 'cat /etc/os-release; ls /opt/ros; printenv | grep -E "LIDAR_TYPE|DEPTH_CAMERA_TYPE|need_compile|MASTER|HOST"'
```

### 2.3 重装前的五项核对与备份

官方主路线是整张 SD 卡镜像；自己改过系统/容器后，先记录、再备份。重装或升级前执行：

```bash
cat /etc/os-release
ls /opt/ros
docker ps -a
docker images
docker exec -it -u ubuntu -w /home/ubuntu <容器ID或名称> \
  bash -lc 'cat /etc/os-release; ls /opt/ros; printenv | grep -E "ROS_DISTRO|LIDAR_TYPE|DEPTH_CAMERA_TYPE|need_compile|MASTER|HOST"'
```

- **不要**在没有备份时执行 `docker pull`、删除 SD 卡镜像或重建 rootfs；镜像无法从 GitHub 恢复。
- 备份整个 SD 卡，或在宿主机把容器保存为文件：

```bash
docker images                     # 先记下 IMAGE ID 和标签
docker save -o ~/clawpi_image.tar <IMAGE_ID>
# 之后恢复时：
docker load -i ~/clawpi_image.tar
```

镜像与容器不是同一个东西：只备份容器层、不备份镜像，可能会丢基础镜像。

### 2.4 容器内编译与运行

官方镜像里源码已在容器内。普通使用不需要重新编译；修改过源码后：

```bash
# 进入容器后（ubuntu 用户）
cd /home/ubuntu/ros2_ws
source /opt/ros/$ROS_DISTRO/setup.bash
colcon build --symlink-install
source install/setup.bash
```

修改过单个包时：

```bash
colcon build --symlink-install --packages-select peripherals
```

树莓派 5 首次全量编译可能耗时 10–30 分钟（取决于散热和负载），不要在 Pi 内存吃紧时无限制并行编译。

官方镜像的常用启动入口（具体以镜像内现有 launch 为准）：

```bash
ros2 launch slam slam.launch.py enable_save:=false
ros2 launch peripherals teleop_key_control.launch.py
ros2 launch slam rviz_slam.launch.py
ros2 launch navigation navigation.launch.py
ros2 launch example color_track_node.launch.py    # 官方示例；本车没有机械臂，机械臂/夹爪示例不可用
```

`teleop_key_control.launch.py` 需要图形环境（其 `prefix='xterm -e'` 要求 DISPLAY）。官方镜像里可通过桌面/VNC 或给 xterm 指定显示；在没有 DISPLAY 的 SSH 里直接启动会失败。

### 2.5 设备映射与容器权限

官方容器一般以 privileged 或等价方式运行，能看到宿主机设备。自建容器必须显式映射串口/设备：

```bash
docker run --rm -it \
  --device=/dev/ttyUSB0 --device=/dev/ttyACM0 \
  --group-add dialout \
  <你的镜像> bash
```

检查容器是否可访问设备：

```bash
docker inspect -f 'privileged={{.HostConfig.Privileged}}' <容器ID或名称>
docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' <容器ID或名称>
# 容器内：
ls -l /dev/lidar /dev/rrc /dev/ttyUSB*
```

注意顺序：**udev 规则在宿主机安装**（见 [feat_lidar.md](feat_lidar.md) 与 [raspberry_pi_env.md](raspberry_pi_env.md)），容器只是使用宿主机生成的 `/dev/lidar`、`/dev/rrc`。宿主机都没有这些节点时，容器里更不可能有。

### 2.6 把本工作区的改动同步进官方容器（可选，回归路线）

当前树莓派原生路线不需要本节。如果回到官方镜像，同时想用最新的 X3 Pro 适配文件，可先同步到宿主机 `~/clawpi_sync`，再按文件拷进容器：

```bash
# 在开发主机上（只同步文件；-R 保留 src/peripherals/... 相对路径）
cd /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws
rsync -avnR \
  src/peripherals/launch/lidar.launch.py \
  src/peripherals/launch/include/ydlidar_x3pro.launch.py \
  src/peripherals/config/lidar_filters_config_x3pro.yaml \
  src/peripherals/scripts/setup_ydlidar.sh \
  src/peripherals/scripts/lidar.rules \
  src/peripherals/scripts/create_udev_rules.sh \
  src/peripherals/scripts/pi_check.sh \
  <树莓派>@<树莓派IP>:~/clawpi_sync/
```

去掉 `-n` 再执行，文件会落到树莓派的 `~/clawpi_sync/src/peripherals/...`。然后在树莓派宿主机上：

```bash
CID=$(docker ps --format '{{.Names}}' | head -1)
for f in \
  launch/lidar.launch.py \
  launch/include/ydlidar_x3pro.launch.py \
  config/lidar_filters_config_x3pro.yaml \
  scripts/setup_ydlidar.sh \
  scripts/lidar.rules \
  scripts/create_udev_rules.sh \
  scripts/pi_check.sh; do
  docker cp ~/clawpi_sync/src/peripherals/$f \
    "$CID":/home/ubuntu/ros2_ws/src/peripherals/$f
done
docker exec -it -u ubuntu -w /home/ubuntu "$CID" bash -lc '
  cd /home/ubuntu/ros2_ws
  source /opt/ros/$ROS_DISTRO/setup.bash
  colcon build --symlink-install --packages-select peripherals
'
```

注意：

- 如果容器里没有 `peripherals` 源码，先从官方仓库 clone 到容器内的 `/home/ubuntu/ros2_ws/src`。本工作区是裁剪版；**不要把裁剪版 `bringup.launch.py` 覆盖官方全量镜像里的同名文件**，否则会丢掉机械臂/语音等原有逻辑。官方镜像路线只覆盖雷达相关文件即可。
- 驱动包 `ydlidar_ros2_driver` 不在官方镜像中，需要单独 clone 并编译（或在容器内同步源码）；SDK 要在容器架构/发行版下能编译。参见 [feat_lidar.md](feat_lidar.md)。本工作区当前树莓派 Jazzy 路线下使用的驱动与官方镜像是否同一个 ROS 版本，要先在容器内确认。

---

## 3. 三种环境对照与编译矩阵

| 环境 | 系统 | ROS | 用途 | 当前状态 |
| --- | --- | --- | --- | --- |
| 主机原生（x86） | Ubuntu 22.04 | Humble | 开发、裁剪、编译检查、无硬件冒烟 | 16 包编译通过 |
| 主机 Docker | Ubuntu 24.04（`ros:jazzy-ros-base` 镜像） | Jazzy | 检查 Jazzy 编译兼容性 | 未完整验证 |
| 树莓派原生（arm64） | Ubuntu 24.04.5 | Jazzy | 最终运行、雷达/底盘真机 | 环境已装；工作区未同步、未编译 |
| 官方 SD 镜像 | 手册未写 | 未公开 | 厂商支持的回退路线 | 未使用 |

原则：

- 在哪个系统运行，就在哪个系统编译；**永远不要**把 x86 的 `build/`、`install/` 或 `/usr/local` 下的库拷到树莓派。
- `--symlink-install` 时源码改动即时可见，但 Python 依赖/安装文件结构改动仍需重新构建。
- 两个 ROS 发行版之间调试通信时，先保证 DDS/网络配置一致；Humble 与 Jazzy 的发布版本不同，不要假设可以直接互相订阅。最稳的是两端同版本。
- 树莓派只有 2GB 内存且当前无 swap（见 [raspberry_pi_env.md](raspberry_pi_env.md)）；编译前创建 swap，`--parallel-workers 2`，不要在同一台 Pi 上同时开构建和 RViz。

---

## 4. 源码同步与部署

### 4.1 首次全量同步（推荐）

在开发主机上：

```bash
cd /media/kevin/Data_2/Code/ClawPi_dev_ws
PI=kevin@<树莓派IP>

# 先干跑确认文件清单
rsync -avn --exclude build --exclude install --exclude log --exclude .git \
  ros2_ws/ "$PI":~/ros2_ws/

rsync -avn --exclude build --exclude .git \
  YDLidar-SDK/ "$PI":~/YDLidar-SDK/
```

确认输出后去掉 `-n` 再跑一次。约定树莓派上的工作区是 `~/ros2_ws`；如果你把源码放到别的位置，后续命令中的路径要相应替换。

### 4.2 只同步改动文件

在主机工作区根目录下：

```bash
cd /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws
PI=kevin@<树莓派IP>
rsync -avnR \
  src/peripherals/launch/lidar.launch.py \
  src/peripherals/launch/include/ydlidar_x3pro.launch.py \
  src/peripherals/config/lidar_filters_config_x3pro.yaml \
  src/peripherals/scripts/lidar.rules \
  src/peripherals/scripts/create_udev_rules.sh \
  src/peripherals/scripts/setup_ydlidar.sh \
  src/peripherals/scripts/pi_check.sh \
  "$PI":~/ros2_ws/
```

`-R` 会保留 `src/peripherals/...` 相对路径。**先看 dry-run**，确认目标终端上的最终路径是 `~/ros2_ws/src/peripherals/...`，而不是 `~/ros2_ws/ros2_ws/...`。文档和全部源码的同步仍建议用 4.1 的全量方式。

### 4.3 官方容器路线的同步

见 2.6。若官方容器的 `/home/ubuntu/ros2_ws` 是宿主机目录的 bind mount，可直接宿主机修改；否则必须用 `docker cp` 并重新 source/编译。

### 4.4 用 git 同步

仓库根目录已经初始化 git。将修改提交并推送后，在树莓派上 clone/pull 也可以：

```bash
# 主机
cd /media/kevin/Data_2/Code/ClawPi_dev_ws
git status
git add -A
git commit -m "docs: integrate workspace docs"
git push

# 树莓派（仓库放在 ~/ClawPi_dev_ws 时）
git clone <你的远程地址> ~/ClawPi_dev_ws
# 之后 docs 中所有 ~/ros2_ws 路径需改成 ~/ClawPi_dev_ws/ros2_ws
```

git 只同步已提交内容，未提交的修改（尤其是开发中的实验文件）不会过去；首次部署还是用 4.1 的 rsync 更直接。

### 4.5 同步后

树莓派上：

```bash
cd ~/ros2_ws
bash src/peripherals/scripts/pi_check.sh       # 只读环境体检
source /opt/ros/jazzy/setup.bash
colcon build --symlink-install --parallel-workers 2
source install/setup.bash
```

具体运行与验收见 [workspace_description.md](workspace_description.md)、[feat_lidar.md](feat_lidar.md) 和 [raspberry_pi_env.md](raspberry_pi_env.md)。

---

## 5. 在主机上用 Docker 做 Jazzy 编译检查

主机原生的 `build/install` 是 Humble 的，**不能**直接用于 Jazzy 检查。推荐在 `/tmp` 复制一份干净源码再挂进容器，避免污染主机的工作区：

```bash
set -e
SRC=/media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws
TMP=/tmp/clawpi_jazzy

rm -rf "$TMP"
mkdir -p "$TMP"
rsync -a --exclude build --exclude install --exclude log --exclude .git \
  "$SRC"/ "$TMP"/ros2_ws/

docker run --rm -it \
  -v "$TMP":/workspace -w /workspace \
  ros:jazzy-ros-base \
  bash -lc 'source /opt/ros/jazzy/setup.bash && cd ros2_ws && colcon build --symlink-install --packages-skip ydlidar_ros2_driver'
```

说明：

- 这一步**尚未完整验证**；有缺包时按 [raspberry_pi_env.md](raspberry_pi_env.md) 第 6 节的 Jazzy 包清单补齐。
- `ros:jazzy-ros-base` 镜像已包含 ROS 2 Jazzy 和 colcon；不含 ClawPi 的运行时依赖，只适合做编译检查。
- 若 Docker 拉取时架构不匹配，按宿主机架构拉取/加 `--platform`；本机已有的 `ros:jazzy-ros-base` 是 arm64（用于树莓派），在 x86 上直接跑会有平台警告且很慢。
- 不要在这里构建 `ydlidar_ros2_driver`，除非容器内也已编译安装 YDLidar-SDK；完整驱动与 SDK 编译放在树莓派上做（见 [feat_lidar.md](feat_lidar.md)）。
- 源码复制到 `/tmp` 不影响宿主机工作区；容器内默认以 root 运行，产物只留在 `/tmp`。

---

## 6. 常见错误排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `ros2: command not found` | 新终端没 source：主机 `source /opt/ros/humble/setup.bash`；树莓派 `source /opt/ros/jazzy/setup.bash`；再 source `~/ros2_ws/install/setup.bash` |
| `colcon: command not found` | 当前环境没装 `ros-dev-tools` 或没 source 到对应 ROS；树莓派安装见 [raspberry_pi_env.md](raspberry_pi_env.md) |
| `Package 'robot_localization' not found` 等启动报错 | 编译通过 ≠ 运行时依赖齐全。装上 1.2 / [raspberry_pi_env.md](raspberry_pi_env.md) 第 6 节的依赖；树莓派 Jazzy 还要接受 `imu_calib`、`rf2o` 缺包 |
| 编译报找不到 `nav2_common` 等包 | 缺构建/运行依赖；`ros-dev-tools` 之外还需安装相应 `ros-<distro>-...` 包。可在树莓派上 `sudo apt update && sudo apt install ...`，或用 `rosdep install --from-paths src --ignore-src -r -y`（只读阶段按需） |
| `Could not find a package configuration file provided by "ydlidar_sdk"` | YDLidar-SDK 未在**当前机器**安装：见 [feat_lidar.md](feat_lidar.md) 4.2，`sudo make install` + `sudo ldconfig` |
| `Package 'sclidar_ros2' not found` | 安装进去的 `lidar.launch.py` 还是原版，或 `LIDAR_TYPE` 写错；重建 `peripherals`，用 `LIDAR_TYPE=X3PRO` |
| `KeyError: 'need_compile'` / `'LIDAR_TYPE'` / `'DEPTH_CAMERA_TYPE'` | launch 用 `os.environ[...]` 读取必需环境变量；按 [workspace_description.md](workspace_description.md) 5.2 设置 |
| `git clone` 报 `GnuTLS recv error -110` | 网络/TLS 问题；重试、改用 tarball（[feat_lidar.md](feat_lidar.md) 4.3）或手动准备驱动源码目录 |
| `Exec format error` / `cannot open shared object file` / Python ABI 报错 | 把 x86 的 `build/install` 或 `/usr/local` 库拷到了树莓派；删除目标机 build/install，在树莓派上重新编译；SDK 也要重编 |
| 树莓派上编译 OOM / 卡死 | 2GB 内存且初始无 swap：先按 [raspberry_pi_env.md](raspberry_pi_env.md) 创建 swap，`--parallel-workers 2`，不要同时开 RViz/ROS 全量节点 |
| `No space left on device` | 清理旧 `build/install/log`（确认路径）、减少并行；检查 `df -h` 与 Docker 镜像占用 |
| 改了 launch 但启动还是旧行为 | 没有重建：`colcon build --symlink-install --packages-select peripherals`；每次新终端都要 source `install/setup.bash` |
| 删除包后构建仍报找不到旧包 | 旧构建产物残留：`cd ros2_ws && rm -rf build install log` 后重编（会丢失已编译产物，需重新编译全部包） |
| 新增 launch/config 未安装 | `peripherals/setup.py` 用通配符安装；若改了 `setup.py` 或新增目录，必须重建；`--symlink-install` 不会自动扫描新安装项 |
| `docker: command not found` / 连接 daemon 失败 | 当前用户无 docker 权限或未启动 Docker；需加入 docker 组或以有权限用户运行（主机已装 Docker，具体权限按现场） |
| 官方镜像 `docker exec` 失败 | 用 `docker ps -a` 看容器名/状态；容器未启动时先启动。官方镜像无法从 GitHub 重新 pull |
| 官方容器里看不到 `/dev/lidar` 或 `/dev/rrc` | 先查宿主机设备与 udev；再看容器是否 privileged/映射了设备；udev 规则只装在宿主机不够，设备必须进入容器 |
| 想把本工作区的 `bringup.launch.py` 覆盖到官方镜像 | 不要：工作区版是裁剪最小版，官方镜像含机械臂/语音。官方镜像路线只覆盖雷达相关文件 |
| 容器内编译后宿主外仍不生效 | 修改在容器层，宿主机看不到；`docker cp` 回宿主机或重新构建镜像/启动容器；官方镜像内源码位置见 2.6 |
| `docker run` 提示镜像平台不匹配 | 本地 `ros:jazzy-ros-base` 可能是 arm64；在 x86 上用 `--platform linux/amd64` 或重新拉取对应架构镜像，慢是因为模拟 |
| `colcon build` 结果和预期包数不符 | `colcon list` 对照；当前工作区是 17 个包（16 个 ClawPi + `ydlidar_ros2_driver`）。主机复现 16 包时加 `--packages-skip ydlidar_ros2_driver` |
| 树莓派编译成功但 launch 缺驱动 | `ydlidar_ros2_driver` 要在树莓派先编译；且要 source 含该包的 `install/setup.bash`；见 [feat_lidar.md](feat_lidar.md) |
| 同步后 launch 报旧路径/旧文件 | dry-run 没核对相对路径导致多一层 `ros2_ws/ros2_ws`；按 4.1/4.2 重同步，目标路径应落在 `~/ros2_ws/src/...` |
| 主机与树莓派互相看不到话题 | 两端 ROS 发行版不同（Humble/Jazzy）或 DDS/网络配置不一致；先两机同版本并确认 ROS_DOMAIN_ID、网络互通；不要用跨发行版做正式联调 |

---

## 7. 验收清单

主机（开发侧）：

- [ ] `bash scripts/host_env_check.sh` 已运行并记录缺包/工具状态
- [ ] `colcon build --symlink-install --packages-skip ydlidar_ros2_driver` → 16 包全部完成
- [ ] `source install/setup.bash` 后能 `ros2 pkg list` 看到 `peripherals`、`slam`、`navigation`
- [ ] `ros2 launch servo_controller servo_controller.launch.py` 输出两个关节 + ready 日志
- [ ] 源码修改需部署时，按 4.1 同步到树莓派；未把主机 `build/install` 拷往树莓派

官方镜像（仅回退/对照时）：

- [ ] 已记录 `docker ps -a`、`docker images`、容器内 `/etc/os-release` 与 `/opt/ros`
- [ ] 重装/改动前已备份 SD 卡或 `docker save` 镜像
- [ ] 容器内能访问 `/dev/lidar`、`/dev/rrc`（如使用）
- [ ] 已确认官方镜像的 ROS 版本与要部署的 SDK/驱动兼容

树莓派（部署侧）：

- [ ] [raspberry_pi_env.md](raspberry_pi_env.md) 的环境验收已完成
- [ ] `ros2_ws` 与 `YDLidar-SDK` 已同步
- [ ] `bash src/peripherals/scripts/pi_check.sh` 各段正常
- [ ] `colcon build --symlink-install --parallel-workers 2` 成功
- [ ] 雷达驱动/SDK 已按 [feat_lidar.md](feat_lidar.md) 编译安装（若本轮做雷达）

---

## 8. 参考

- ClawPi 官方用户手册：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
- ClawPi 官方源码：<https://github.com/Hiwonder/ClawPi>
- 官方镜像/Docker 章节（用户手册）：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html#use-the-system-image>
- ROS 2 Humble 安装：<https://docs.ros.org/en/humble/Installation/Ubuntu-Install-Debs.html>
- ROS 2 Jazzy 安装：<https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html>
- Docker 官方：<https://docs.docker.com/>
- 本工作区文档：[工作区说明](workspace_description.md) · [树莓派环境](raspberry_pi_env.md) · [激光雷达](feat_lidar.md)
