# ClawPi 精简工作区使用文档（无机械臂 / 无语音模块）

> 本文档对应当前 `ros2_ws` 状态：已按「无夹爪、无机械臂、无语音模块、无屏幕」裁剪，
> 保留「底盘 + 雷达 + 相机 / 云台 + SLAM / 导航」链路。
> 上游仓库：<https://github.com/Hiwonder/ClawPi>
> 裁剪前的完整备份：`/media/kevin/Data_2/Code/ClawPi_dev_ws/_backup_src_20261216_210257/`

---

## 1. 当前包结构

```
ros2_ws/src/
├── app                       # 应用层（雷达跟随 / 巡线 / 物体追踪 / 手势）
├── bringup                   # 统一启动入口 bringup.launch.py + startup_check
├── calibration               # 线速度 / 角速度标定
├── driver/
│   ├── controller            # 里程计 + EKF + 底盘运动学（mecanum / ackermann）
│   ├── ros_robot_controller  # 主控板串口驱动（/dev/rrc，1000000 bps）
│   ├── ros_robot_controller_msgs
│   ├── sdk                   # 通用工具（角度计算、QMI8658 IMU）
│   └── servo_controller      # 精简版 PWM 舵机控制器（摄像头云台专用）
├── interfaces                # 自定义 msg / srv
├── navigation                # Nav2 导航
├── peripherals               # 雷达 / 相机 / IMU / 手柄 / 键盘遥控
├── road_network              # 路网导航（可选部分依赖 example 包）
├── simulations/
│   └── clawpi_description    # URDF / mesh / robot_state_publisher
└── slam                      # slam_toolbox + 地图保存
```

一键重建：

```bash
cd ~/ros2_ws                    # 本机为 /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws
colcon build --symlink-install
source install/setup.bash
```

当前状态：**14 个包全部编译通过**（最近一次 `Summary: 14 packages finished`，0 error）。
包清单：app、bringup、calibration、clawpi_description、controller、interfaces、
navigation、peripherals、road_network、ros_robot_controller、
ros_robot_controller_msgs、sdk、servo_controller、slam。

---

## 2. 已删除的包

| 包 | 原用途 | 删除原因 |
| --- | --- | --- |
| `example` | 示例集：`arm_control`、`hand_track`、`hand_trajectory`、`self_driving`、`smart_logistics`、`yolo_node` 等 | 绝大多数是机械臂 / 夹爪业务；`yolo_node` 仅供路网导航可选使用 |
| `large_models` | LLM / Agent 节点 | 无语音模块、无云端大模型使用场景 |
| `large_models_examples` | LLM 示例 | 同上 |
| `lcd_display_pkg` | OLED / LCD 表情显示 | 无屏幕 |
| `xf_mic_asr_offline` | 讯飞离线语音唤醒 / 识别 | 无语音模块 |
| `xf_mic_asr_offline_msgs` | 语音模块消息包（无包依赖） | 同上 |
| `driver/servo_controller_msgs` | `ServosPosition` / `ServoState` / `ServoStateList` / `ServoPosition` | 原供机械臂 `/servo_controller` 话题使用，删除后无任何包依赖 |

另外删除了 `app/launch/llm_app.launch.py`。

**关于 `servo_controller_msgs`（易混淆点）**：它服务的是**机械臂 / 夹爪**的
`/servo_controller` 话题，**不是**摄像头云台通路。云台相关节点
（`app/app/lidar_controller.py`、`startup_check`、`init_pose`、
`peripherals/joystick_control.py`）都是直接向 `/ros_robot_controller/pwm_servo/set_state`
发 `ros_robot_controller_msgs/SetPWMServoState`，所以删掉它不影响云台。

---

## 3. 剩余包做过的修改

### 3.1 `bringup/launch/bringup.launch.py`（重写为最小启动）

现在只拉起：**底盘 controller + 相机 depth_camera + 雷达 lidar + 手柄 joystick
+ rosbridge + web_video_server**。

