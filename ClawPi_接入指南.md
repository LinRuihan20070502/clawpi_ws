# ClawPi（无夹爪 / 无语音）+ 第三方 YDLidar 接入指南

> 依据：幻尔官方英文 wiki（ClawPi 用户手册、第 2 章 Docker/VNC、附录）+ 官方源码仓库 `Hiwonder/ClawPi`（main 分支，2026-08-27 最后提交）。
> 文中标注：【官方文档】= wiki 明确写的；【源码】= 我读了仓库文件确认的；【推断】= 基于以上证据的判断，未在官方文档中明说。

---

## 0. 结论速览

| 问题 | 结论 | 说明 |
|---|---|---|
| Raspberry Pi 装 Ubuntu 24.04 Server 是否可用 | **官方不支持、未验证**；技术上可行但需要自己补一整套宿主环境 | 官方只交付“预装镜像”，所有功能跑在镜像里的 Docker 容器中；文档从未出现 24.04 Server |
| 第三方激光雷达如何适配 | **让它发布 `/scan_raw` + `lidar_frame` 即可**，仓库里已预留 YDLidar G4 的 launch，但 `lidar.launch.py` 没有接上这个分支 | 需要：Pi 上编译 SDK → 编译 `ydlidar_ros2_driver` → 固定设备名 → 打一个 4 行的补丁 → 校准 TF/朝向 |
| 如何从官方源码快速开始 | 用官方镜像 → 进容器 → `colcon build` → **最小启动集**（不要直接 `bringup`） | 无夹爪/无语音时 `bringup.launch.py` 会拉起机械臂、语音、TTS、LLM，全是报错 |

---

## 1. 官方文档到底提供了什么（先对齐事实）

【官方文档】
- 整机软件**全部在 Docker 容器里**：容器开机自启，桌面有“Docker 终端”图标；宿主用户 `pi` / `raspberrypi`，容器用户 `ubuntu`，工作空间 `/home/ubuntu/ros2_ws`。
- 官方只提供 **SD 卡整机镜像**（附录里 Google Drive「ClawPi Resources」+ 镜像烧录工具），没有“从零安装系统”的章节。
- 桌面自带 **Robot System Configuration Tool**，可以查看/切换摄像头、雷达、车型配置；还有 2D SLAM 建图/导航、舵机调试等工具。
- 远程方式：连机器人热点（SSID 以 `HW` 开头，密码 `hiwonder`）→ VNC 连 `192.168.149.1`。
- 进容器：`docker ps -a` 查到 ID 后 `docker exec -it -u ubuntu -w /home/ubuntu <id> /bin/bash`。

【源码】与【推断】
- 仓库里**没有 Dockerfile、没有 compose、没有镜像地址**；官方容器镜像只存在于那张 SD 卡里。→ 你无法在 24.04 上“重新拉一个官方镜像”。
- 文档全篇没有写 Ubuntu 版本、也没有写 ROS 2 发行版（Humble/Jazzy 都没提）。进容器后用 `cat /etc/os-release`、`ls /opt/ros` 一查便知。

> 官方 wiki：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
> 官方源码：<https://github.com/Hiwonder/ClawPi>

---

## 2. 问题一：Ubuntu 24.04 Server 能不能用？

### 2.1 官方口径

**不能算“官方可用”。** 官方支持的组合只有一种：**官方 SD 镜像（含桌面 + Docker + 预装工作空间）**。文档里没有 Ubuntu 24.04 Server 的安装步骤、依赖清单或验证记录；`Hiwonder/ClawPi` 仓库也没有 24.04 相关 CI/issue。

### 2.2 换 24.04 Server 会失去什么

官方镜像不是“一个裸系统 + 源码”，而是“宿主桌面环境 + 一堆宿主侧脚本 + 一个容器”。换成 Server 版后，下面这些都要自己补：

1. **没有桌面**：官方流程依赖 VNC 桌面、桌面图标（配置工具、建图工具）、首次开机的 LCD 语言选择。
2. **没有热点/网络脚本**：`hiwonder-toolbox`、AP 模式（192.168.149.1）都是镜像自带的。
3. **没有 Docker 自启与容器**：官方容器镜像没公开，只能从原 SD 卡 `docker save` 导出再导入。
4. **没有设备配置**：串口权限、UART 使能、I2C/SPI、摄像头、udev 规则、LCD/蜂鸣器/电池 ADC 的初始化。
5. **ROS 2 版本要重选**：24.04 对应 **ROS 2 Jazzy**；ROS 2 Humble 的官方二进制只支持 22.04。仓库代码按哪版写的文档没说，Jazzy 下大部分 Python/launch 能跑，但 C++ 包和厂商预编译库需要重编，属于“可尝试、非官方支持”。

