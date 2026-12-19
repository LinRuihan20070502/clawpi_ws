# YDLidar X3 Pro 接入 ClawPi（Type-C → 树莓派）

> 适用：ClawPi 标准版（无夹爪 / 无语音模块），第三方 YDLidar **X3 Pro** 通过
> Type-C 转串口接入树莓派，工作空间为 `ros2_ws`。
>
> 本文的“结论”来自两方面：**官方文档 / 官方源码** 确认的契约，以及 **本工作区的实际改动**。
> 凡是需要上电实测才能确认的，都标了 ⚠️ 待实车确认。
>
> 版本无关的部分（包结构、启动流程、云台等）见 [ClawPi_裁剪工作区说明.md](./ClawPi_裁剪工作区说明.md)。

---

## 0. 一分钟结论

| 问题 | 结论 |
| --- | --- |
| `LIDAR_TYPE` 填什么 | **`X3PRO`**（`X3` 同样映射到 X3 Pro 的 include 文件） |
| 雷达输出话题 | **`/scan_raw`**（SLAM 与 app 都只认这个名字，不是 `/scan`） |
| `frame_id` | **`lidar_frame`**（URDF 已定义 `base_link → lidar_link → lidar_frame`，不要再另发静态 TF） |
| 设备节点 | **`/dev/lidar`**（udev 规则由 VID/PID 生成，原厂那套按 USB 拓扑写死的规则不能直接用） |
| 波特率 | **115200**（X3 Pro），**不是** G4 的 230400 |
| 驱动包 | **`ydlidar_ros2_driver`**，ClawPi 仓库**不含**，需单独编译到同一 `install/` 前缀 |
| 一键安装 | `YDLIDAR_SDK_PATH=<SDK目录> bash src/peripherals/scripts/setup_ydlidar.sh` |
| 方向参数 | `reversion=false` / `inverted=false`（与官方 COIN-D6 的逆时针一致） |

> **系统前提**：官方 ClawPi 只分发**预装镜像**（文档未公开其基础系统与 ROS 版本；容器内用户 `ubuntu`，
> 工作区 `/home/ubuntu/ros2_ws`）。本工作区的适配在 **Ubuntu 22.04 + ROS 2 Humble** 下编译通过。
> 若改用 **Ubuntu 24.04 Server**：官方未验证、不支持，需自行装 **ROS 2 Jazzy** 并全仓重编，
> 但本文的 `/scan_raw` + `lidar_frame` 契约与 X3 Pro 参数**完全不变**。
> 当前树莓派就是裸 **Ubuntu 24.04 Server** 方案，环境安装见 [Pi环境安装.md](Pi环境安装.md)。

---

## 1. 为什么要“适配”：官方源码里原本没有 X3 Pro

### 1.1 官方支持的雷达

| 来源 | 内容 |
| --- | --- |
| 官方文档（ClawPi 用户手册 / 雷达课程） | 标配雷达是 **COIN-D6**（国科光芯单线 dToF，905/940 nm，0.06–12 m，10 Hz，UART 5V） |
| 官方源码 `src/peripherals/launch/include/` | 已备好 5 个型号的 include：`sclidar`（COIN-D6）、`ms200_scan`、`ldlidar_LD19`、`ydlidar_g4`、`sllidar_a1` |
| 官方源码 `src/peripherals/launch/lidar.launch.py`（原版） | 只有 3 个分支：`MS200` → ms200、`LD19` → ldlidar_LD19、**其余一律** → `sclidar.launch.py` |

也就是说：原版把 `LIDAR_TYPE` 设成 `G4` / `A1` / 任何别的值，**都会静默走到 COIN-D6 的
`sclidar.launch.py`**，结果是“找不到 `sclidar_ros2` 包”直接崩，或者接错了驱动。

### 1.2 官方约定的两条硬契约