被移除的 include（均已无对应包）：`arm_hand_control`、`body_control`、`face_track`、
`color_track_pick`、`vocal_detect`、`agent_process`、`tts_node`、`lm_app`、
`image_to_lcd`、`emotion_to_lcd`、`gameplay_command_server`、`startup_check`、`start_app`。

新增可选参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `use_rosbridge` | `true` | rosbridge_server（9000 端口，Web 前端用） |
| `use_web_video` | `true` | web_video_server（8080 端口，浏览器看图） |
| `use_joystick` | `true` | 手柄节点（需要 `/dev/input/js0`） |

### 3.2 `bringup/bringup/startup_check.py`

- 删除了对 `/llm_control/init_finish` 的等待（原来最长阻塞 120 s）。
- 保留：等 `/ros_robot_controller/init_finish` → 蜂鸣一声 → 把 PWM 1、2 归中到 1500。
- **注意**：该节点目前没有被任何 launch 拉起（上游也只在 app 启动流程里用）。

### 3.3 `app`

- `app/app/line_following.py`、`app/app/object_tracking.py`：
  `from large_models_msgs.srv import SetString` → `from interfaces.srv import SetPoint, SetFloat64, SetString`
  （两个 `SetString` 字段定义完全一致：`string data` / `bool success` / `string message`）。
- `app/package.xml`：移除 `exec_depend` 中的 `large_models_examples` 与 `lcd_display_pkg`。

### 3.4 `driver/servo_controller`（重写为云台专用）

原版是「PWM 舵机 + 总线舵机 + 机械臂 `JointTrajectoryController`」的厚重实现。现版本：

- 节点名 `pwm_servo_controller`；发布 `pwm_command`（launch 中 remap 为
  `/ros_robot_controller/pwm_servo/set_state`）。
- 订阅 `joint_controller`（`sensor_msgs/JointState`，弧度），发布 `~/joint_states`。
- 参数 `joints.<name>.{id, init, min, max, angle_range}`（支持嵌套 YAML）。
- 删除 `joint_trajectory_action_controller.py`、`pwm_servo_control.py`。
- `package.xml` 依赖精简为 `rclpy / sensor_msgs / ros_robot_controller_msgs / std_srvs`。

### 3.5 `road_network`

- `road_network/road_network/road_network.launch.py`：修正原厂 bug —— 编译分支用
  `get_package_share_directory('large_models_examples')` 解析自己的 include 路径；
  现已指向 `road_network` 自身。非编译分支的 controller 路径修正为 `src/driver/controller`。
- `road_network/road_network/include/*.launch.py`：变量名
  `large_models_example_package_path` → `road_network_package_path`。
- `yolo_node` 定义保留（包 `example` 已删），仅当 `use_yolo_detect:=true` 才会启动，
  **前提是先恢复 `example` 包**。

### 3.6 两个原厂 bug（已修）

| 位置 | 问题 | 修复 |
| --- | --- | --- |
| `driver/controller/config/init_pose.yaml` | yaml 把 `id1..id4` 直接写在 `ros__parameters` 下，而 `init_pose.py:28-30` 读取 `get_parameters_by_prefix('servo')` 后再取 `pulse['duration']` / `pulse['id1']` → **启动即 KeyError** | 改为 `duration:` + 嵌套 `servo: {id1..id4}` |
| `driver/servo_controller/config/servo_controller.yaml` | 原厂 6 轴 `joint1..joint6` + `arm_controller`/`gripper_controller` 命名空间，本车无机械臂 | 改为 `servo_pitch`(id 1) + `servo_yaw`(id 2) |

---

## 4. 运行前准备（必须先做一次）

### 4.1 环境变量

所有 launch 都通过 `os.environ[...]` **硬读取**环境变量，缺任何一个都会
`KeyError` 直接报错退出。建议写进 `~/.bashrc`：

