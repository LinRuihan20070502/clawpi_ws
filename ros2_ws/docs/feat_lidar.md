# 激光雷达接入：YDLidar X3 Pro（Type-C → 树莓派）

> 适用：ClawPi（无夹爪 / 无语音模块）+ 第三方 **YDLidar X3 Pro**，通过 USB 转串口（Type-C 转接）接入树莓派。
>
> 本文整合了：官方源码契约、X3 Pro 适配的源码改动、SDK/驱动/udev 的完整安装命令、启动验证、方向校正与排障。
>
> 当前状态：树莓派已装好 Ubuntu 24.04 + ROS 2 Jazzy 和冒烟测试，但**工作区与雷达驱动/SDK 尚未部署到树莓派**；X3 Pro 适配代码在主机上通过了“分发 + 缺包守卫 + 参数注入”的软件链路验证，**真机出数/方向/建图仍待上电验证**。
>
> 相关文档：[工作区说明](workspace_description.md) · [树莓派环境](raspberry_pi_env.md) · [主机/Docker/编译](host_docker_and_build.md) · [README](../../README.md)

---

## 0. 一分钟结论

| 问题 | 结论 |
| --- | --- |
| `LIDAR_TYPE` 填什么 | **`X3PRO`**（`X3` 也会映射到同一个 X3 Pro include） |
| 雷达输出话题 | **`/scan_raw`**（SLAM 与 app 都只认这个名字，不是 `/scan`） |
| `frame_id` | **`lidar_frame`**（URDF 已定义 `base_link → lidar_link → lidar_frame`，不要再另发静态 TF） |
| 设备节点 | **`/dev/lidar`**（udev 规则按 USB 串口芯片 VID/PID 生成；原厂按 USB 拓扑写死的规则不可移植） |
| 波特率 | **115200**（X3 Pro），不是 G4 的 230400 |
| 采样率 / 量程 / 频率 | 3K / 0.10–8.0 m / 4–8 Hz（PWM 调速） |
| 驱动包 | `ydlidar_ros2_driver`（第三方；**已放入本工作区 `ros2_ws/src/`**，上游 ClawPi 仓库本身不含它）；还需先安装 YDLidar-SDK |
| 一键安装 | `YDLIDAR_SDK_PATH=~/YDLidar-SDK bash src/peripherals/scripts/setup_ydlidar.sh` |
| 方向参数 | `reversion=false` / `inverted=false`（与官方 COIN-D6 的逆时针一致） |
| 系统前提 | 官方只发预装镜像且不公开系统/ROS 版本；本工作区在 22.04 + Humble 上编译通过。当前树莓派是裸 **Ubuntu 24.04 Server + Jazzy**（自行维护，非官方支持）；协议与参数不变，但需在 Jazzy 下重编 |

---

## 1. 官方事实与为什么要适配

### 1.1 官方支持的雷达

| 来源 | 内容 |
| --- | --- |
| 官方文档（用户手册 / 雷达课程） | 标配雷达是 **COIN-D6**（国科光芯单线 dToF，905/940 nm，0.06–12 m，10 Hz，UART 5V） |
| 官方源码 `peripherals/launch/include/` | 已备好 `sclidar`（COIN-D6）、`ms200_scan`、`ldlidar_LD19`、`ydlidar_g4`、`sllidar_a1` 等 include |
| 官方源码原版 `peripherals/launch/lidar.launch.py` | 只有 3 个分支：`MS200` → ms200、`LD19` → ldlidar_LD19、**其余一律** → `sclidar.launch.py` |

因此，原版把 `LIDAR_TYPE` 设成 `G4` / `A1` / 任何别的值，都会静默落到 COIN-D6 的 `sclidar.launch.py`；结果是找不到 `sclidar_ros2` 包，或者接错驱动。原厂仓库虽然带 `ydlidar_g4.launch.py`，但**没有分支指向它**。

### 1.2 两条硬契约

