# ClawPi 精简工作区（无夹爪 / 无语音 / 第三方 YDLidar X3 Pro）

本仓库是基于幻尔（Hiwonder）ClawPi 官方源码裁剪、并接入第三方激光雷达的工作区：

- 车辆：ClawPi 标准版，**无夹爪 / 无机械臂 / 无语音模块，带 1.9 英寸 LCD**；
- 保留功能：四轮麦轮底盘、摄像头云台、SLAM / 导航、雷达避障与跟随类 app；
- 第三方雷达：**YDLidar X3 Pro**，经 USB 转串口（Type-C 转接）接到树莓派，设备名固定为 `/dev/lidar`；
- 当前目标平台：树莓派 5，原生 **Ubuntu 24.04 Server + ROS 2 Jazzy**（无桌面、无 Docker）；
- 开发/历史验证平台：x86 主机，Ubuntu 22.04 + ROS 2 Humble；
- 上游仓库：<https://github.com/Hiwonder/ClawPi>；
- 官方文档：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>。

> 本目录的文档全部收拢到 **`README.md` + `ros2_ws/docs/` 下的 4 篇文档**，旧文档已整合并删除。

## 当前状态

| 项目 | 状态 |
| --- | --- |
| 源码裁剪 | 已删除机械臂 / 语音 / LLM / 示例包；LCD 显示包与 `large_models_msgs` 已恢复，详见 [workspace_description.md](ros2_ws/docs/workspace_description.md)；裁剪前备份在 `_backup_src_20261216_210257/` |
| 包数量 | `ros2_ws/src` 当前 **17 个包**：16 个 ClawPi 包（含恢复的 `lcd_display_pkg`、`large_models_msgs`）+ 第三方 `ydlidar_ros2_driver`（源码已放入 `src/`） |
| 主机编译 | 最近一次已验证：**16 个 ClawPi 包全部编译通过**（Ubuntu 22.04 + ROS 2 Humble）；`ydlidar_ros2_driver` 当时尚未编译进主机 `install/` |
| 树莓派环境 | 已装 `ros-jazzy-ros-base`、完成 ROS 2 冒烟测试（CLI + `pi_smoke_test.py` 通过）；**工作区尚未部署到树莓派，Jazzy 下全仓编译/移植待做** |
| 激光雷达 | 源码适配、udev 规则、Driver/SDK 安装脚本已完成；真机雷达出数、方向、底盘联调尚待上电验证 |
| LCD 显示 | 源码、依赖与 bringup 启动项已恢复；单独的 `image_to_lcd` / `emotion_to_lcd` / `gameplay_command_server` 节点已在主机启动验证。**官方 LCD Display Service（TCP `127.0.0.1:8765`）不在本仓库源码中**，树莓派原生环境还需另行准备该服务 |
| 已知硬件基线 | 树莓派 5 2GB、无 swap；雷达为 CP210x `10c4:ea60`（`/dev/ttyUSB0`）；基线采集时**未识别到主控板 `1a86:55d4` / `/dev/ttyACM0`**，底盘联调前需检查主控板 USB 线与供电 |

## 文档导航

| 文档 | 看什么 |
| --- | --- |
| [ros2_ws/docs/workspace_description.md](ros2_ws/docs/workspace_description.md) | 工作区结构、裁剪与修改清单、硬件接口/话题/TF 契约、环境变量、bringup / SLAM / 导航 / 云台运行命令、真机验证与已知问题 |
| [ros2_ws/docs/raspberry_pi_env.md](ros2_ws/docs/raspberry_pi_env.md) | 树莓派 Ubuntu 24.04 Server 原生环境安装（ROS 2 Jazzy）、实测硬件基线、冒烟测试、后续 Jazzy 依赖、环境类报错排查 |
| [ros2_ws/docs/feat_lidar.md](ros2_ws/docs/feat_lidar.md) | X3 Pro 适配设计、官方契约、SDK/驱动安装、udev、启动与方向验证、距离过滤、雷达类报错排查 |
| [ros2_ws/docs/host_docker_and_build.md](ros2_ws/docs/host_docker_and_build.md) | 主机开发环境、官方镜像的 Docker 用法、主机/容器/树莓派编译、部署同步命令、编译类报错排查 |

## 对应最初问题的结论

1. **树莓派装 Ubuntu 24.04 Server 是否可用？**
   - **官方不支持、未验证**：官方只交付预装 SD 镜像，软件跑在镜像内的 Docker 容器里；文档没有 Ubuntu 24.04 的安装或验证记录。
   - 本工作区改走原生路线：**Ubuntu 24.04 + ROS 2 Jazzy**（`ros-jazzy-ros-base`），环境安装与实测记录见 [raspberry_pi_env.md](ros2_ws/docs/raspberry_pi_env.md)。官方镜像 / Docker 路线见 [host_docker_and_build.md](ros2_ws/docs/host_docker_and_build.md)。
2. **激光雷达如何适配？**
   - 核心契约只有两条：发布 **`/scan_raw`**，坐标系 **`lidar_frame`**；X3 Pro 还必须用 115200 波特率、单通道等参数。当前已用 `LIDAR_REGISTRY` 把 `LIDAR_TYPE=X3PRO` 接到 `launch/include/ydlidar_x3pro.launch.py`，并提供缺失驱动包提示。
   - 安装/验证/排障见 [feat_lidar.md](ros2_ws/docs/feat_lidar.md)。