```bash
# ---- ClawPi 环境变量 ----
export need_compile=True          # False 时 launch 会用 /home/ubuntu/ros2_ws/src 硬编码路径
export MACHINE_TYPE=Mecanum       # 四轮麦轮底盘（odom_publisher_node / teleop 会读）
export DEPTH_CAMERA_TYPE=none     # none=USB 相机；ascamera / aurora 为深度相机
export LIDAR_TYPE=X3PRO           # 见 §5，按你的雷达型号改
export HOST=/                     # '/' 表示不加命名空间
export MASTER=/                   # 与 HOST 一致
```

### 4.2 缺失的 ROS 依赖（本机当前未安装）

```bash
sudo apt update
sudo apt install \
  ros-humble-robot-localization \
  ros-humble-usb-cam \
  ros-humble-rosbridge-server \
  ros-humble-web-video-server \
  ros-humble-laser-filters \
  ros-humble-teleop-twist-joy \
  ros-humble-slam-toolbox \
  ros-humble-nav2-bringup \
  ros-humble-joy \
  ros-humble-rf2o-laser-odometry
```

`slam_toolbox`、`nav2_bringup`、`joy`、`cv2` 在本机已存在；`robot_localization`、
`usb_cam`、`rosbridge_server`、`web_video_server`、`laser_filters` 为 MISS。

### 4.3 udev 规则（设备名固定）

规则文件都在 `peripherals/scripts/` 与 `ros_robot_controller/scripts/` 下，需要 root 安装：

```bash
cd ~/ros2_ws/src/peripherals/scripts
sudo bash create_udev_rules.sh     # 拷 *.rules 到 /etc/udev/rules.d 并 reload

cd ~/ros2_ws/src/driver/ros_robot_controller/scripts
sudo bash create_udev_rules.sh     # 主控板 -> /dev/rrc
```

- **雷达**：规则已改为按 VID/PID 识别，详见 §5.3。
- **主控板**：`ros_robot_controller_sdk.py` 里 `Board(device="/dev/rrc", baudrate=1000000)`，
  由 `99-ttyACM0.rules`（VID `1a86` PID `55d4`，CH9102）映射，缺规则会一直等设备。

---

## 5. 激光雷达适配（YDLidar X3 Pro，Type-C 接树莓派）

> 本章是速查版；**完整结论（官方契约、参数来源、改动清单、排障）见 [Lidar.md](./Lidar.md)**。

### 5.1 关键契约（必须先理解这三条）

1. 雷达驱动必须发布到话题 **`/scan_raw`**（SLAM 与 app 都只认这个名字）。
   `slam_toolbox` 与 `app` 的 `lidar_controller` 都固定订阅 `scan_raw`。
2. `frame_id` 必须是 **`lidar_frame`**（URDF 里 `base_link` → `lidar_link` → `lidar_frame` 已定义）。
   **不要**再自己发 `base_link` → `lidar_frame` 静态 TF，否则与 URDF 冲突出现双父帧。
3. 驱动包 **`ydlidar_ros2_driver` 不在 ClawPi 仓库里**，必须编译到**同一个** `install/` 前缀
   （或叠加的 underlay）下，并在启动前 `source`。

### 5.2 一键安装（SDK + 驱动 + udev）

```bash
cd ~/ros2_ws                       # 树莓派上官方路径；本机为 /media/kevin/Data_2/Code/ClawPi_dev_ws/ros2_ws

# SDK 不在默认位置时显式传路径
YDLIDAR_SDK_PATH=/home/pi/YDLidar-SDK bash src/peripherals/scripts/setup_ydlidar.sh
```

脚本做三件事（可分段执行）：

| 步骤 | 内容 | 跳过方式 |
| --- | --- | --- |
| 1 | `cmake/make && sudo make install && sudo ldconfig` 安装 YDLidar-SDK 到 `/usr/local` | `SKIP_SDK=1` |
| 2 | `git clone …/ydlidar_ros2_driver.git src/` + `colcon build --packages-select ydlidar_ros2_driver` | `SKIP_DRIVER=1` |
| 3 | 安装 udev 规则，生成 `/dev/lidar` | — |