1. **话题 `/scan_raw`**
   - `app/app/lidar_controller.py:82` 订阅的是 `'/scan_raw'`（绝对话题）；
   - `slam/launch/slam.launch.py:53` 里 `scan_topic` 为 `f'{frame_prefix}scan_raw'`；
   - `slam/launch/include/robot.launch.py` 把 `scan_raw` 同时当作 `scan_raw` 和 `scan_topic` 传下去；
   - `navigation/config/nav2_params.yaml:40,156,194` 使用 `scan_topic: scan_raw` / `topic: /scan_raw`。
   - 所以驱动必须把默认的 `scan` remap 成 `scan_raw`。
2. **坐标系 `lidar_frame`**
   - `simulations/clawpi_description/urdf/mecanum.xacro:82-94`：`lidar_joint`（`base_link → lidar_link`，xyz `-0.0324356036880564 0 0.118832653914495`，rpy 0）+ `lidar_frame_joint`（`lidar_link → lidar_frame`，单位变换）；
   - `simulations/clawpi_description/urdf/lidar.urdf.xacro` 也定义了 `lidar_link → lidar_frame`；
   - `lidar_frame` 本身就是扫描坐标系，**再补一条静态 TF 会造成双父帧冲突**。
3. **`/scan` 链目前不存在**
   - `lidar.launch.py` 里的 `laser_filters` 节点虽然被构造，但**没有被加入返回的 actions**（原厂即如此），所以不要往 `/scan` 发，否则 SLAM 和 app 都收不到。

### 1.3 app 里与型号有关的逻辑

`app/app/lidar_controller.py`：

```python
self.lidar_type = os.environ.get('LIDAR_TYPE')
...
if self.lidar_type != 'G4':
    ...
elif self.lidar_type == 'G4':
    ...   # 顺时针雷达的角度取反 / 限幅不同：(±4× 速度 vs 非 G4 的 ±8×)
```

结论：**只有 `LIDAR_TYPE=G4` 才会进入顺时针分支**。X3 Pro 走 `!= 'G4'` 分支，与官方逆时针的 COIN-D6 同一条路径——这正是把 `reversion/inverted` 默认设为 `false` 的依据。

---

## 2. X3 Pro 硬件参数

来源：YDLidar-SDK `doc/Dataset.md`。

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

对照 G4：`Model 5 | 230400 | 采样 9/8/4 | 0.28/0.26/0.1~16 m | intensity false | single false`。**两者最不能照抄的就是波特率和采样率**。

`isSingleChannel` 不能省略：SDK 的 `src/CYdLidar.cpp:1396 handleSingleChannelDevice()` 在 `!lidarPtr->getSingleChannel()` 时直接 return；单通道雷达不填这个参数会拿不到数据。

---

## 3. 本工作区的改动

全部在 `ros2_ws/src/peripherals/` 内（外加 vendor 的驱动源码和文档）：

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `peripherals/launch/include/ydlidar_x3pro.launch.py` | **新增** | X3 Pro 节点：115200 / 3K / 0.10–8 m / 8 Hz / 单通道，`remappings=[('scan', scan_raw)]`；`reversion`、`inverted` 暴露为 launch 参数（默认 false） |
| `peripherals/launch/lidar.launch.py` | **重写** | if/elif 改成 `LIDAR_REGISTRY` 查表；增加**驱动包缺失守卫**：缺包时打印提示并跳过雷达节点，底盘/相机照常启动 |
| `peripherals/config/lidar_filters_config_x3pro.yaml` | **新增** | 由 g4 版复制，量程改为 0.10 / 8.0 |
| `peripherals/scripts/lidar.rules` | **重写** | 原厂按 USB 拓扑（`KERNELS=="1-2.3.4:1.0"`）写死，换口/换机就失效；改为 4 条 VID/PID 规则 → `/dev/lidar` |
| `peripherals/scripts/create_udev_rules.sh` | 修改 | `service udev reload` → `udevadm control --reload-rules` + `udevadm trigger` |
| `peripherals/scripts/setup_ydlidar.sh` | **新增** | 一键安装 SDK、驱动、udev |
| `peripherals/scripts/pi_check.sh` | **新增** | 树莓派只读体检脚本 |
| `bringup/launch/bringup.launch.py` | 注释 | 环境变量示例改为 X3PRO（和原版只差注释；若在官方完整镜像上，不要覆盖官方版 bringup） |
| `src/ydlidar_ros2_driver/` | **纳入源码** | YDLidar ROS 2 驱动（v1.0.1）已放进工作区，但主机尚未编进 `install/` |
| `docs/` | 整合 | 已整合到本套 4 篇文档 |

