# 工作区说明（workspace_description）

> 适用硬件：ClawPi 无夹爪 / 无机械臂 / 无语音模块，带 1.9 英寸 LCD + 第三方 **YDLidar X3 Pro**（USB 转串口，Type-C 转接）+ 摄像头云台。
>
> 当前验证状态：
>
> - **x86 主机**（Ubuntu 22.04 + ROS 2 Humble）：16 个 ClawPi 包编译通过；
> - **树莓派 5**（Ubuntu 24.04 + ROS 2 Jazzy）：已安装 `ros-jazzy-ros-base` 并通过环境冒烟测试，**工作区尚未部署/移植，Jazzy 下的全仓编译和真机底盘/建图尚未验收**；
> - 第三方雷达的源码适配与安装脚本已完成，真机出数/方向/建图待验证；
> - LCD 显示链路（`lcd_display_pkg` + `large_models_msgs`）已恢复并接入 bringup；官方 LCD Display Service 不在本仓库源码中，本车已独立部署 8765 服务。
>
> 相关文档：
> [树莓派环境](raspberry_pi_env.md) ·
> [激光雷达 X3 Pro](feat_lidar.md) ·
> [主机、Docker 与编译](host_docker_and_build.md) ·
> [README](../../README.md)

---

## 1. 工作区结构

```text
/media/kevin/Data_2/Code/ClawPi_dev_ws/
├── README.md
├── ros2_ws/
│   ├── src/
│   │   ├── app/                      # 应用层（雷达跟随 / 巡线 / 物体追踪）
│   │   ├── bringup/                  # 最小启动入口 bringup.launch.py + startup_check
│   │   ├── calibration/              # 线速度 / 角速度标定 + imu_calib.yaml
│   │   ├── driver/
│   │   │   ├── controller/           # 里程计 + EKF + 底盘运动学（mecanum / ackermann）
│   │   │   ├── ros_robot_controller/ # 主控板串口驱动（/dev/rrc，1000000 bps）
│   │   │   ├── ros_robot_controller_msgs/
│   │   │   ├── sdk/                  # 角度工具、QMI8658 IMU、主控板 SDK
│   │   │   └── servo_controller/     # 精简版 PWM 云台控制器
│   │   ├── interfaces/               # 自定义 msg / srv
│   │   ├── large_models_msgs/        # LCD gameplay 依赖（只恢复消息包）
│   │   ├── lcd_display_pkg/          # LCD 图片/表情/功能菜单客户端与服务端
│   │   ├── navigation/               # Nav2 导航
│   │   ├── peripherals/              # 雷达 / 相机 / IMU / 手柄 / 键盘遥控
│   │   ├── road_network/             # 路网导航（部分可选功能依赖已删的 example）
│   │   ├── simulations/clawpi_description/  # URDF / mesh / robot_state_publisher
│   │   ├── slam/                     # slam_toolbox + 地图保存
│   │   └── ydlidar_ros2_driver/      # 第三方 YDLidar ROS 2 驱动源码（X3 Pro 需要）
│   ├── scripts/                      # pi_smoke_test.py、host_env_check.sh
│   ├── docs/                         # 本目录的 4 篇文档
│   ├── build/ install/ log/          # 主机当前编译产物（Humble，勿拷到树莓派）
│   └── ...
├── YDLidar-SDK/                      # SDK 源码；树莓派必须按 arm64 重新编译
└── _backup_src_20261216_210257/      # 裁剪前完整备份（.gitignore）
```

### 1.1 包清单

`ros2_ws/src` 当前有 **17 个包**：

| 包 | 作用 | 备注 |
| --- | --- | --- |
| `app` | 应用层：雷达跟随、巡线、物体追踪、手势（默认不启动） | 已改用本工作区 `interfaces` 的消息 |
| `bringup` | 统一启动入口 `bringup.launch.py` | 已裁剪为最小链路 |
| `calibration` | 线速度 / 角速度标定、`config/imu_calib.yaml` | — |
| `controller` | 轮式里程计、EKF、底盘运动学 | 依赖 `robot_localization` 等 |
| `ros_robot_controller` | 主控板串口驱动 | 等 `/dev/rrc`，1000000 bps |
| `ros_robot_controller_msgs` | 主控板消息定义 | — |
| `sdk` | 公共工具、QMI8658 IMU、主控板 SDK | 注意与本地的 `YDLidar-SDK` 不是同一个东西 |
| `servo_controller` | 精简版 PWM 云台控制器 | 仅保留云台舵机通路 |
| `interfaces` | 自定义 msg / srv | 替代被删包里的同名消息 |
| `large_models_msgs` | LCD 游戏菜单服务所需消息（`SetApiKey` 等） | 只恢复消息包；`large_models` / `large_models_examples` 仍删除 |
| `lcd_display_pkg` | LCD 图片、表情、功能菜单与 `gameplay_command_server` | 已从备份恢复并接入 bringup |
| `navigation` | Nav2 导航 | 需要已有地图 |
| `peripherals` | 雷达 / 深度相机 / USB 相机 / IMU / 手柄 / 遥控 | X3 Pro 适配在这里 |
| `road_network` | 路网导航（可选） | `yolo_node` 需恢复 `example` 包 |
| `clawpi_description` | URDF / mesh / `robot_state_publisher` | 在 `src/simulations/` 下 |
| `slam` | `slam_toolbox`、地图保存 | 消费 `/scan_raw` |
| `ydlidar_ros2_driver` | YDLidar ROS 2 驱动（第三方） | 源码已放入 `src/`，需要先安装 YDLidar-SDK |