1. **话题名 `/scan_raw`**
   - `src/app/app/lidar_controller.py` 订阅的是 `'/scan_raw'`（绝对路径）。
   - `src/slam/launch/slam.launch.py` 里 `'scan_topic': f'{frame_prefix}scan_raw'`。
   - `src/slam/launch/include/robot.launch.py` 把 `scan_raw` 同时当作 `scan_raw` 与 `scan_topic` 传下去。
   - 所以雷达驱动必须把 `/scan` remap 成 `/scan_raw`。
2. **坐标系 `lidar_frame`**
   - `src/simulations/clawpi_description/urdf/mecanum.xacro`：`lidar_joint`（`base_link → lidar_link`，
     xyz `-0.0324356036880564 0 0.118832653914495`）+ `lidar_frame_joint`（`lidar_link → lidar_frame`，单位变换）。
   - `lidar_frame` 本身就是扫描坐标系，**再补一条静态 TF 会造成双父帧冲突**。

### 1.3 app 里还有一处型号相关的逻辑

`src/app/app/lidar_controller.py`：

```python
self.lidar_type = os.environ.get('LIDAR_TYPE')
...
if self.lidar_type != 'G4':
    ...
elif self.lidar_type == 'G4':
    ...   # 顺时针雷达的角度取反 / 限幅不同：(±4× 速度 vs 非 G4 的 ±8×)
```

结论：**只有 `LIDAR_TYPE=G4` 才会进顺时针分支**。X3 Pro 走 `!= 'G4'` 分支，与官方
逆时针的 COIN-D6 同一条路径 —— 这正是把 `reversion/inverted` 默认设为 `false` 的依据。

---

## 2. X3 Pro 硬件参数（来源：YDLidar-SDK `doc/Dataset.md`）

| 项 | 值 |
| --- | --- |
| SDK 型号编号 | **Model 6**（`X3 / X3 Pro` 同一行） |
| 串口波特率 | **115200** |
| 采样率 | **3K** |
| 测距范围 | **0.10 ~ 8.0 m** |
| 扫描频率 | **4 ~ 8 Hz**（PWM 调速） |
| 是否输出强度 | 否（`intensity = False`） |
| 是否单通道 | **是**（`isSingleChannel = True`） |
| 供电 | 4.8 ~ 5.2 V |

> 对照：G4 是 `Model 5 | 230400 | 采样 9/8/4 | 0.28/0.26/0.1~16 m | intensity false | single false`。
> **两者唯一不能照抄的就是波特率和采样率。**

`isSingleChannel` 不能想当然：SDK 的 `src/CYdLidar.cpp:1396 handleSingleChannelDevice()`
在 `!lidarPtr->getSingleChannel()` 时**直接 return**，单通道雷达不填这个参数会拿不到数据。

---

## 3. 本工作区做了哪些改动

全部改动都在 `ros2_ws/src/peripherals/` 内，官方其余文件未动。

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `launch/include/ydlidar_x3pro.launch.py` | **新增** | X3 Pro 节点：115200 / 3K / 0.10–8 m / 4→8 Hz / 单通道，`remappings=[('scan', scan_raw)]`；`reversion`、`inverted` 暴露为 launch 参数（默认 `false`） |
| `launch/lidar.launch.py` | **重写** | 把 if/elif 改成 `LIDAR_REGISTRY` 查表（见 §4）；加了 **驱动包缺失守卫**：缺包时打印醒目提示并跳过雷达节点，底盘/相机照常启动 |
| `config/lidar_filters_config_x3pro.yaml` | **新增** | 由 g4 版复制，量程改为 0.10 / 8.0 |
| `scripts/lidar.rules` | **重写** | 原厂按 USB 拓扑（`KERNELS=="1-2.3.4:1.0"`）写死，换口就失效；改成 4 条 VID/PID 规则 → `/dev/lidar` |
| `scripts/create_udev_rules.sh` | 修改 | `service udev reload` → `udevadm control --reload-rules` + `udevadm trigger` |
| `scripts/setup_ydlidar.sh` | **新增** | 一键装 SDK + 编译 `ydlidar_ros2_driver` + 装 udev |
| `src/bringup/launch/bringup.launch.py` | 注释 | 环境变量说明里的示例改成 X3PRO |
| `docs/ClawPi_裁剪工作区说明.md` | 更新 | 第 4.3 / 5 章按 X3 Pro 重写 |