`peripherals/setup.py` 已用通配符安装 `launch/*.*`、`launch/include/*.*`、`config/*.*`，所以新增文件**不需要改 setup.py**，重新 `colcon build --packages-select peripherals` 即可。

### 3.1 分发表现状

```python
LIDAR_REGISTRY = {
    'MS200':  ms200_scan.launch.py,     oradar_lidar
    'LD19' / 'LD14P': ldlidar_LD19.launch.py, ldlidar_ros2
    'G4':     ydlidar_g4.launch.py,     ydlidar_ros2_driver
    'X3' / 'X3PRO': ydlidar_x3pro.launch.py, ydlidar_ros2_driver   # 本文重点
    'A1':     sllidar_a1.launch.py,     sllidar_ros2
}
# 未登记型号（含官方 COIN-D6）→ sclidar.launch.py / sclidar_ros2
```

启动时先检查驱动包是否存在：

- 在 → 打印 `LIDAR_TYPE=X3PRO -> launch/include/ydlidar_x3pro.launch.py (driven by ydlidar_ros2_driver)`；
- 不在 → 打印提示横幅并跳过雷达节点，其他节点继续：

```text
========== 雷达驱动缺失 ==========
  LIDAR_TYPE = X3PRO
  需要的驱动包 = ydlidar_ros2_driver
  安装方法：bash src/peripherals/scripts/setup_ydlidar.sh
  雷达驱动不在 ClawPi 仓库内，需单独 clone 并 colcon build 到同一个 install/ 前缀。
  本次启动已跳过雷达节点，底盘与相机不受影响。
==================================
```

实现细节：

- Humble 的 `launch.actions` 只有 `LogInfo` 没有 `LogWarning`，且 `LogInfo` 必须用关键字 `msg=`；
- `lidar.launch.py` 内部用 `ParameterValue(..., value_type=bool)` 接收 `reversion/inverted`，不要直接把字符串传给 bool 参数；
- **参数名不统一（沿用上游写法）**：`lidar.launch.py` include 子 launch 时传的是 `topic_name` / `frame_id`，而 `ydlidar_x3pro.launch.py` 声明的是 `scan_raw` / `lidar_frame`。根命名空间（`HOST=/`）下默认值恰好是 `scan_raw` 和 `lidar_frame`，所以能正常工作；**一旦使用 namespace 或自定义 topic/frame，需要把两边的参数名统一**后再用。

### 3.2 历史：原厂 4 行补丁与 G4 参数

调研早期针对 YDLidar G4 的最小补丁（已被上面的 registry 取代，保留作背景）：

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

G4 的 include 关键参数（仅作对比，X3 Pro 不要照抄）：`port: /dev/lidar`、`baudrate: 230400`、`lidar_type: 1`、`reversion: True`、`inverted: True`、`angle_min/max: -180/180`、`range_min/max: 0.12/16.0`、`frequency: 12.0`、`remappings=[('scan', scan_raw)]`。

### 3.3 与本工作区其他部分的连接

```
ydlidar_ros2_driver_node
   └─ /scan_raw (frame_id: lidar_frame) ──► slam_toolbox (scan_topic: scan_raw)
                                        └─► app/lidar_controller (避障、跟随)
                                        └─► nav2 (已有地图时)

base_link → lidar_link → lidar_frame  ── URDF 提供，robot_state_publisher 发布
```

---

## 4. 安装与运行命令