手动等价命令（不想用脚本时）：

```bash
# 1) SDK
cd ~/YDLidar-SDK && mkdir -p build && cd build
cmake .. -DCMAKE_BUILD_TYPE=Release && make -j$(nproc) && sudo make install && sudo ldconfig

# 2) ROS 驱动
cd ~/ros2_ws/src && git clone https://github.com/YDLIDAR/ydlidar_ros2_driver.git
cd ~/ros2_ws && colcon build --symlink-install --packages-select ydlidar_ros2_driver
source install/setup.bash

# 3) udev
bash src/peripherals/scripts/create_udev_rules.sh
```

### 5.3 udev：Type-C 转串口固定成 `/dev/lidar`

`src/peripherals/scripts/lidar.rules` **已改为按 VID/PID 识别**（原厂是按 USB 拓扑
`KERNELS=="1-2.3.4:1.0"` 写死的，换口 / 换机器就失效）。当前覆盖：

| VID:PID | 芯片 |
| --- | --- |
| `10c4:ea60` | CP2102 |
| `10c4:ea70` | CP2105 |
| `1a86:7523` | CH340 |
| `067b:2303` | PL2303 |

装好后插拔雷达，确认：

```bash
ls -l /dev/lidar
```

**如果 `/dev/lidar` 没出现**，说明你的 Type-C 线用的是别的芯片，查出来自己加一行：

```bash
udevadm info -a -n /dev/ttyUSB0 | grep -E "idVendor|idProduct"
# 假设是 1a86:55d4 —— 注意这个 VID/PID 是 ClawPi 主控板(CH9102)的，
# 主控板已被 99-ttyACM0.rules 映射成 /dev/rrc，二者会抢同一个 symlink，务必区分
```

```bash
# /etc/udev/rules.d/99-my-lidar.rules
SUBSYSTEM=="tty", ATTRS{idVendor}=="xxxx", ATTRS{idProduct}=="yyyy", MODE="0777", GROUP="dialout", SYMLINK+="lidar"
```

```bash
sudo udevadm control --reload-rules && sudo udevadm trigger && udevadm settle
```

### 5.4 分派表（`src/peripherals/launch/lidar.launch.py`，已重构）

原厂是 if/elif 链且只有 MS200 / LD19 / 其余→sclidar 三个分支，`LIDAR_TYPE=G4`、`A1`
会静默落到 `sclidar.launch.py` 起不来。现在改成查表 `LIDAR_REGISTRY`：

| `LIDAR_TYPE` | include 文件 | 必需驱动包 |
| --- | --- | --- |
| `X3` / `X3PRO` | `launch/include/ydlidar_x3pro.launch.py` | `ydlidar_ros2_driver` |
| `G4` | `launch/include/ydlidar_g4.launch.py` | `ydlidar_ros2_driver` |
| `A1` | `launch/include/sllidar_a1.launch.py` | `sllidar_ros2` |
| `LD19` / `LD14P` | `launch/include/ldlidar_LD19.launch.py` | `ldlidar_ros2` |
| `MS200` | `launch/include/ms200_scan.launch.py` | `oradar_lidar` |
| 其他（含官方 COIN-D6） | `launch/include/sclidar.launch.py` | `sclidar_ros2` |

**驱动包缺失时不再直接崩**：launch 会打印一段醒目的提示，然后跳过雷达节点继续启动底盘：

```
========== 雷达驱动缺失 ==========
  LIDAR_TYPE = X3PRO
  需要的驱动包 = ydlidar_ros2_driver
  安装方法：bash src/peripherals/scripts/setup_ydlidar.sh
```

### 5.5 X3 Pro 参数（`launch/include/ydlidar_x3pro.launch.py`）