验证状态：主机最近一次 `colcon build --symlink-install --packages-skip ydlidar_ros2_driver` 编译通过的是上表中的 **16 个 ClawPi 包**（含恢复的 `lcd_display_pkg`、`large_models_msgs`）；`ydlidar_ros2_driver` 当时尚未编译进主机 `install/`（主机 `install/` 里还没有它的目录）。在树莓派上部署后需要连同它一起编译。

更详细的一键重建命令见 [host_docker_and_build.md](host_docker_and_build.md)。

---

## 2. 裁剪范围与源码修改

### 2.1 删除的包

| 包 | 原用途 | 删除原因 |
| --- | --- | --- |
| `example` | 机械臂 / 夹爪示例集（`arm_control`、`hand_track`、`hand_trajectory`、`self_driving`、`smart_logistics`、`yolo_node` 等） | 绝大多数是机械臂 / 夹爪业务；`yolo_node` 仅供路网导航的可选分支 |
| `large_models` | LLM / Agent 节点 | 没有语音模块，也不使用云端大模型 |
| `large_models_examples` | LLM 示例 | 同上 |
| `xf_mic_asr_offline` | 讯飞离线语音唤醒 / 识别 | 没有语音模块 |
| `xf_mic_asr_offline_msgs` | 语音模块消息包 | 同上；删除后无包依赖 |
| `driver/servo_controller_msgs` | `ServosPosition` / `ServoState` / `ServoStateList` / `ServoPosition` | 原供机械臂 / 夹爪的 `/servo_controller` 话题；删除后无依赖 |

另外删除了 `ros2_ws/src/app/launch/llm_app.launch.py`。

> 2026-12-19 更新：为恢复 LCD 功能，`lcd_display_pkg` 已从裁剪前备份恢复到 `ros2_ws/src/`；其依赖 `large_models_msgs` 也作为**仅消息包**恢复。完整的 `large_models` / `large_models_examples` 仍删除。

> **`servo_controller_msgs` 与云台无关（易混淆）**：摄像头云台相关节点（`app/app/lidar_controller.py`、`startup_check`、`init_pose`、`peripherals/joystick_control.py`）都是直接向 `/ros_robot_controller/pwm_servo/set_state` 发 `ros_robot_controller_msgs/SetPWMServoState`。因此删掉 `servo_controller_msgs` 不影响云台。

裁剪前完整备份：`/media/kevin/Data_2/Code/ClawPi_dev_ws/_backup_src_20261216_210257/`。

### 2.2 `bringup`（最小启动）

`ros2_ws/src/bringup/launch/bringup.launch.py` 拉起：

**底盘 controller + 相机 depth_camera + 雷达 lidar + LCD（gameplay_command_server / image_to_lcd / emotion_to_lcd）+ 可选 joystick / rosbridge / web_video_server**。

移除的 include（对应包已删）：`arm_hand_control`、`body_control`、`face_track`、`color_track_pick`、`vocal_detect`、`agent_process`、`tts_node`、`lm_app`、`startup_check`、`start_app`。

新增可选 launch 参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `use_rosbridge` | `true` | rosbridge_server（Web 前端 / 远程调试用） |
| `use_web_video` | `true` | web_video_server（浏览器看图） |
| `use_joystick` | `true` | 手柄节点（需要 `/dev/input/js0`） |

无手柄时使用 `use_joystick:=false`；无对应软件包或不需要远程 Web 时使用 `use_rosbridge:=false use_web_video:=false`。

`ros2_ws/src/bringup/bringup/startup_check.py` 的变化：删除对 `/llm_control/init_finish` 的等待（原先最长阻塞 120 s）；保留等待 `/ros_robot_controller/init_finish`、蜂鸣、把 PWM 1/2 归中到 1500。**该节点目前未被任何 launch 拉起**（上游也只在 app 流程里用）。

### 2.3 `app`

- `app/app/line_following.py`、`app/app/object_tracking.py`：
  `from large_models_msgs.srv import SetString` → `from interfaces.srv import SetPoint, SetFloat64, SetString`。
  （`SetString` 的字段定义一致：`string data` / `bool success` / `string message`。）
- `app/package.xml`：移除对已删包 `large_models_examples` 的依赖；为恢复 LCD，重新加入 `lcd_display_pkg` 的 `exec_depend`。
- `app/launch/start_app.launch.py` 中的 `hand_gesture_node_launch` 保持注释；

### 2.4 `servo_controller`（云台专用）

原版同时包含「PWM 舵机 + 总线舵机 + 机械臂 JointTrajectoryController」。当前版本：

- 节点 `pwm_servo_controller`；
- 订阅 `/joint_controller`（`sensor_msgs/JointState`，弧度），发布 `~/joint_states`；
- 发布 `pwm_command`（launch 中 remap 到 `/ros_robot_controller/pwm_servo/set_state`）；
- 参数 `joints.<name>.{id, init, min, max, angle_range}`（支持嵌套 YAML）；
- 删除 `joint_trajectory_action_controller.py`、`pwm_servo_control.py`；
- `package.xml` 依赖精简为 `rclpy / sensor_msgs / ros_robot_controller_msgs / std_srvs`。

配置 `driver/servo_controller/config/servo_controller.yaml` 当前为：

```yaml
servo_pitch: {id: 1, init: 1800, min: 1000, max: 2000, angle_range: 180}
servo_yaw:   {id: 2, init: 1500, min: 800,  max: 1900, angle_range: 180}
```