`peripherals/setup.py` 已经用通配符安装 `launch/*.*`、`launch/include/*.*`、`config/*.*`，
所以新增文件**不需要改 setup.py**，重新 `colcon build --packages-select peripherals` 即可。

---

## 4. 分派表（`src/peripherals/launch/lidar.launch.py`）

```python
LIDAR_REGISTRY = {
    'MS200':  ms200_scan.launch.py,    oradar_lidar
    'LD19' / 'LD14P': ldlidar_LD19.launch.py, ldlidar_ros2
    'G4':     ydlidar_g4.launch.py,    ydlidar_ros2_driver
    'X3' / 'X3PRO': ydlidar_x3pro.launch.py, ydlidar_ros2_driver   ← 本文
    'A1':     sllidar_a1.launch.py,    sllidar_ros2
}
# 未登记型号（含官方 COIN-D6）→ sclidar.launch.py / sclidar_ros2
```

启动时先做一次“驱动包在不在”的检查：

- 在 → 打印 `LIDAR_TYPE=X3PRO -> launch/include/ydlidar_x3pro.launch.py (driven by ydlidar_ros2_driver)`
- 不在 → 打印

```
========== 雷达驱动缺失 ==========
  LIDAR_TYPE = X3PRO
  需要的驱动包 = ydlidar_ros2_driver
  安装方法：bash src/peripherals/scripts/setup_ydlidar.sh
  雷达驱动不在 ClawPi 仓库内，需单独 clone 并 colcon build 到同一个 install/ 前缀。
  本次启动已跳过雷达节点，底盘与相机不受影响。
==================================
```

然后跳过雷达、其余节点继续起来 —— 这样不会因为少一个包导致整车上电黑屏。

> 实现细节：Humble 的 `launch.actions` **只有 `LogInfo` 没有 `LogWarning`**，且
> `LogInfo` 必须用关键字 `msg=`。另外 `lidar.launch.py` 内部已经用
> `ParameterValue(..., value_type=bool)` 接收 `reversion/inverted`，不要直接传字符串给
> bool 参数。

---

## 5. 操作步骤

### 5.1 环境变量（必须）

`src/peripherals/launch/lidar.launch.py` 用的是 `os.environ[...]`，缺了直接 `KeyError`。
写成 `/etc/environment` 之外更稳的地方是 `~/.bashrc`：

```bash
# ---- ClawPi 环境变量 ----
export need_compile=True          # False 时 launch 会去用 /home/ubuntu/ros2_ws/src 硬编码路径
export MACHINE_TYPE=Mecanum       # 四轮麦轮底盘
export DEPTH_CAMERA_TYPE=none     # none = USB 相机；ascamera / aurora 为深度相机
export LIDAR_TYPE=X3PRO           # ← 本文的重点
export HOST=/                     # '/' 表示不加命名空间
export MASTER=/                   # 与 HOST 一致
```

> `ros2 launch bringup bringup.launch.py` 同样受这些变量约束。

### 5.2 udev：把 Type-C 串口固定成 `/dev/lidar`

原厂 `src/peripherals/scripts/lidar.rules` 是按 USB 拓扑写死的：

```udev
SUBSYSTEM=="tty", KERNELS=="1-2.3.4:1.0", SYMLINK+="lidar"
SUBSYSTEM=="tty", KERNELS=="1-2.1.4:1.0", SYMLINK+="lidar"
```

换 USB 口、换线、换机器都会失效，所以我改成了按 **VID/PID** 匹配：