参数取自 YDLidar-SDK 自带的 `doc/Dataset.md` 型号表（`X3/X3 Pro | Model 6 | 115200 |
SampleRate 3K | 0.10~8 m | 4~8 Hz(PWM) | 单通道 | 无强度`）：

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `port` | `/dev/lidar` | 由 §5.3 的 udev 规则提供 |
| `baudrate` | **`115200`** | X3 Pro 是 115200，**不要照抄 G4 的 230400** |
| `lidar_type` | `1` | 三角测距 |
| `device_type` | `0` | 串口直连 |
| `sample_rate` | `3` | X3 系列采样率 3K |
| `isSingleChannel` | `True` | 单通道雷达需要 |
| `support_motor_dtr` | `False` | X3 Pro 无电机使能 DTR，靠转速 |
| `intensity` | `False` | 无强度输出 |
| `range_min/max` | `0.10 / 8.0` | |
| `frequency` | `8.0` | 4~8 Hz 上限 |
| `angle_min/max` | `-180 / 180` | |
| `reversion` / `inverted` | `false` / `false`（可用 launch 参数覆盖） | 见下 |
| `remappings` | `('scan', scan_raw)` | 满足 §5.1 契约 |

**方向（最容易踩的坑）**：官方 COIN-D6 是**逆时针**输出，`app` 里针对 G4 单独写了镜像
分支（`if self.lidar_type != 'G4'`），所以 X3 Pro 应与 CCW 一致，即
`reversion=false / inverted=false`。如果 RViz 里地图左右镜像、或避障方向反了：

```bash
ros2 launch peripherals lidar.launch.py reversion:=true inverted:=true
# 或者直接改 ydlidar_x3pro.launch.py 里这两个 launch 参数的默认值
```

**波特率不符**：驱动日志若出现 `current baudrate xxxK`，说明雷达固件实际波特率不是 115200，
改 `baudrate` 即可。

### 5.6 启动与验证

```bash
source ~/ros2_ws/install/setup.bash
export need_compile=True MACHINE_TYPE=Mecanum DEPTH_CAMERA_TYPE=none
export LIDAR_TYPE=X3PRO HOST=/ MASTER=/

ros2 launch peripherals lidar.launch.py          # 会先打印 LIDAR_TYPE=X3PRO -> ... 确认命中分支
ros2 topic hz /scan_raw                          # X3 Pro 约 4~8 Hz
ros2 topic echo /scan_raw --once | head -20      # frame_id 必须是 lidar_frame
```

RViz：`ros2 launch peripherals lidar_view.launch.py`，Fixed Frame 用 `base_footprint`。

### 5.7 距离过滤（可选，默认关闭）

`peripherals/config/lidar_filters_config_{a1,g4,ld14p,ld19,ms200,x3pro}.yaml` 都已存在
（`x3pro` 版量程改为 0.10~8 m）。`lidar.launch.py` 里滤波节点**默认不启用**（原厂即如此），
需要时把最后一行取消注释：

```python
    if driver_ok:
        actions.append(lidar_launch)
        actions.append(laser_filter_node)     # 取消注释
```

注意：滤波节点把 `/scan_raw` 过滤后发到 `scan`，而 SLAM / app 消费的是 `/scan_raw`，
要真正生效还需把 `slam/launch/include/robot.launch.py` 里的 `scan_topic` 改成 `scan`。

### 5.8 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| `/dev/lidar` 不存在 | Type-C 线的 USB-串口芯片不在 §5.3 表里。用 `udevadm info -a -n /dev/ttyUSB0 \| grep idVendor` 查，加规则后 `sudo udevadm control --reload-rules && sudo udevadm trigger` |
| 驱动反复打印 `Fail to get lidar health` / 超时 | 波特率不对（X3 Pro 是 115200）或供电不足。先确认雷达在转，再试 128000 |
| `/scan_raw` 有话题但 `hz` 很低（<2 Hz） | 供电不足（Type-C 口带不动），换 5V 2A 独立供电或换短线 |
| 看不到 `/scan_raw`，只有 `/scan` | 驱动包版本里 remapping 名字不同；`ros2 topic list \| grep scan` 确认后改 include 里的 remappings |
| 地图左右镜像 / 避障方向反 | 见 §5.5 方向段落，`reversion:=true inverted:=true` |
| `/dev/rrc` 和 `/dev/lidar` 抢同一个 symlink | 雷达规则的 VID:PID 与主控板 CH9102（`1a86:55d4`）重复了，删掉雷达规则里的那一行 |
| launch 报 `KeyError: 'need_compile'` | 没导出 §4.1 的环境变量 |