### 2.3 三条路线怎么选

| 路线 | 做法 | 官方支持 | 工作量 | 建议 |
|---|---|---|---|---|
| **A. 官方镜像** | 刷官方 SD 镜像，一切照文档 | ✅ | 最低 | **首选**，尤其你只想先把雷达跑起来 |
| **B. 24.04 宿主 + 22.04 容器** | 宿主装 24.04 Server + Docker；把官方容器 `docker save` 出来导入，或自建 22.04/Humble 镜像 | ⚠️ 部分（宿主非官方） | 中 | 想要“新系统 + 不开桌面”时选它 |
| **C. 24.04 原生 + Jazzy** | 直接在 24.04 上装 ROS 2 Jazzy，`colcon build` 全部源码 | ❌ | 最高 | 只适合想长期改代码、能自己填坑的人 |

**我的建议**：先用路线 A 把雷达和建图跑通（证明硬件/接线没问题），再决定要不要折腾 B/C。若一定要 24.04，**B 比 C 稳**：Docker 里跑 22.04 完全不受宿主 24.04 影响，官方工作空间一行不用改。

### 2.4 动手前的 5 条确认命令（在现在能跑的机器人上执行）

```bash
# 宿主机
cat /etc/os-release
ls /opt/ros
docker ps -a
docker images

# 容器内
docker exec -it -u ubuntu -w /home/ubuntu <容器ID> bash -lc \
  'cat /etc/os-release; ls /opt/ros; printenv | grep -E "LIDAR_TYPE|DEPTH_CAMERA_TYPE|need_compile|MASTER|HOST"'
```

把 `docker images` 的输出记下来——这就是你以后在 24.04 上要 `docker save/load` 的镜像名。**在重装系统前先备份整张 SD 卡或至少导出容器镜像。**

---

## 3. 问题二：第三方 YDLidar 怎么适配

### 3.1 先记住唯一“契约”

【源码】整个 ClawPi 只用 **一个话题** 和 **一个坐标系**：

| 消费者 | 文件 | 用的东西 |
|---|---|---|
| app 雷达跟随 `lidar_controller` | `src/app/app/lidar_controller.py:82` | 订阅 **`/scan_raw`**（绝对话题） |
| SLAM（slam_toolbox） | `src/slam/launch/slam.launch.py:53` | `scan_topic = <prefix>scan_raw` |
| Nav2（AMCL/代价地图） | `src/navigation/config/nav2_params.yaml:40,156,194` | `scan_topic: scan_raw`、`topic: /scan_raw` |
| 坐标系 | URDF + launch | `frame_id = lidar_frame` |

所以你的雷达只要：**发布 `sensor_msgs/LaserScan` 到 `/scan_raw`，`frame_id=lidar_frame`**，其余全部不用改。

> 注意：`lidar.launch.py` 里的 `laser_filters/scan_to_scan_filter_chain` 节点是**被注释掉的**（`# laser_filter_node`），所以 `scan_topic`/`/scan` 这条链根本不存在。**不要往 `/scan` 发**，否则 app 和 SLAM 都收不到。

### 3.2 硬件与设备名确认（Pi 上）

```bash
lsusb
dmesg | tail -30
ls -l /dev/ttyUSB* /dev/ttyACM* /dev/lidar 2>/dev/null
```

- **Pi 5 的 USB-C 口只供电，不走数据**。雷达的数据线必须插在 Pi 的 **USB-A** 口（或经有源 Hub）。如果你现在插的是 USB-C 电源口，先换口。
- YDLidar 常见 USB 转串口：CP2102（`10c4:ea60`）→ `/dev/ttyUSB0`；CH340（`1a86:7523`）→ `/dev/ttyUSB0`；CDC-ACM → `/dev/ttyACM0`。
- 官方 `src/peripherals/scripts/lidar.rules` 是按 **USB 拓扑**（`KERNELS=="1-2.3.4:1.0"`）建 `/dev/lidar` 的，只对官方雷达所在的那个口有效；换口/换雷达就不成立。

### 3.3 在 Pi 上编译 YDLidar-SDK（不能拿 x86 的产物）

你工作区里的 `YDLidar-SDK` 是 x86 上编的（1.2.20），**必须拷到 Pi 上重编**（arm64）：