> 以下命令在树莓派上以 Jazzy 为例；主机/容器换成对应 `/opt/ros/<distro>`。必须已经按 [raspberry_pi_env.md](raspberry_pi_env.md) 安装 ROS 2 并完成工作区同步（见 [host_docker_and_build.md](host_docker_and_build.md)）。

### 4.1 准备工作

1. 把 `YDLidar-SDK` 同步到树莓派 `~/YDLidar-SDK`。**不能使用 x86 上编译好的库**，必须在树莓派 arm64 上重新编译。
2. 确认雷达插在树莓派的 USB-A 口（Pi 5 的 USB-C 口只供电，不走数据）。
3. 先停掉可能占用串口的 ROS 节点或 `tri_test`。

安装 SDK 编译依赖（若 `ros-dev-tools` 已装 cmake/g++，一般只需补 swig）：

```bash
sudo apt update
sudo apt install -y cmake g++ swig python3-pip
```

### 4.2 编译 YDLidar-SDK

```bash
cd ~/YDLidar-SDK
mkdir -p build && cd build
cmake .. -DCMAKE_BUILD_TYPE=Release
make -j$(nproc)
sudo make install
sudo ldconfig
```

验证安装：

```bash
ls -l /usr/local/lib/libydlidar_sdk*
ls -l /usr/local/lib/cmake/ydlidar_sdk
find /usr/local/include -name 'ydlidar_sdk.h' | head
```

用 SDK 示例直接读雷达（先用原生 SDK 排除 ROS 层的问题）：

```bash
cd ~/YDLidar-SDK/build
./tri_test          # 三角测距：X3 / X3 Pro / X4 / X2 / G4 / G2 / A1 等
# ./tof_test        # TOF 型号（S2 / Tmini / Tmini Pro 等）
# ./gs_test         # GS 系列
```

`tri_test` 是交互式的：只有一个串口时自动选；有多个串口时按编号选择；然后选择波特率（115200 / 128000 / 150000 / 153600 / 230400 / 460800 / 512000）。**X3 Pro 选 115200**。看到稳定的点云输出即说明 SDK + 接线正常。

> 如果 `/dev/lidar` 已建好，也可以用 `./tri_test` 选择对应串口；注意不要同时运行 ROS 雷达节点，否则串口被占用。当前用户需要 `dialout` 组或临时 `sudo` 才能打开串口。

### 4.3 安装 ROS 2 驱动 `ydlidar_ros2_driver`

源码已经在 `ros2_ws/src/ydlidar_ros2_driver`（上游 ClawPi 本身不含它）。若目录缺失，可以 clone 或下载 tarball：

```bash
cd ~/ros2_ws/src
git clone --depth 1 https://github.com/YDLIDAR/ydlidar_ros2_driver.git
cd ~/ros2_ws
colcon build --symlink-install --packages-select ydlidar_ros2_driver
source install/setup.bash
ros2 pkg prefix ydlidar_ros2_driver
```

网络失败时（本机访问 GitHub 曾出现 `GnuTLS recv error -110`）：

```bash
cd ~/ros2_ws/src
curl -fL -o /tmp/ydlidar_driver.tgz \
  https://github.com/YDLIDAR/ydlidar_ros2_driver/archive/refs/heads/master.tar.gz
tar -xzf /tmp/ydlidar_driver.tgz -C /tmp
mv /tmp/ydlidar_ros2_driver-master ydlidar_ros2_driver
cd ~/ros2_ws && colcon build --symlink-install --packages-select ydlidar_ros2_driver
# master 404 时把 URL 里的 master 换成 main
```

若 CMake 报找不到 `ydlidar_sdk`：回到 4.2 确认 `sudo make install` + `sudo ldconfig` 已完成，并检查 `/usr/local/lib/cmake/ydlidar_sdk`。

**一键脚本**（SDK + 驱动 + udev）：

```bash
cd ~/ros2_ws
YDLIDAR_SDK_PATH=~/YDLidar-SDK bash src/peripherals/scripts/setup_ydlidar.sh
```