---

## 6. 快速开始

### 6.1 建图（SLAM）

```bash
source /opt/ros/humble/setup.bash
source ~/ros2_ws/install/setup.bash
export need_compile=True MACHINE_TYPE=Mecanum DEPTH_CAMERA_TYPE=none LIDAR_TYPE=X3PRO HOST=/ MASTER=/

ros2 launch slam slam.launch.py enable_save:=false
```

这是官方脚本（`bringup/scripts/slam.sh`）里的默认用法。该 launch 实际做了什么：

1. `launch/include/robot.launch.py`：拉起 controller（odom_publisher + EKF + servo_controller）、
   depth_camera、lidar、joystick（`use_joy` 默认 `true`）、robot_state_publisher；
2. 延时 10 s 后拉起 `slam_toolbox/sync_slam_toolbox_node`；
3. SLAM 参数：`config/slam.yaml`，`scan_topic: scan_raw`、`max_laser_range: 12.0`、
   `resolution: 0.05`、`mode: mapping`、`base_frame: base_footprint`。

配套终端：

```bash
# 键盘遥控（没有手柄时）
ros2 launch peripherals teleop_key_control.launch.py

# RViz 看建图过程
rviz2 -d $(ros2 pkg prefix slam)/share/slam/rviz/slam.rviz
```

保存地图：

```bash
# 方式 1：用官方 map_save 节点（它提供 /slam_toolbox/save_map 服务）
ros2 run slam map_save
ros2 service call /slam_toolbox/save_map slam_toolbox/srv/SaveMap "{name: {data: map_03}}"

# 方式 2：直接 map_saver（推荐，不覆盖任何东西）
cd ~/ros2_ws/src/slam/maps
ros2 run nav2_map_server map_saver_cli -f my_map \
  --ros-args -p map_subscribe_transient_local:=true
```

⚠️ `slam/slam/map_save.py:26` 里硬编码了 `cd ~/ros2_ws/src/slam/maps` 且文件名为
**`map_01`**，会覆盖官方示例地图 `map_01.pgm` / `map_01.yaml`。想保留示例地图，
先 `cp map_01.pgm map_01.pgm.bak`（yaml 同理），或直接用方式 2。

### 6.2 只跑底盘 + 雷达（bringup）

```bash
ros2 launch bringup bringup.launch.py use_rosbridge:=false use_web_video:=false use_joystick:=false
```

验证：

```bash
ros2 topic hz /scan_raw          # 雷达
ros2 topic hz /odom_raw          # 轮式里程计
ros2 topic echo /imu --once      # IMU
ros2 run tf2_tools view_frames   # 期望 map → odom → base_footprint → lidar_frame
```

> `/odom_raw` 由 odom_publisher 发布；`/odom` 由 `robot_localization` 的 EKF 融合 `/odom_raw`、`/imu`、
> `/odom_rf2o`（激光里程计）得到。`ekf.yaml` 里配置了 `odom1: odom_rf2o`，
> 但 `rf2o_laser_odometry.launch.py` **未**被 controller 默认拉起，
> 需要先装 `ros-humble-rf2o-laser-odometry` 再手动加启动。

### 6.3 导航（需要已有地图）

```bash
ros2 launch navigation navigation.launch.py map:=map_01
# 地图取自 slam 包 share/maps/MASTER 必须已 export
```

### 6.4 app 层（基于雷达的功能）