```bash
# 在 Pi 上
sudo apt update
sudo apt install -y cmake g++ swig python3-pip
# 把本地 YDLidar-SDK 目录 scp/rsync 到 Pi，例如 ~/YDLidar-SDK
cd ~/YDLidar-SDK
mkdir -p build && cd build
cmake .. && make -j4
sudo make install
sudo ldconfig
```

验证 SDK 能读到雷达（**先停掉所有占用串口的 ROS 节点**）：

```bash
cd ~/YDLidar-SDK/build
./tri_test        # 三角测距：X4 / X2 / G4 / G2 / A1 等
# ./tof_test      # TOF：S2 / Tmini / Tmini Pro 等
# ./gs_test       # GS 系列
```

`tri_test` 是交互式的：只有一个串口时自动选；多个时让你选编号；然后选波特率（115200 / 128000 / 150000 / 153600 / 230400 / 460800 / 512000）。看到稳定点云就说明 SDK + 接线 OK。

### 3.4 编译 ROS 2 驱动

ClawPi 仓库**不带** `ydlidar_ros2_driver` 源码（只有 launch 引用它），需要单独装：

```bash
cd ~/ros2_ws/src
git clone https://github.com/YDLidar/ydlidar_ros2_driver.git
cd ~/ros2_ws
colcon build --symlink-install --packages-select ydlidar_ros2_driver
source install/setup.bash
```

若 CMake 报找不到 `ydlidar_sdk`：回到 3.3 确认 `sudo make install` + `sudo ldconfig` 做过。

### 3.5 固定设备名（替代官方按拓扑的规则）

```bash
# 以 CP2102 为例；VID/PID 用 lsusb 查到的实际值替换
sudo tee /etc/udev/rules.d/99-ydlidar.rules >/dev/null <<'EOF'
KERNEL=="ttyUSB*", ATTRS{idVendor}=="10c4", ATTRS{idProduct}=="ea60", MODE:="0666", GROUP="dialout", SYMLINK+="lidar"
EOF
sudo udevadm control --reload-rules
sudo udevadm trigger
ls -l /dev/lidar
```

容器用户 `ubuntu` 需要在 `dialout` 组（官方容器一般已处理；自建容器/自建系统要加）。若容器是重建的，还要把设备透传进去：`--device=/dev/ttyUSB0 --group-add dialout`。

### 3.6 接进 ClawPi 的 launch（关键补丁）

【源码】`src/peripherals/launch/lidar.launch.py` 的分支只有三种：

```python
if lidar_type == 'MS200':   -> ms200_scan.launch.py
elif lidar_type == 'LD19':  -> ldlidar_LD19.launch.py
else:                       -> sclidar.launch.py      # 官方 COIN-D6
```

虽然仓库里有 `launch/include/ydlidar_g4.launch.py`，但**没有分支指向它**——这就是“为什么设了 `LIDAR_TYPE=G4` 还是去找 `sclidar_ros2`”的原因。

打补丁（4 行）：

```diff
--- a/src/peripherals/launch/lidar.launch.py
+++ b/src/peripherals/launch/lidar.launch.py
@@
     if lidar_type == 'MS200':
         lidar_launch_path = os.path.join(peripherals_package_path, 'launch/include/ms200_scan.launch.py')
     elif lidar_type == 'LD19':
         lidar_launch_path = os.path.join(peripherals_package_path, 'launch/include/ldlidar_LD19.launch.py')
+    elif lidar_type == 'G4':
+        lidar_launch_path = os.path.join(peripherals_package_path, 'launch/include/ydlidar_g4.launch.py')
     else:
         lidar_launch_path = os.path.join(peripherals_package_path, 'launch/include/sclidar.launch.py')
```

然后 `export LIDAR_TYPE=G4`（容器 `~/.bashrc` 里改，或每次启动前 export）。

`ydlidar_g4.launch.py` 的关键参数（【源码】）：

```python
port: /dev/lidar      baudrate: 230400     lidar_type: 1   # 1=三角
reversion: True       inverted: True       angle_min/max: -180/180
range_min/max: 0.12/16.0                   frequency: 12.0
remappings=[('scan', scan_raw)]
```

两个必须注意的点：

1. **端口**：它写死 `/dev/lidar`。3.5 的 udev 规则建了同名软链就不用改；否则把 `port` 改成 `/dev/ttyUSB0`。
2. **参数不能照抄**：这套是 G4（三角、230400、顺时针）的。若你是 X4（常见 128000）、S2/Tmini（TOF，`lidar_type: 2`），要按 YDLidar 驱动 README 改 `baudrate`/`lidar_type`/`reversion`/`inverted`，否则会出现“有数据但方向反了/量程不对”。