脚本按顺序执行：

| 步骤 | 内容 | 跳过方式 |
| --- | --- | --- |
| 1 | 编译并安装 YDLidar-SDK；`sudo make install`、`sudo ldconfig` | `SKIP_SDK=1` |
| 2 | 若 `src/ydlidar_ros2_driver` 不存在则 clone（最多重试 3 次），然后 `colcon build --symlink-install --packages-select ydlidar_ros2_driver` | `SKIP_DRIVER=1` |
| 3 | 调用 `src/peripherals/scripts/create_udev_rules.sh` 安装 udev 规则（会要求 sudo） | — |

脚本会自动从 `/opt/ros/*/setup.bash` 找可用 ROS；默认 SDK 搜索路径包括 `~/YDLidar-SDK`、`$HOME/ClawPi_dev_ws/YDLidar-SDK`、`$WS_DIR/../YDLidar-SDK` 等；也可以显式传 `YDLIDAR_SDK_PATH`。

### 4.4 udev：把 Type-C 转串口固定成 `/dev/lidar`

当前规则 `src/peripherals/scripts/lidar.rules` 已改为按 VID/PID 匹配（原厂是按 USB 拓扑写死）：

| VID:PID | 常见芯片 |
| --- | --- |
| `10c4:ea60` | CP2102 |
| `10c4:ea70` | CP2105 |
| `1a86:7523` | CH340 |
| `067b:2303` | PL2303 |

安装：

```bash
cd ~/ros2_ws
sudo bash src/peripherals/scripts/create_udev_rules.sh
sudo udevadm control --reload-rules && sudo udevadm trigger
# 拔掉雷达再插上
ls -l /dev/lidar
```

当前树莓派基线中雷达为 `10c4:ea60`（CP210x），已在规则表内。

**`/dev/lidar` 没出现时**，查实际芯片：

```bash
udevadm info -a -n /dev/ttyUSB0 | grep -E 'idVendor|idProduct'
```

```bash
# 手动补规则，例如 /etc/udev/rules.d/99-my-lidar.rules
SUBSYSTEM=="tty", ATTRS{idVendor}=="xxxx", ATTRS{idProduct}=="yyyy", MODE="0777", GROUP="dialout", SYMLINK+="lidar"
```

```bash
sudo udevadm control --reload-rules && sudo udevadm trigger && udevadm settle
ls -l /dev/lidar
```

> **不要**把主控板的 `1a86:55d4`（CH9102，已被 `99-ttyACM0.rules` 映射为 `/dev/rrc`）写进雷达规则，否则两个设备会抢同一个 symlink。
>
> 如果遵循官方镜像（Docker）路线，udev 规则在宿主机安装；要确认容器里能看到 `/dev/lidar`（官方容器一般以 privileged 运行；自建容器需要 `--device=/dev/lidar --group-add dialout`）。

### 4.5 安装/重编 peripherals 并确认分发

```bash
cd ~/ros2_ws
colcon build --symlink-install --packages-select peripherals
source install/setup.bash

# 安装后的 launch 应包含适配版逻辑
grep -c LIDAR_REGISTRY \
  "$(ros2 pkg prefix peripherals)/share/peripherals/launch/lidar.launch.py"
ls "$(ros2 pkg prefix peripherals)/share/peripherals/launch/include/ydlidar_x3pro.launch.py"
```

### 4.6 启动与验证

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash
export need_compile=True
export MACHINE_TYPE=Mecanum
export DEPTH_CAMERA_TYPE=none
export LIDAR_TYPE=X3PRO
export HOST=/
export MASTER=/