| VID:PID | 常见芯片 |
| --- | --- |
| `10c4:ea60` | CP2102 |
| `10c4:ea70` | CP2105 |
| `1a86:7523` | CH340 |
| `067b:2303` | PL2303 |

安装：

```bash
cd ~/ros2_ws
bash src/peripherals/scripts/create_udev_rules.sh
```

**如果 `/dev/lidar` 没出现**，说明你的 Type-C 转串口用了别的芯片，自己补一条：

```bash
udevadm info -a -n /dev/ttyUSB0 | grep -E 'idVendor|idProduct'
```

```bash
# /etc/udev/rules.d/99-clawpi-lidar.rules
SUBSYSTEM=="tty", ATTRS{idVendor}=="xxxx", ATTRS{idProduct}=="yyyy", MODE="0777", GROUP="dialout", SYMLINK+="lidar"
```

```bash
sudo udevadm control --reload-rules && sudo udevadm trigger
# 重插雷达后
ls -l /dev/lidar
```

> 主控板自己用的是 `1a86:55d4`（CH9102，`99-ttyACM0.rules` → `/dev/rrc`）。
> **别把它写进雷达规则**，否则两个设备抢同一个 symlink。

### 5.3 装驱动

```bash
source /opt/ros/humble/setup.bash
cd ~/ros2_ws
YDLIDAR_SDK_PATH=~/YDLidar-SDK bash src/peripherals/scripts/setup_ydlidar.sh
```

脚本按顺序做三件事，任何一步都能单独跳过：

| 步骤 | 命令 | 跳过 |
| --- | --- | --- |
| 1 | `cmake/make && sudo make install && sudo ldconfig` 装 YDLidar-SDK | `SKIP_SDK=1` |
| 2 | `git clone https://github.com/YDLIDAR/ydlidar_ros2_driver.git src/` + `colcon build --packages-select ydlidar_ros2_driver` | `SKIP_DRIVER=1` |
| 3 | 装 udev 规则 | — |

⚠️ 本机实测 `git clone` GitHub 会 `GnuTLS recv error -110`。在树莓派上如果也失败，
在能上网的机器上下载 zip，解压到 `~/ros2_ws/src/ydlidar_ros2_driver`，再：

```bash
cd ~/ros2_ws && colcon build --symlink-install --packages-select ydlidar_ros2_driver
```

### 5.4 编译并启动

```bash
cd ~/ros2_ws
colcon build --symlink-install --packages-select peripherals
source install/setup.bash

export need_compile=True MACHINE_TYPE=Mecanum DEPTH_CAMERA_TYPE=none
export LIDAR_TYPE=X3PRO HOST=/ MASTER=/

ros2 launch peripherals lidar.launch.py
```

日志里应先看到这两类信息：

```
[INFO] [launch.user]: LIDAR_TYPE=X3PRO -> launch/include/ydlidar_x3pro.launch.py (driven by ydlidar_ros2_driver)
[ydlidar_ros2_driver_node]:  ... current baudrate 115200K   ← 驱动打印的实际波特率
```

若打印的是上面的“雷达驱动缺失”横幅，说明 `ydlidar_ros2_driver` 还没编译进当前 `install/`。

### 5.5 验证

```bash
ros2 topic hz /scan_raw                        # X3 Pro 约 4~8 Hz
ros2 topic echo /scan_raw --once | head -20    # frame_id: lidar_frame，angle_min -3.14
ros2 run tf2_ros tf2_echo base_footprint lidar_frame   # 应能解析（来自 URDF）
```

RViz：`ros2 launch peripherals lidar_view.launch.py`，Fixed Frame `base_footprint`。

### 5.6 方向校正

如果 RViz 里点云左右镜像 / 避障方向相反：

```bash
ros2 launch peripherals lidar.launch.py reversion:=true inverted:=true
```

确认后把 `ydlidar_x3pro.launch.py` 里两个 launch 参数的默认值改成 `'true'` 固化。

---

## 6. 与 SLAM / 导航的连接