另外，`lidar.launch.py` 给 include 传的参数名是 `topic_name`/`frame_id`，而 `ydlidar_g4.launch.py` 声明的是 `lidar_frame`/`scan_raw`——**名字对不上，但默认值恰好就是 `lidar_frame` 和 `scan_raw`**，所以在根命名空间下能正常工作；一旦你用 namespace，就要把参数名统一。

### 3.7 TF、安装位姿、朝向（最容易翻车的地方）

1. **坐标系链**：`base_footprint → base_link → lidar_link → lidar_frame`。URDF 里 `lidar_link → lidar_frame` 是固定关节（`src/simulations/clawpi_description/urdf/lidar.urdf.xacro`）。第三方雷达的安装高度、前后左右、俯仰/偏航和官方不同，就要改这个 joint 的 origin。
2. **不要重复发同名 TF**：如果 URDF 已经发布 `lidar_frame`，就不要再加 `static_transform_publisher` 发同一个 child frame，否则 TF 树冲突。
3. **朝向验证**：RViz 里 Fixed Frame 设 `base_footprint`，正前方放一个箱子：
   - 箱子应出现在 0° 附近（RViz 里正前方）；
   - 左侧障碍应出现在 +90°（ROS 逆时针为正）。
   如果左右镜像，说明 `reversion`/`inverted` 或 `LIDAR_TYPE` 不对；G4 是顺时针，官方用 `reversion=True, inverted=True` 翻过来。
4. **别装歪**：2D 建图/导航假设扫描平面水平。雷达明显倾斜会让障碍物“飘”，宁可加垫片调平。

### 3.8 验证清单

```bash
# 1) 话题频率（应 ~10-12 Hz）
ros2 topic hz /scan_raw

# 2) 数据与 frame
ros2 topic echo /scan_raw --once | grep -E "frame_id|angle_min|angle_max|range_max"

# 3) TF 是否通
ros2 run tf2_ros tf2_echo base_footprint lidar_frame

# 4) RViz
rviz2   # Fixed Frame: base_footprint; Add -> LaserScan -> /scan_raw
```

`frame_id` 必须是 `lidar_frame`；`angle_min/max` 应为 `-π/π`（或至少覆盖 360°），否则 app 的 240° 取窗会错位。

### 3.9 常见故障对照

| 现象 | 原因 | 处理 |
|---|---|---|
| `package 'sclidar_ros2' not found` | `LIDAR_TYPE` 没设或没打 3.6 的补丁，走了 else 分支 | 打补丁 + `export LIDAR_TYPE=G4` |
| `KeyError: 'LIDAR_TYPE'` / `'need_compile'` / `'DEPTH_CAMERA_TYPE'` | launch 里是 `os.environ[...]` 直接取，不是 `.get` | 三个变量都要 export（见 4.3） |
| `/scan_raw` 有数据但 RViz 里方向反 | `reversion`/`inverted` 与你的型号不匹配 | 用 `tri_test` 确认真实转向后改参数 |
| 有 `/dev/ttyUSB0` 但打不开 | 权限/被占 | `sudo usermod -aG dialout ubuntu`；停掉 `tri_test` 等占用进程 |
| 插上没反应 | 插在 Pi 5 的 USB-C 供电口 | 换到 USB-A 口 |
| app 雷达跟随不转/乱转 | `LIDAR_TYPE` 不是 `G4` 时走非 G4 角度分支（±8 倍速），G4 走 ±4 倍速 | 确认 `LIDAR_TYPE` 与真实型号一致 |

---

## 4. 问题三：从官方源码快速开始

### 4.1 最快路径（官方镜像 + 容器）

```bash
# 宿主机
docker ps -a
docker exec -it -u ubuntu -w /home/ubuntu <容器ID> /bin/bash

# 容器内
cd /home/ubuntu/ros2_ws
colcon build --symlink-install          # 首次 10~30 分钟（Pi 5）
source install/setup.bash
```

只改雷达的话，可以只编受影响的包，省时间：

```bash
colcon build --symlink-install --packages-select peripherals
source install/setup.bash
```

### 4.2 环境变量（必须显式存在）

【源码】这几个变量是**直接下标**读取的，缺一个就 `KeyError`：