```bash
ros2 launch app start_app.launch.py
# 或单独启动某个节点：
ros2 launch app lidar_node.launch.py debug:=true   # debug=true 时连带起 controller + lidar
```

app 节点话题契约：订阅 `/scan_raw`；`/vocal_detect/wakeup` 已无发布者，
属于静默等待，不影响启动。

### 6.5 摄像头云台

```bash
ros2 launch servo_controller servo_controller.launch.py
# 启动日志应出现：joints: servo_pitch(id=1), servo_yaw(id=2)

# 手动控制（弧度，约 ±1.57）
ros2 topic pub --once /joint_controller sensor_msgs/msg/JointState \
  "{name: [servo_yaw], position: [0.5]}"
```

云台通道 **1 = 俯仰、2 = 左右**（沿用上游 `face_track` 约定）。
若实车方向反了或不动，改 `driver/servo_controller/config/servo_controller.yaml` 里的 `id`。

> ⚠️ `startup_check` 与 `ros_robot_controller_node.init_arm()` 在上电时都会把 PWM 1~4
> 归中一次，属正常归中行为。

---

## 7. 已知问题与注意事项

1. **`road_network` 的 `yolo_node` 依赖已删除的 `example` 包**。
   默认 `use_yolo_detect:=false` 不受影响；要用需先恢复 `example` 包。
2. **`app/app/hand_gesture.py`** 依赖 `mediapipe` 与 `/hand_trajectory/*` 服务，
   后者由 `app/app/hand_trajectory_node.py` 提供（该节点仍在，但它是**机械臂手势**业务）。
   `hand_gesture` 在 `start_app.launch.py` 中已被注释，不影响默认启动。
3. **`app/app/hand_trajectory_node.py` 使用 `from sdk.common import ...`**，
   该 `sdk` 是本工作区的 `driver/sdk` 包，注意别与 `YDLidar-SDK` 混淆。
4. **`--symlink-install` 下改 Python 无需重编**；改 `setup.py` / `package.xml` / 新增文件需重编。
5. **官方脚本 `slam.sh` / `navigation.sh` / `start_node.sh` 用的是
   `gnome-terminal` + `zsh` + `sudo systemctl stop start_app_node.service`**，
   面向官方镜像（Docker 内 `ubuntu` 用户），在其他环境需自行改写。
6. **本机为 Ubuntu 22.04 + ROS 2 Humble**。官方镜像并未公开说明系统与 ROS 版本，
   22.04 / Humble 是基于 `slam_toolbox` / `nav2` 依赖与源码风格的**推断**。
7. **`DEFAULT_BOARD_DEVICE = /dev/rrc`**：`ros_robot_controller` 启动时会反复等待该
   串口空闲；若板子没插会一直打印 `waiting for board serial device to be released: /dev/rrc`。

---

## 8. 需要你实车确认的事项

| # | 事项 | 怎么确认 |
| --- | --- | --- |
| 1 | 雷达型号 → `LIDAR_TYPE` | 你的雷达是 YDLidar **X3 Pro**，已按 `X3PRO` 适配（§5.5） |
| 2 | `/dev/lidar` 是否出现 | `ls -l /dev/lidar`，没有则按 §4.3 按 VID/PID 重写规则 |
| 3 | 雷达朝向 / 顺逆时针 | RViz 中前方障碍物位置是否正确；地图是否镜像 |
| 4 | 云台舵机通道 | 单独给 PWM 1、PWM 2 发命令，看哪个舵机动 |
| 5 | `MACHINE_TYPE` | 你的车为 `Mecanum` |
| 6 | 相机来源 | 无深度相机时 `DEPTH_CAMERA_TYPE=none`（走 USB 相机 `/dev/video0`） |

---

## 9. 参考

- 官方文档：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
- 官方源码：<https://github.com/Hiwonder/ClawPi>
- YDLidar SDK：<https://github.com/YDLIDAR/YDLidar-SDK>
- YDLidar ROS 2 驱动：<https://github.com/YDLIDAR/ydlidar_ros2_driver>