即沿用上游 `face_track` 约定：**通道 1 = 俯仰（pitch），通道 2 = 左右（yaw）**。如果实车发现哪个通道对应哪个关节运动不符，改 YAML 中的 `id` 即可；这一点仍需要上电确认。

### 2.5 `road_network`

- `road_network/road_network/road_network.launch.py`：修复原厂 bug —— 编译分支用 `get_package_share_directory('large_models_examples')` 解析自己的 include 路径，现改为指向 `road_network` 自身；非编译分支的 controller 路径改为 `src/driver/controller`。
- `road_network/road_network/include/*.launch.py`：变量名 `large_models_example_package_path` → `road_network_package_path`。
- `yolo_node` 定义保留，但它所属的 `example` 包已删除；仅当 `use_yolo_detect:=true` 时才需要恢复 `example` 包。

### 2.6 修复的两个原厂 bug

| 位置 | 问题 | 修复 |
| --- | --- | --- |
| `driver/controller/config/init_pose.yaml` | YAML 把 `id1..id4` 直接写在 `ros__parameters` 下，而 `init_pose.py` 读取 `get_parameters_by_prefix('servo')` 后再取 `pulse['duration']` / `pulse['id1']`，启动即 `KeyError` | 改为 `duration:` + 嵌套 `servo: {id1..id4}` |
| `driver/servo_controller/config/servo_controller.yaml` | 原厂是 6 轴 `joint1..joint6` + `arm_controller` / `gripper_controller`，本车没有机械臂 | 改为 `servo_pitch`（id 1）+ `servo_yaw`（id 2） |

### 2.7 LCD 显示链路（已恢复）

实物带 1.9 英寸、170×320 的 LCD。官方 LCD 软件是 C/S 结构：本仓库中的 ROS 节点通过 TCP JSON 连接 `127.0.0.1:8765` 的 **LCD Display Service**；该服务本身不在 GitHub 源码仓库中，而是随官方镜像的宿主机系统提供。

本次恢复的内容：

- `ros2_ws/src/lcd_display_pkg`：从裁剪前备份恢复，包含 `image_to_lcd`、`emotion_to_lcd`、`lcd_display_bridge`、`gameplay_command_server`、功能菜单及三个 launch 文件；
- `ros2_ws/src/large_models_msgs`：只恢复消息包。`lcd_display_pkg/lcd_display_pkg/gameplay_services.py` 依赖 `large_models_msgs.srv.SetApiKey`；完整的 `large_models` / `large_models_examples` 仍删除；
- `ros2_ws/src/bringup/launch/bringup.launch.py`：恢复 `gameplay_command_server` 节点，以及 `image_to_lcd.launch.py`、`emotion_to_lcd.launch.py` 两个 include；`image_to_lcd` 增加 `debug:=false`（避免重复启动 depth_camera），其余沿用原厂参数；
- `ros2_ws/src/app/package.xml`、`ros2_ws/src/bringup/package.xml`：恢复 `lcd_display_pkg` 的 `exec_depend`。

启动语义与限制：

- `image_to_lcd.launch.py` 默认 `image_topic=/image_raw`、`image_type=raw`、`start=false`，直接显示相机画面；`start=true`（bringup 采用）会先等待 `/image_to_lcd/set_running`，并由启动应用通过 `/image_to_lcd/set_image_topic` 指定画面 topic。
- 原厂 bringup 的图片 topic 是 `/image_result/compressed`（compressed），该 topic 原本由已删除的 `example` / `large_models_examples` 中节点发布；当前保留的 app 节点只发布各自命名空间下的 raw `~/image_result`。所以**不加适配时 LCD 不会自动显示 app 的处理结果**；可用 `set_image_topic` 指向 raw 话题，或直接显示 `/image_raw`。
- `gameplay_command_server` 监听 `127.0.0.1:8766`；功能菜单项（face/arm/body/LLM/exit）依赖已删除的包。语音模块缺失，`emotion_to_lcd` 仍可启动，但没有语音输入时不会产生语音情绪。
- `lcd_display_bridge` 仍在包内，但原厂 bringup 也不启动它。
- 树莓派裸装 Ubuntu 24.04 时，官方 8765 服务不在工作区，需要另行准备（例如从官方镜像提取服务端或自行实现）；仅有客户端节点时日志会连接失败，不阻塞底盘/雷达/SLAM。
- `peripherals/peripherals/image_to_lcd.py`（旧版节点，`peripherals/setup.py` 仍注册其入口）目前没有任何 bringup 启动它；当前使用 `lcd_display_pkg` 版本。
- LCD 节点需要 `cv_bridge`，安装见 4.1；`large_models_msgs` 是自建消息包，需要与工作区一起编译。

---

## 3. 硬件接口与运行契约（设计说明）

### 3.1 设备清单