```bash
export need_compile=True          # True=用 install/share 路径；False=用 /home/ubuntu/ros2_ws/src 硬编码路径
export LIDAR_TYPE=G4              # 你的雷达型号（决定走哪个 include + app 的角度分支）
export DEPTH_CAMERA_TYPE=none     # 没有深度相机就设 none；设 ascamera/aurora 会去起厂商深度相机
```

- `need_compile`：`slam.launch.py` 用 `.get(...,'False')`，但 `robot.launch.py` / `depth_camera.launch.py` 用的是 `os.environ['need_compile']`，所以**必须设**。
- `DEPTH_CAMERA_TYPE=none` 时走 `usb_cam.launch.py`（标准版 USB 摄像头），没有摄像头也只是多报几行错。
- 官方容器里这些由“Robot System Configuration Tool”写入；自己搭环境就手动 export，或写进 `~/.bashrc`。

### 4.3 无夹爪 / 无语音的最小启动集（推荐）

**不要直接跑 `bringup.launch.py`**：它还会拉起 `arm_hand_control`、`vocal_detect`、`tts_node`、`llm_agent_process`、`startup_check`（等 `/llm_control/init_finish` 最多 120 秒）。你没有夹爪和语音模块，会满屏报错。

建图（一条命令带起底盘 + 雷达 + joystick + slam_toolbox）：

```bash
ros2 launch slam slam.launch.py enable_save:=false
```

【源码】`slam.launch.py` → `include/robot.launch.py`，后者会启动：
- `controller/launch/controller.launch.py`（底盘串口、URDF、odom）
- `peripherals/launch/depth_camera.launch.py`（USB 相机 + TF）
- `peripherals/launch/lidar.launch.py`（你的雷达）
- `peripherals/launch/joystick_control.launch.py`（手柄，没手柄不影响）
然后 10 秒后启动 slam_toolbox，`scan_topic=/scan_raw`。

键盘遥控（另开一个终端）：

```bash
ros2 launch peripherals teleop_key_control.launch.py
```

RViz（Pi 上或同网 PC）：

```bash
ros2 launch slam rviz_slam.launch.py
```

建图完成后按官方文档用桌面的 **2D SLAM Mapping Tool** 保存地图；命令行方式则看 `slam/launch` 里 `enable_save` 对应的保存服务。

导航（需要已有地图）：

```bash
ros2 launch navigation navigation.launch.py
```

### 4.4 官方示例（按 README）

```bash
ros2 launch peripherals teleop_key_control.launch.py
ros2 launch example color_track_node.launch.py
ros2 launch slam slam.launch.py enable_save:=false
ros2 launch navigation navigation.launch.py
```

注意：`color_track_pick`、`arm_hand_control` 这类依赖夹爪的示例在你车上会报错，属正常。

### 4.5 在 x86 开发机上能做什么

你的机器已有 ROS 2 Humble + colcon + docker（`/opt/ros/humble`），可以：
- `git clone` 仓库后 `colcon build` 做**语法/编译检查**（Python 包基本都能过）；
- 跑 `simulations` 里的 Gazebo/RViz（如果有模型依赖）；
- **不能**验证串口雷达、底盘、LCD——这些必须在 Pi 上。

注意 x86 与 Pi 的 ROS 2 发行版要一致（都 Humble，或都 Jazzy），否则 `ros2 topic` 跨机调试会有 QoS/类型问题。

---

## 5. 参考

- ClawPi 用户手册：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
- ClawPi 文档首页（第 2 章 VNC/Docker、附录镜像）：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/>
- 官方源码：<https://github.com/Hiwonder/ClawPi>
- 雷达 launch：<https://github.com/Hiwonder/ClawPi/blob/main/src/peripherals/launch/lidar.launch.py>
- YDLidar G4 include：<https://github.com/Hiwonder/ClawPi/blob/main/src/peripherals/launch/include/ydlidar_g4.launch.py>
- app 雷达订阅：<https://github.com/Hiwonder/ClawPi/blob/main/src/app/app/lidar_controller.py>
- SLAM：<https://github.com/Hiwonder/ClawPi/blob/main/src/slam/launch/slam.launch.py>
- SLAM 底盘/雷达 include：<https://github.com/Hiwonder/ClawPi/blob/main/src/slam/launch/include/robot.launch.py>
- Nav2 参数：<https://github.com/Hiwonder/ClawPi/blob/main/src/navigation/config/nav2_params.yaml>
- YDLidar-SDK：<https://github.com/YDLidar/YDLidar-SDK>
- YDLidar ROS 2 驱动：<https://github.com/YDLidar/ydlidar_ros2_driver>