3. **如何从官方源码快速开始？**
   - 源码已裁剪为“底盘 + 雷达 + 相机 + SLAM/导航”，启动入口、环境变量、依赖安装和运行命令见 [workspace_description.md](ros2_ws/docs/workspace_description.md)；编译与同步见 [host_docker_and_build.md](ros2_ws/docs/host_docker_and_build.md)。

## 最少需要记住的契约

| 项 | 值 / 说明 |
| --- | --- |
| 雷达话题 | **`/scan_raw`**（不是 `/scan`）；`slam_toolbox`、app 和 Nav2 都只认这个名字 |
| 雷达坐标系 | **`lidar_frame`**；URDF 已定义 `base_link → lidar_link → lidar_frame`，不要另发同名静态 TF |
| 雷达设备 | **`/dev/lidar`**（udev 规则按 USB 串口芯片 VID/PID 生成） |
| 雷达型号 | `LIDAR_TYPE=X3PRO`（`X3` 也映射到同一 include） |
| 主控板设备 | **`/dev/rrc`**（CH9102，`1a86:55d4`；串口 1000000 bps） |
| 必须存在的环境变量 | `need_compile`、`MACHINE_TYPE`、`DEPTH_CAMERA_TYPE`、`LIDAR_TYPE`、`HOST`、`MASTER`（launch 直接 `os.environ[...]` 读取） |
| 雷达/主控板驱动的安装位置 | 雷达驱动必须在**同一个** ROS 2 发行版/同一 `install/` 前缀下编译；主控板驱动随工作区编译 |
| LCD 服务 | 节点通过 TCP 连接 `127.0.0.1:8765` 的 LCD Display Service；该服务不在本仓库源码中。`bringup` 会拉起 `gameplay_command_server`、`image_to_lcd`、`emotion_to_lcd` |

> ⚠️ 主机是 **22.04 + Humble**，树莓派是 **24.04 + Jazzy**。不要把主机的 `build/`、`install/` 直接拷到树莓派，也不要混用两套 Python/ROS 二进制；在目标机重新 `colcon build`。

## 一次性启动顺序（详细命令见各文档）

```bash
# 1) 树莓派：装环境（Ubuntu 24.04 + ROS 2 Jazzy）
#    见 docs/raspberry_pi_env.md

# 2) 主机 → 树莓派：同步源码与 SDK
#    见 docs/host_docker_and_build.md

# 3) 树莓派：编译 SDK、雷达驱动、安装 udev
#    见 docs/feat_lidar.md

# 4) 树莓派：编译工作区（Jazzy 移植完成后）
cd ~/ros2_ws
source /opt/ros/jazzy/setup.bash
colcon build --symlink-install --parallel-workers 2
source install/setup.bash

# 5) 每次运行前导出环境变量
export need_compile=True
export MACHINE_TYPE=Mecanum
export DEPTH_CAMERA_TYPE=none
export LIDAR_TYPE=X3PRO
export HOST=/
export MASTER=/

# 6) 启动（先只跑雷达验证，再跑 bringup / SLAM）
ros2 launch peripherals lidar.launch.py
ros2 launch bringup bringup.launch.py use_joystick:=false
ros2 launch slam slam.launch.py enable_save:=false
```

> `bringup` 现在会启动 LCD 相关节点。若本机没有运行 8765 端口的官方 LCD Display Service，日志会周期打印 `LCD service connection failed`，这不影响底盘、雷达、SLAM 启动；LCD 的单独测试与限制见 [workspace_description.md](ros2_ws/docs/workspace_description.md) 第 5.7 节。

## 目录一览

```text
ClawPi_dev_ws/
├── README.md                    # 本文件
├── ros2_ws/
│   ├── docs/                    # 4 篇工作区文档
│   ├── scripts/                 # pi_smoke_test.py、host_env_check.sh
│   ├── src/                     # 16 个 ClawPi 包 + ydlidar_ros2_driver
│   ├── build/ install/ log/     # 编译产物（主机为 Humble；不要跨机拷贝）
│   └── ...
├── YDLidar-SDK/                 # 本地 SDK 源码；树莓派上必须按 arm64 重新编译
└── _backup_src_20261216_210257/ # 裁剪前完整备份（已 .gitignore）
```

## 其他

- `YDLidar-SDK` 当前树莓派尚未编译；主机上 `/usr/local/lib/cmake/ydlidar_sdk` 已存在，但树莓派必须重新安装 SDK（x86 产物不可用）。
- 旧的树莓派体检辅助脚本已移到 `ros2_ws/scripts/host_env_check.sh`；上机前在树莓派运行 `bash ros2_ws/src/peripherals/scripts/pi_check.sh`，主机环境可用 `bash ros2_ws/scripts/host_env_check.sh` 快速检查。
- 官方源码中没有 Dockerfile / compose / 公开镜像地址；官方容器只存在于随车 SD 卡中。若要沿用官方镜像路线，先看 [host_docker_and_build.md](ros2_ws/docs/host_docker_and_build.md) 的“官方镜像与 Docker”一节。