ros2 launch peripherals lidar.launch.py 2>&1 | tee /tmp/lidar.log
```

日志中应首先看到：

```text
[INFO] [launch.user]: LIDAR_TYPE=X3PRO -> launch/include/ydlidar_x3pro.launch.py (driven by ydlidar_ros2_driver)
[ydlidar_ros2_driver_node]: ... current baudrate 115200K
```

如果看到“雷达驱动缺失”横幅，说明驱动包不在当前 `install/`（或没有 source 正确的 overlay）。若出现 `current baudrate xxxK` 与 115200 不同，说明雷达固件实际波特率或连接不对，先核对硬件。

另开终端检查（先 `source` 同上）：

```bash
ros2 topic list | grep -E 'scan'
ros2 topic hz /scan_raw
ros2 topic echo /scan_raw --once --field header.frame_id
ros2 topic echo /scan_raw --once --field angle_min
ros2 topic echo /scan_raw --once --field angle_max
ros2 topic echo /scan_raw --once --field range_min
ros2 topic echo /scan_raw --once --field range_max
```

通过标准：

- `/scan_raw` 有数据，`ros2 topic hz` 在 **4–8 Hz**；
- `frame_id` = `lidar_frame`；
- `angle_min ≈ -3.14159`、`angle_max ≈ 3.14159`；
- `range_min = 0.1`、`range_max = 8.0`。

个别 rclpy 版本不认 `--field`，可改用 `ros2 topic echo /scan_raw --once --no-arr`。

TF 检查（URDF 已提供）：

```bash
ros2 run tf2_ros tf2_echo base_footprint lidar_frame
```

可视化（需要 RViz；树莓派当前未装桌面/RViz）：

```bash
ros2 launch peripherals lidar_view.launch.py
# Fixed Frame 选 base_footprint；若在主机/容器里运行，注意两边的 ROS 发行版和 DDS 配置
```

### 4.7 方向与数据点验证

把盒子放在**车头正前方** 0.3–0.5 m，运行下面的探针（雷达在转即可）：

```bash
source /opt/ros/jazzy/setup.bash
source ~/ros2_ws/install/setup.bash
python3 - <<'PY'
import math, time, rclpy
from sensor_msgs.msg import LaserScan

rclpy.init()
node = rclpy.create_node('scan_probe')
seen = []

def cb(m):
    pts = []
    for i, r in enumerate(m.ranges):
        if math.isfinite(r) and r > 0.01:
            a = math.degrees(m.angle_min + i * m.angle_increment)
            a = (a + 180.0) % 360.0 - 180.0
            pts.append((r, a))
    pts.sort()
    seen.append(1)
    print(f"frame={m.header.frame_id} angle=[{math.degrees(m.angle_min):.1f},{math.degrees(m.angle_max):.1f}] n_valid={len(pts)}")
    for r, a in pts[:5]:
        print(f"  nearest {r:5.2f} m @ {a:+7.1f} deg")

node.create_subscription(LaserScan, 'scan_raw', cb, 10)
t0 = time.time()
while not seen and time.time() - t0 < 10:
    rclpy.spin_once(node, timeout_sec=0.5)
if not seen:
    print('NO /scan_raw MESSAGE in 10s')
rclpy.shutdown()
PY
```

URDF 中 `lidar_joint` / `lidar_frame_joint` 的 `rpy` 都是 0，所以扫描角就是车体方向：**+x 车头 = 0°，左侧 = +90°，右侧 = −90°**。

- 正前方盒子：最近点约 0°、距离约等于实际距离 → 正确；
- 盒子放左侧：约 +90°；放右侧：约 −90° → 正确；
- 左右颠倒：

```bash
ros2 launch peripherals lidar.launch.py reversion:=true inverted:=true
```

确认后把 `ydlidar_x3pro.launch.py` 里两个 launch 参数的默认值改成 `'true'` 固化；或者按 `LIDAR_TYPE` 在 wrapper 里传参（同样要注意参数名不一致问题）。

- 0°/180° 颠倒：雷达物理装反了，硬件转一下，别靠参数硬凑。

### 4.8 与 SLAM / 导航的连接

```bash
# SLAM（会带起底盘 + 雷达 + 相机；详见 workspace_description.md）
ros2 launch slam slam.launch.py enable_save:=false
# 导航（需要已有地图）
ros2 launch navigation navigation.launch.py map:=map_01
# 只跑底盘 + 雷达
ros2 launch bringup bringup.launch.py use_joystick:=false
```

`src/slam/launch/include/robot.launch.py` 当前把 `/scan_raw` 同时作为 `scan_raw` 和 `scan_topic` 传给雷达 include；`slam_toolbox` 消费 `scan_raw`。地图保存注意：`src/slam/slam/map_save.py:26` 硬编码了 `cd ~/ros2_ws/src/slam/maps` 与文件名 `map_01`，会覆盖示例地图；推荐用 `nav2_map_server map_saver_cli -f <自定义名称>`。

### 4.9 距离过滤（可选，默认关闭）

`peripherals/config/lidar_filters_config_{a1,g4,ld14p,ld19,ms200,x3pro}.yaml` 都存在，`x3pro` 版量程为 0.10–8 m。`lidar.launch.py` 里滤波节点默认不启用（原厂即如此）。需要时取消最后一行注释：

```python
    if driver_ok:
        actions.append(lidar_launch)
        actions.append(laser_filter_node)     # 取消注释