| 功能 | 接口 / 驱动 | 固定设备名 | 说明 |
| --- | --- | --- | --- |
| 底盘主控板 | CH9102，VID:PID `1a86:55d4` | **`/dev/rrc`** | `ros_robot_controller` 以 1000000 bps 打开；缺少规则或主控板未供电时会一直等待 |
| 激光雷达 | CP210x，VID:PID `10c4:ea60`（实际值以 `lsusb` 为准） | **`/dev/lidar`** | 115200 bps；规则见 `peripherals/scripts/lidar.rules` |
| IMU | QMI8658，I2C bus 1 | `/dev/i2c-1` | 节点参数 `qmi8658_bus: 1`；初始化失败会回退，见 `driver/sdk/sdk` |
| 相机 | USB（`DEPTH_CAMERA_TYPE=none` 时走 `usb_cam`） | `/dev/video0` | 实测另有 `/dev/video1` 和 Pi 编解码节点 |
| LCD | 官方 LCD Display Service（TCP JSON） | `127.0.0.1:8765` | 1.9 英寸 170×320；`303a:4001 CH32V307 USB Display` 已实测确认；服务端不在本仓库 |
| 云台 | 主控板 PWM 通道 1/2 | 通过 `/ros_robot_controller/pwm_servo/set_state` | 通道分配仍待实车确认 |
| 手柄 | 可选 | `/dev/input/js0` | 当前基线无手柄；启动时用 `use_joystick:=false` |

树莓派 5 的 USB-C 口是供电口，雷达 USB 转串口数据线必须插在 USB-A 口（或经过有源 Hub）。实测雷达已经以 `/dev/ttyUSB0` 被系统识别。