```
ydlidar_ros2_driver_node
   └─ /scan_raw (frame_id: lidar_frame) ──► slam_toolbox (src/slam/config/slam.yaml, scan_topic: scan_raw)
                                        └─► app/lidar_controller (避障、跟随)
                                        └─► nav2 (已有地图时)
base_link → lidar_link → lidar_frame  ── URDF 提供，robot_state_publisher 发布
```

- 建图：`ros2 launch slam slam.launch.py`（内部经 `robot.launch.py` 带起 chassis + 该雷达）
- 导航：`ros2 launch navigation navigation.launch.py`
- 只跑底盘+雷达：`ros2 launch bringup bringup.launch.py`

⚠️ `src/slam/slam/map_save.py:26` 里硬编码了 `cd ~/ros2_ws/src/slam/maps` 与文件名
`map_01`，直接保存会覆盖示例地图，需要先改。

---

## 7. 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| `/dev/lidar` 不存在 | USB-串口芯片不在规则表里；`udevadm info -a -n /dev/ttyUSB0 \| grep -E "idVendor\|idProduct"` 查到后加规则 |
| 驱动一直打印 `Fail to get lidar health` / 打不开串口 | 波特率不符（X3 Pro 是 115200）或供电不足（口不够电流，换 5V 2A 独立供电） |
| `/scan_raw` 频率很低（<2 Hz） | 供电 / 转速问题；`frequency` 上限 8 Hz，PWM 调速型 |
| 话题只有 `/scan` 没有 `/scan_raw` | 驱动版本 remappings 名称不同，`ros2 topic list \| grep scan` 看实际名字 |
| 地图左右镜像 / 避障方向反 | §5.6，`reversion:=true inverted:=true` |
| TF 报 `lidar_frame` 有两个父帧 | include 文件里有被注释掉的静态 TF，确认没被误开 |
| launch 报 `KeyError: 'need_compile'` | 没导出 §5.1 的环境变量 |
| 报 `LIDAR_TYPE=X3PRO 需要雷达驱动包` | 按 §5.3 装驱动，或确认 `source install/setup.bash` 的顺序 |

---

## 8. 未验证 / 待实车确认

> 下面每一项对应的上机命令见 [真机验证命令.md](./真机验证命令.md)；树莓派就绪后直接按那份清单跑即可。

| # | 事项 | 说明 |
| --- | --- | --- |
| 1 | 驱动能否正常打开雷达 | 本机无雷达硬件，只验证了“分派 + 缺包守卫 + 参数注入”链路 |
| 2 | Type-C 转串口芯片型号 | 决定 §5.2 用哪条 VID/PID 规则 |
| 3 | 波特率是否确为 115200 | 以驱动日志里的 `current baudrate` 为准 |
| 4 | 扫描方向 | 用 RViz 判断，必要时改 `reversion/inverted` |
| 5 | 树莓派 Type-C 口供电能力 | 雷达 4.8~5.2V，必要时外供 |
| 6 | 树莓派系统版本 | 官方只发预装镜像，未公开基础系统与 ROS 版本；本工作区在 **Ubuntu 22.04 + ROS 2 Humble** 上编译通过 |
| 7 | 雷达安装位置 | URDF 只说 `lidar_link` 在 `base_link` 上方 0.119 m；实际朝向/高度与模型不符时改 `mecanum.xacro` 的 `lidar_joint` |

---

## 9. 参考

- ClawPi 官方文档（用户手册）：https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html
- ClawPi 官方源码：https://github.com/Hiwonder/ClawPi
- YDLidar ROS 2 驱动：https://github.com/YDLIDAR/ydlidar_ros2_driver
- YDLidar-SDK（型号参数表 `doc/Dataset.md`）：本地 `ClawPi_dev_ws/YDLidar-SDK`
- 本工作区切割/改动总览：[ClawPi_裁剪工作区说明.md](./ClawPi_裁剪工作区说明.md)
- 上机验证步骤：[真机验证命令.md](./真机验证命令.md)