```

注意：滤波节点把 `/scan_raw` 过滤后发到 `scan`，而 SLAM / app 消费的是 `/scan_raw`；要真正生效，还需把 `slam/launch/include/robot.launch.py` 里的 `scan_topic` 改成 `scan`，并同步调整其他消费者。

---

## 5. 常见错误排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `/dev/lidar` 不存在 | USB 转串口芯片不在规则表里：`udevadm info -a -n /dev/ttyUSB0 \| grep -E "idVendor\|idProduct"` 查到后加规则；也可能插在 Pi 5 的 USB-C 供电口（应换 USB-A）；或规则没装/没重插 |
| `package 'sclidar_ros2' not found` | `LIDAR_TYPE` 没设/拼错，或安装进去的 `lidar.launch.py` 仍是原版（没重编 peripherals）。X3 Pro 用 `LIDAR_TYPE=X3PRO` |
| 启动日志出现“雷达驱动缺失” | 当前 `install/` 没有 `ydlidar_ros2_driver`；按 4.3 编译，并 `source install/setup.bash`；确认 `ros2 pkg prefix ydlidar_ros2_driver` |
| `KeyError: 'need_compile'` / `'LIDAR_TYPE'` / `'DEPTH_CAMERA_TYPE'` | launch 使用 `os.environ[...]` 硬读取；每次新 shell 都 `export` 全部必需变量 |
| `Unable to open serial port` / 打不开串口 | 当前用户不在 `dialout` 组（重新登录），或 `tri_test`/其他 ROS 节点占用了串口；检查 `/dev/lidar` 是否存在 |
| 驱动反复打印 `Fail to get lidar health` / 超时 | 波特率不符（X3 Pro 为 115200，不是 G4 的 230400）或供电不足；先确认雷达在转，也确认你手上确实是 X3 Pro |
| 驱动日志 `current baudrate xxxK` 与 115200 不同 | 雷达固件实际波特率/串口不对；核对型号与接线后再改 `baudrate` |
| `/scan_raw` 频率很低（<2 Hz） | 供电不足（Type-C 口电流不够，换 5V 2A 独立供电/短线）或转速问题；X3 Pro 上限 8 Hz |
| 只有 `/scan` 没有 `/scan_raw` | 驱动/launch 版本里 remap 名称不同；`ros2 topic list \| grep scan` 看实际名字，必要时改 include 的 `remappings` |
| 地图左右镜像 / 避障方向相反 | 用 4.7 的探针判断；`reversion:=true inverted:=true` 重启；0°/180° 反了应物理转雷达 |
| TF 报 `lidar_frame` 有两个父帧 | 不要额外发 `base_link → lidar_frame` 的静态 TF；检查 include 里是否有被注释的静态 TF 被误开 |
| `/dev/rrc` 与 `/dev/lidar` 抢同一个 symlink | 雷达规则里混入了主控板 CH9102（`1a86:55d4`）；删掉那条规则 |
| `ros2 launch` 报 `Package 'ydlidar_ros2_driver' not found` | 没编译/没 source；或编译失败（看 colcon 输出里的 SDK 链接错误） |
| CMake 报找不到 `ydlidar_sdk` | SDK 没 `sudo make install` 或没 `sudo ldconfig`；检查 `/usr/local/lib/cmake/ydlidar_sdk` |
| `git clone` GitHub 出现 `GnuTLS recv error -110` | 重试；改用 tarball（4.3）；或手动下载到 `src/ydlidar_ros2_driver` 后直接 `colcon build` |
| `--field` 参数不被识别 | 改用 `ros2 topic echo /scan_raw --once --no-arr` |
| `LIDAR_TYPE=X3PRO 需要雷达驱动包`（旧提示文案） | 与“雷达驱动缺失”同义：驱动包未在当前 install；按 4.3 安装 |
| app 跟随/避障方向不对 | 确认 `LIDAR_TYPE` 与实际型号一致（只有 G4 走顺时针分支）；并用 4.7 确认雷达方向 |
| 滤波后 SLAM 没效果 | 滤波节点默认未启用；且 SLAM 订阅 `/scan_raw` 而不是 `scan`（4.9） |

---

## 6. 未验证 / 待实车确认

| # | 事项 | 说明 |
| --- | --- | --- |
| 1 | 驱动能否在树莓派上正常打开雷达 | 主机只验证了“分发 + 缺包守卫 + 参数注入”链路；树莓派尚未部署/出数 |
| 2 | 雷达 USB 串口芯片 | 基线已识别为 `10c4:ea60` CP210x，规则已覆盖；仍待 `/dev/lidar` 生成验证 |
| 3 | 波特率确为 115200 | 以驱动日志 `current baudrate` 为准 |
| 4 | 扫描方向 | 用 RViz 或数据点探针判断，必要时改 `reversion/inverted` |
| 5 | 树莓派 USB 口供电能力 | 雷达 4.8~5.2 V；必要时外部 5V 供电 |
| 6 | 树莓派系统 | 原官方镜像 OS/ROS 未公开；当前树莓派为 24.04 + Jazzy（自行维护，非官方支持） |
| 7 | 雷达安装位置/朝向 | URDF 中 `lidar_link` 在 `base_link` 上方 0.119 m、坐标 (-0.0324, 0, 0.1188)；实车不符时改 `mecanum.xacro` 的 `lidar_joint` |
| 8 | `/dev/lidar` 与真机组装 | 需要插好雷达、装 udev 后复核 |
| 9 | 测试状态 | 雷达驱动、SDK 尚未在 Pi 上编译安装（截至文档更新） |

---

## 7. 参考

- ClawPi 官方用户手册：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/docs/1.%20ClawPi%20User%20Manual.html>
- ClawPi 官方源码：<https://github.com/Hiwonder/ClawPi>
- ClawPi 文档首页（镜像/VNC/Docker 章节）：<https://wiki.hiwonder.com/projects/ClawPi/en/latest/>
- YDLidar SDK：<https://github.com/YDLIDAR/YDLidar-SDK>
- YDLidar ROS 2 驱动：<https://github.com/YDLIDAR/ydlidar_ros2_driver>
- 雷达 launch（上游）：<https://github.com/Hiwonder/ClawPi/blob/main/src/peripherals/launch/lidar.launch.py>
- app 雷达订阅：<https://github.com/Hiwonder/ClawPi/blob/main/src/app/app/lidar_controller.py>
- SLAM：<https://github.com/Hiwonder/ClawPi/blob/main/src/slam/launch/slam.launch.py>
- Nav2 参数：<https://github.com/Hiwonder/ClawPi/blob/main/src/navigation/config/nav2_params.yaml>
- 本地 SDK 参数表：`ClawPi_dev_ws/YDLidar-SDK/doc/Dataset.md`
- 其他文档：[工作区说明](workspace_description.md)、[树莓派环境](raspberry_pi_env.md)、[主机/Docker/编译](host_docker_and_build.md)