> 本车使用 ttyAMA0，USB 串口缺失不代表底盘离线。部署前核对 /dev/rrc 和串口控制台，见[实测记录](raspberry_pi_env.md#clawpi-test)。

### 3.2 话题 / TF 契约

```
/ydlidar_ros2_driver_node ── /scan_raw (frame_id: lidar_frame) ──┬─► slam_toolbox (scan_topic: scan_raw)
                                                                 ├─► app/lidar_controller
                                                                 └─► navigation (Nav2)

base_footprint ──► base_link ──► lidar_link ──► lidar_frame     （URDF / robot_state_publisher）
```

- 雷达驱动必须最终输出 **`/scan_raw`**，坐标系必须是 **`lidar_frame`**；不要往 `/scan` 发，否则 SLAM 和 app 收不到。
- `slam_toolbox` 的配置在 `slam/config/slam.yaml`（`scan_topic: scan_raw`、`max_laser_range: 12.0`、`resolution: 0.05`、`mode: mapping`、`base_frame: base_footprint`）。
- 无需也不应该另发 `base_link → lidar_frame` 的静态 TF；URDF 已经定义该链：
  - `simulations/clawpi_description/urdf/mecanum.xacro:82-94`：`lidar_joint`（xyz `-0.0324356036880564 0 0.118832653914495`，rpy 0）+ `lidar_frame_joint`（单位变换）。
  - `simulations/clawpi_description/urdf/lidar.urdf.xacro` 也定义了 `lidar_link → lidar_frame` 的固定关节。
  - 两个 `rpy` 都是 0，因此扫描角等于车体相对角：**+x 车头 = 0°，左侧 = +90°，右侧 = −90°**。
- 里程计：`/odom_raw` 由 `odom_publisher` 发布；EKF 融合 `/odom_raw`、`/imu`、`/odom_rf2o` 得到 `/odom`。`ekf.yaml` 里配置了 `odom1: odom_rf2o`，但 `rf2o_laser_odometry.launch.py` **没有**被 controller 默认拉起；如要使用需安装 `rf2o_laser_odometry` 后手动启动。
- `laser_filters` 节点在 `lidar.launch.py` 中构造但**未启用**（最后一行被注释）；`/scan` 链目前不存在。启用滤波的细节见 [feat_lidar.md](feat_lidar.md)。
- app 对 `/vocal_detect/wakeup` 的等待已无发布者，这是静默等待，不影响启动。
- LCD：`lcd_display_pkg` 的 `image_to_lcd` / `emotion_to_lcd` 通过 TCP JSON 连接 `127.0.0.1:8765` 的 LCD Display Service；`gameplay_command_server` 监听 `127.0.0.1:8766`。原厂 `/image_result/compressed` 的发布者已随 example / large_models_examples 删除（见 2.7）。

### 3.3 必须导出的环境变量

所有相关 launch 都用 `os.environ[...]` **硬读取**，缺失会直接 `KeyError` 退出。写入 `~/.bashrc` 或每次启动前导出：

```bash
export need_compile=True          # True：使用 install/share 路径；False：走 /home/ubuntu/ros2_ws/src 硬编码路径
export MACHINE_TYPE=Mecanum       # 四轮麦轮底盘
export DEPTH_CAMERA_TYPE=none     # none = USB 相机；ascamera / aurora = 厂商深度相机
export LIDAR_TYPE=X3PRO           # 本项目 YDLidar X3 Pro
export HOST=/                     # '/' 表示不加命名空间
export MASTER=/                   # 与 HOST 一致
```

> 官方镜像中这些变量通常由桌面上的 Robot System Configuration Tool 写入；自行搭环境时手动导出，或写进 `~/.bashrc`。

---

## 4. 启动前准备

### 4.1 ROS 依赖

以下命令适用于发行版前缀 `$ROS_DISTRO`（树莓派 Jazzy，主机 Humble）；先 `source /opt/ros/$ROS_DISTRO/setup.bash` 让变量有值。Jazzy 上已验证可用的包清单见 [raspberry_pi_env.md](raspberry_pi_env.md) 第 6 节。

```bash
source /opt/ros/$ROS_DISTRO/setup.bash
sudo apt update
sudo apt install -y \
  ros-$ROS_DISTRO-robot-localization \
  ros-$ROS_DISTRO-usb-cam \
  ros-$ROS_DISTRO-rosbridge-server \
  ros-$ROS_DISTRO-web-video-server \
  ros-$ROS_DISTRO-laser-filters \
  ros-$ROS_DISTRO-teleop-twist-joy \
  ros-$ROS_DISTRO-slam-toolbox \
  ros-$ROS_DISTRO-nav2-bringup \
  ros-$ROS_DISTRO-navigation2 \
  ros-$ROS_DISTRO-joy \
  ros-$ROS_DISTRO-nav2-map-server \
  ros-$ROS_DISTRO-cv-bridge \
  ros-$ROS_DISTRO-imu-complementary-filter
```

- 主机当前缺失（旧记录）：`robot_localization`、`usb_cam`、`rosbridge_server`、`web_video_server`、`laser_filters`、`rf2o_laser_odometry`、`imu_calib`、`imu_complementary_filter`；`slam_toolbox`、`nav2_bringup`、`joy`、`cv2`、`nav2_map_server` 已有。
- `rf2o_laser_odometry` 为可选：`sudo apt install ros-$ROS_DISTRO-rf2o-laser-odometry`。**Jazzy arm64 主源无此包**，当前也不默认启动，不影响底盘 + SLAM。
- **Jazzy 缺口（重要）**：`controller.launch.py` 会 include `peripherals/launch/imu_filter.launch.py`，后者启动 `imu_calib/apply_calib` 和 `imu_complementary_filter/complementary_filter_node`，并读取 `calibration/config/imu_calib.yaml`（文件存在）。已核对 Jazzy arm64 主源：`ros-jazzy-imu-calib` **不存在**，`ros-jazzy-imu-complementary-filter` **可安装**；在树莓派上跑底盘前需源码编译 `imu_calib`，或临时改写 `controller.launch.py` 绕过这条 IMU 滤波链。
- 树莓派系统级 Python/串口依赖（`python3-serial`、`python3-smbus2`、`python3-numpy`、`python3-yaml`、`python3-opencv`、`joystick`）见 [raspberry_pi_env.md](raspberry_pi_env.md)。
- LCD 节点依赖 `ros-$ROS_DISTRO-cv-bridge`（已列入上面清单）；官方 LCD Display Service 不在 ROS 包内，见 2.7。

### 4.2 udev 规则

```bash
cd ~/ros2_ws

# 雷达 /dev/lidar + 摄像头等规则；peripherals 版 99-ttyACM0.rules 里带 SYMLINK+="rrc"
sudo bash src/peripherals/scripts/create_udev_rules.sh

# 串口权限（重新登录 SSH 后生效）
sudo usermod -aG dialout $USER
```

注意：`ros_robot_controller/scripts/` 下也有一份同名 `99-ttyACM0.rules`，但其内容**不含** `SYMLINK+="rrc"`；不要在后执行它去覆盖 peripherals 版的规则。安装后确认：

```bash
grep -n 'SYMLINK' /etc/udev/rules.d/99-ttyACM0.rules
sudo udevadm control --reload-rules && sudo udevadm trigger
ls -l /dev/rrc /dev/lidar
```

尚未配置雷达规则时才用 `peripherals/scripts/create_udev_rules.sh`；只想安装主控板规则时，用带 `SYMLINK+="rrc"` 的那个文件安装。`/dev/rrc` 不出现时优先检查：主控板是否被系统识别、规则是否被后安装的版本覆盖、是否重新插拔/重载 udev。

### 4.3 首次编译 / 增量编译

主机编译细节和环境见 [host_docker_and_build.md](host_docker_and_build.md)。树莓派上（Jazzy 移植完成后）使用：

```bash
cd ~/ros2_ws
source /opt/ros/jazzy/setup.bash
colcon build --symlink-install --parallel-workers 2
source install/setup.bash
```

- `--symlink-install` 下改 Python 代码通常无需重编；修改 `setup.py` / `package.xml` / 新增文件时才需要重跑 `colcon build`。
- 2GB 内存的树莓派建议 `--parallel-workers 2`（必要时 1），并先按 [raspberry_pi_env.md](raspberry_pi_env.md) 加 swap。
- 当前源目录包含 `ydlidar_ros2_driver`；若它的 SDK 依赖未安装，全仓编译会因 `find_package(ydlidar_sdk REQUIRED)` 失败。先按 [feat_lidar.md](feat_lidar.md) 编译安装 SDK。

---

## 5. 完整运行命令

> 下面的命令均以树莓派为目标；主机/容器中把 `/opt/ros/jazzy` 换成对应的发行版路径。

### 5.1 只跑底盘 + 雷达（bringup）

先启动所有基础节点：

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash
export need_compile=True
export MACHINE_TYPE=Mecanum
export DEPTH_CAMERA_TYPE=none
export LIDAR_TYPE=X3PRO
export HOST=/
export MASTER=/

# 无手柄、无需 Web 时：
ros2 launch bringup bringup.launch.py \
  use_rosbridge:=false use_web_video:=false use_joystick:=false
```

雷达单独调试时不要和 bringup 同时启动两个雷达驱动；先用 `peripherals` 单独验证，再停掉它启动 bringup（bringup 会自己带起雷达）。

另开终端验证：

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash

ros2 topic hz /scan_raw                      # 雷达：X3 Pro 约 4~8 Hz
ros2 topic hz /odom_raw                      # 轮式里程计
ros2 topic hz /odom                          # EKF 输出（需 robot_localization）
ros2 topic echo /imu --once                  # IMU
ros2 topic echo /ros_robot_controller/imu_raw --once --field header.frame_id

ros2 run tf2_ros tf2_echo base_footprint lidar_frame   # 应看到约 (-0.032, 0, 0.119) 的平移
ros2 run tf2_tools view_frames                          # 期望 base_footprint → base_link → lidar_link → lidar_frame
```

底盘运动测试（`/controller/cmd_vel` 由 `odom_publisher_node.py` 订阅）：

```bash
# 前进 2 秒后发零速停住
timeout 2 ros2 topic pub -r 10 /controller/cmd_vel geometry_msgs/msg/Twist '{linear: {x: 0.08}}'
ros2 topic pub --once /controller/cmd_vel geometry_msgs/msg/Twist '{}'

# 转向测试
timeout 2 ros2 topic pub -r 10 /controller/cmd_vel geometry_msgs/msg/Twist '{angular: {z: 0.3}}'
ros2 topic pub --once /controller/cmd_vel geometry_msgs/msg/Twist '{}'
```

判定：

- bringup 日志里没有“雷达驱动缺失”，`/scan_raw` 正常出数；
- `tf2_echo` 有输出，`/odom` 有数据；
- 发 Twist 时车轮有响应（同时车轮应无打滑/被架起）。SSH 下不要用 `teleop_key_control.launch.py` 来测底盘：它依赖 `xterm -e`，需要有 `DISPLAY`（VNC 桌面里才有效）。

### 5.2 SLAM 建图

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash
export need_compile=True
export MACHINE_TYPE=Mecanum
export DEPTH_CAMERA_TYPE=none
export LIDAR_TYPE=X3PRO
export HOST=/
export MASTER=/

ros2 launch slam slam.launch.py enable_save:=false
```

它实际做的：

1. `slam/launch/include/robot.launch.py`，启动 controller（底盘串口、URDF、odom）、depth_camera、lidar、joystick（`use_joy` 默认 `true`）和 robot_state_publisher；
2. **延时 10 s** 后启动 `slam_toolbox/sync_slam_toolbox_node`；
3. SLAM 参数来自 `slam/config/slam.yaml`：`scan_topic: scan_raw`、`max_laser_range: 12.0`、`resolution: 0.05`、`mode: mapping`、`base_frame: base_footprint`。

`robot.launch.py` 默认的 `use_joy:=true` 会让没有手柄的车上出现 joystick 节点报错，但不影响底盘/雷达/SLAM；当前 `slam.launch.py` 没有把 `use_joy` 暴露出来。若要彻底禁用，可单独启动 `ros2 launch slam launch/include/robot.launch.py use_joy:=false`，或按需改 launch 文件。

另开终端验证：

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash

ros2 topic list | grep -E 'map|scan_raw'
ros2 topic hz /map
ros2 topic echo /map --once --field info.width
ros2 topic echo /map --once --field info.height
```

低速走一小圈（地图的 width/height 应增长）：

```bash
timeout 3 ros2 topic pub -r 10 /controller/cmd_vel geometry_msgs/msg/Twist '{linear: {x: 0.08}}'
ros2 topic pub --once /controller/cmd_vel geometry_msgs/msg/Twist '{}'
```

可视化（树莓派没有安装 RViz；可在 VNC/桌面环境或安装 `ros-jazzy-rviz2` 后使用）：

```bash
ros2 launch slam rviz_slam.launch.py
# 或：
rviz2 -d $(ros2 pkg prefix slam)/share/slam/rviz/slam.rviz
```

保存地图（两种方式）：

```bash
# 方式 1：官方 map_save 节点。注意 slam/slam/map_save.py 硬编码了
#         `cd ~/ros2_ws/src/slam/maps && ... map_saver_cli -f "map_01"`，会覆盖 map_01
ros2 run slam map_save
ros2 service call /slam_toolbox/save_map slam_toolbox/srv/SaveMap "{name: {data: map_01}}"

# 方式 2：直接 map_saver（推荐，不覆盖已有地图）；需要 nav2_map_server
cd ~/ros2_ws/src/slam/maps
ros2 run nav2_map_server map_saver_cli -f my_map \
  --ros-args -p map_subscribe_transient_local:=true
```

⚠️ `slam/slam/map_save.py` 里硬编码了 `cd ~/ros2_ws/src/slam/maps` 和文件名 **`map_01`**，所以会覆盖官方示例地图 `map_01.pgm` / `map_01.yaml`。想保留示例地图，先备份或直接用方式 2。

键盘遥控：

```bash
ros2 launch peripherals teleop_key_control.launch.py
```

它需要在有 `DISPLAY` 的桌面（或 VNC）里启动；纯 SSH 下改用上面的 `ros2 topic pub` 发送 `/controller/cmd_vel`。

### 5.3 导航（需要已有地图）

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash
export need_compile=True MACHINE_TYPE=Mecanum DEPTH_CAMERA_TYPE=none LIDAR_TYPE=X3PRO HOST=/ MASTER=/

ros2 launch navigation navigation.launch.py map:=map_01
```

- `map` 会从 `$(ros2 pkg prefix slam)/share/slam/maps/<map>.yaml` 取；保存的新地图也要放到这里。
- 导航内部同样先拉起 `slam/launch/include/robot.launch.py`，再延时 10 s 启动 Nav2。
- 需要 Nav2 相关包（`ros-$ROS_DISTRO-navigation2`、`ros-$ROS_DISTRO-nav2-bringup`）。
- `HOST` 与 `MASTER` 必须已导出，否则 `navigation.launch.py` 会 `KeyError`。

### 5.4 app 层（基于雷达）

```bash
ros2 launch app start_app.launch.py
# 或单独启动某一个节点（debug=true 时连带起 controller + lidar）
ros2 launch app lidar_node.launch.py debug:=true
```

- app 节点订阅 `/scan_raw`；`/vocal_detect/wakeup` 已无发布者，属于静默等待，不影响启动。
- `hand_gesture_node_launch` 保持注释；`hand_gesture.py` 依赖 `mediapipe` 与 `/hand_trajectory/*`（后者由保留的 `hand_trajectory_node.py` 提供，但属于机械臂手势业务）。
- 依赖相机/视觉的应用在树莓派上需安装 `python3-opencv` 等。

### 5.5 摄像头云台

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash
export need_compile=True

ros2 launch servo_controller servo_controller.launch.py
# 启动日志应出现：joints: servo_pitch(id=1), servo_yaw(id=2)

# 手动控制（弧度，约 ±1.57）
ros2 topic pub --once /joint_controller sensor_msgs/msg/JointState \
  "{name: [servo_yaw], position: [0.5]}"
```

- 云台通道 **1 = 俯仰、2 = 左右**（沿用上游 `face_track` 约定），待实车确认。
- 若某个关节不动或方向不对，改 `driver/servo_controller/config/servo_controller.yaml` 里的 `id`。
- ⚠️ `startup_check` 与 `ros_robot_controller_node.init_arm()` 在上电时都会把 PWM 1~4 归中一次，属正常行为。

### 5.6 雷达独立启动

见 [feat_lidar.md](feat_lidar.md)（包含 SDK/驱动安装、udev、`ros2 launch peripherals lidar.launch.py`、数据点探针和方向校正）。

### 5.7 LCD 显示

官方 LCD Display Service 不在本仓库（见 2.7），先确认它在 `127.0.0.1:8765` 运行；通过 bringup 启动的 `gameplay_command_server` 会在 8766 监听，单独测试时不要重复启动它：

```bash
python3 - <<'PY'
import socket
for port in (8765, 8766):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=1).close()
        print(port, "OK")
    except OSError as exc:
        print(port, "FAIL", exc)
PY
```

单独测试三个节点（先执行 `source /opt/ros/jazzy/setup.bash` 和 `source ~/ros2_ws/install/setup.bash`）：

```bash
# 图片转发：默认 debug:=true 会顺带启动 depth_camera，订阅 /image_raw，start=false 立即运行
ros2 launch lcd_display_pkg image_to_lcd.launch.py

# 仅测试图片节点而不重复启动相机（bringup 已启动相机时使用）
ros2 launch lcd_display_pkg image_to_lcd.launch.py debug:=false

# 表情节点（无语音模块时不会收到语音事件）
ros2 launch lcd_display_pkg emotion_to_lcd.launch.py

# 游戏菜单命令服务（TCP 8766）
ros2 run lcd_display_pkg gameplay_command_server
```

在 bringup 中 `image_to_lcd` 以 `start=true` 等待，图片源默认是已删除节点发布的 `/image_result/compressed`。要显示当前 app 的原始图像（例如巡线结果），在 bringup 运行时执行：

```bash
# 切换图片 topic（raw）
ros2 service call /image_to_lcd/set_image_topic interfaces/srv/SetString \
  "{data: /line_following/image_result}"

# 开始发送
ros2 service call /image_to_lcd/set_running std_srvs/srv/SetBool "{data: true}"
```

`/object_tracking/image_result` 同理；也可以切回相机原始画面 `/image_raw`。若改用 `start=false` 的独立 launch，需直接用 `image_topic:=/line_following/image_result image_type:=raw` 启动。当前 app 的节点名就是 `line_following` / `object_tracking`，因此其相对话题分别是 `/line_following/image_result`、`/object_tracking/image_result`。

> 没有 8765 服务时，`image_to_lcd` / `emotion_to_lcd` 会持续打印连接失败，但不会影响底盘、雷达和 SLAM。功能菜单依赖的 example / large_models 节点已删除，选中菜单项会报服务不可用。

---

## 6. 真机验证清单

按以下顺序做，前面的问题不要留到后面：

| 步骤 | 验证项 | 命令 / 依据 | 通过标准 |
| --- | --- | --- | --- |
| 1 | Ubuntu / ROS 版本 | [raspberry_pi_env.md](raspberry_pi_env.md) | 记录发行版；当前树莓派为 24.04 + Jazzy |
| 2 | 雷达 USB 识别 | `lsusb`；`udevadm info -a -n /dev/ttyUSB0 \\| grep -E 'idVendor\\|idProduct'` | 出现 CP210x（`10c4:ea60` 等），tty 存在 |
| 3 | `/dev/lidar` | `ls -l /dev/lidar` | 指向雷达 tty，`dialout` 可读 |
| 4 | YDLidar SDK | `ls /usr/local/lib/cmake/ydlidar_sdk` | 已安装（`sudo ldconfig` 后） |
| 5 | 雷达驱动包 | `ros2 pkg prefix ydlidar_ros2_driver` | 有输出 |
| 6 | 分发分支 | 启动日志 / 安装后的 `lidar.launch.py` grep `LIDAR_REGISTRY` | 选中 `ydlidar_x3pro.launch.py` |
| 7 | `/scan_raw` 数据 | `ros2 topic hz/echo` | 4–8 Hz、`lidar_frame`、−π~π、0.1~8.0 m |
| 8 | 方向正确 | 前方/左侧障碍探针 | 前 = 0°，左 = +90° |
| 9 | TF | `ros2 run tf2_ros tf2_echo base_footprint lidar_frame` | 有输出，位姿与 URDF 一致 |
| 10 | 底盘运动 | 第 5.1 节 Twist 点动 | 轮子转、`/odom` 更新 |
| 11 | 建图 | 第 5.2 节 `/map` | 有数据，移动后地图更新 |
| 12 | 供电 | `vcgencmd get_throttled` | `0x0`；bit 0 = 当前欠压，bit 16 = 曾经欠压 |
| 13 | 主控板 | `lsusb`、`ls -l /dev/rrc` | 出现 `1a86:55d4` 且 `/dev/rrc` 存在 |
| 14 | LCD 服务 / 显示 | 5.7 节端口探测；单独启动 `image_to_lcd` | 8765 可达，屏幕有画面（本车已部署，Jazzy 客户端待测） |
| 15 | 容器可见设备（仅官方镜像路线） | 容器内 `ls -l /dev/lidar /dev/rrc` | 可见（见 [host_docker_and_build.md](host_docker_and_build.md)） |

温度 / 功耗监控：

```bash
vcgencmd get_throttled    # 0x0 正常；bit0=当前欠压，bit16=曾欠压
vcgencmd measure_temp
cat /sys/class/thermal/thermal_zone0/temp   # 毫摄氏度（vcgencmd 不可用时）
```

雷达 + 底盘同时运行时出现 `throttled` 非 0，先怀疑供电不足，再排查软硬件。

---

## 7. 已知问题与未验证事项

1. **`road_network` 的 `yolo_node` 依赖已删除的 `example` 包**；默认 `use_yolo_detect:=false` 不受影响，要用需先恢复 `example`。
2. **`app/app/hand_gesture.py`** 依赖 `mediapipe` 与 `/hand_trajectory/*`；`hand_gesture` 在 `start_app.launch.py` 中已注释，不影响默认启动。
3. **`app/app/hand_trajectory_node.py`** 里的 `import sdk...` 是本工作区的 `driver/sdk` 包，不是 `YDLidar-SDK`，不要混淆。
4. **`--symlink-install`**：改 Python 无需重编；改 `setup.py` / `package.xml` / 新增文件需要重编。主机 `install/` 当前还残留已删除包的构建目录（如 `servo_controller_msgs`），如果需要干净环境，删除 `build/ install/ log/` 后重编。
5. **官方脚本** `slam.sh` / `navigation.sh` / `start_node.sh` 使用 `gnome-terminal` + `zsh` + `sudo systemctl stop start_app_node.service`，面向官方镜像（容器内 `ubuntu` 用户）；在当前环境请使用本文的命令，不要直接跑这些脚本。
6. **官方镜像的系统/ROS 版本并未公开说明**；22.04 / Humble 是基于依赖和源码风格的推断。当前树莓派使用 24.04 + Jazzy，属于自行维护路线，不是官方支持组合。
7. **`DEFAULT_BOARD_DEVICE = /dev/rrc`**：`ros_robot_controller` 启动时反复等待该串口；未插主控板会一直打印 `waiting for board serial device to be released: /dev/rrc`。
8. **`imu_filter` 在 Jazzy 上缺包**：已核对 Jazzy arm64 主源，`imu_calib` 缺包（会阻塞 `controller.launch.py` / bringup，需源码编译或绕过 IMU 滤波链）；`imu_complementary_filter` 可用 apt 安装。
9. **云台通道映射**：1 = 俯仰、2 = 左右是暂定约定，尚未实车确认。
10. 本车使用 ttyAMA0，USB 串口缺失不代表底盘离线。部署前核对 /dev/rrc 和串口控制台，见[实测记录](raspberry_pi_env.md#clawpi-test)。
11. **雷达真机数据 / 方向 / SLAM 联调** 尚未完成，必须按 [feat_lidar.md](feat_lidar.md) 验证。
12. **`ROS_DISTRO` 与路径**：主机为 Humble（22.04），树莓派为 Jazzy（24.04）。不要把主机的 `build/`、`install/` 直接拷贝到树莓派。
13. **LCD 显示服务不在本仓库**：官方 8765 的 LCD Display Service 随官方镜像的宿主机系统提供；本工作区恢复的 `lcd_display_pkg` 是客户端侧。裸 Ubuntu 24.04 上只有客户端节点时日志会连接失败，不阻塞其他节点。
14. **LCD 图像源默认无发布者**：bringup 的 `image_to_lcd` 仍使用 `/image_result/compressed`（compressed），该 topic 原本由已删除的 example / large_models_examples 节点发布；当前 app 只发布各自命名空间下的 raw `~/image_result`。可用 `/image_to_lcd/set_image_topic` 指向 `/line_following/image_result`、`/object_tracking/image_result` 或 `/image_raw`。
15. **LCD 菜单功能 / 语音不完整**：功能菜单依赖已删除的 example / large_models 节点，语音模块缺失；`lcd_display_bridge` 仍保留但未被 bringup 启动；`peripherals/peripherals/image_to_lcd.py` 是未使用的旧节点。

---

## 8. 参考

- 官方用户手册：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
- 官方源码：<https://github.com/Hiwonder/ClawPi>
- YDLidar SDK：<https://github.com/YDLIDAR/YDLidar-SDK>
- YDLidar ROS 2 驱动：<https://github.com/YDLIDAR/ydlidar_ros2_driver>
- 工作区其他文档：[树莓派环境](raspberry_pi_env.md)、[X3 Pro 雷达](feat_lidar.md)、[主机/Docker/编译](host_docker_and_build.md)
