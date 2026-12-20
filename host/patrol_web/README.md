# ClawPi 巡检上位机（patrol_web）

按 [`ros2_ws/docs/patrol_design.md`](../../ros2_ws/docs/patrol_design.md) 实现的上位机后端 + 前端。
零 npm 依赖（只用 Node 24 内置模块），前端是原生 HTML/CSS/JS（无构建、无 CDN），只保证 Firefox。

> 本轮范围：**上位机后端与前端**。小车端 `patrol_agent` 不在本轮实现，本程序按设计第 7 节的
> ROS 接口约定与它通信；没有实车时用 `--mock` 跑内置模拟小车完成全流程演示与回归。

## 快速开始

```bash
cd host/patrol_web

# 1) 单元测试（planner / quality / report，共 89 个用例）
node --test

# 2) 无车演示（内置模拟小车，推荐先跑这个）
node server.mjs --mock
# Firefox 打开 http://127.0.0.1:8090

# 3) 连实车（小车默认 IP 192.168.149.1）
node server.mjs
# 然后在界面「设置」里确认小车地址，或直接改 data/config.json
```

端口被占用时用 `--port 8091`；数据目录用 `--data-dir /path/to/data` 覆盖。

| 参数 | 说明 |
|---|---|
| `--mock` | 使用内置模拟小车，不需要 rosbridge / 实车 |
| `--port N` | HTTP 端口，默认 `8090` |
| `--host H` | 绑定地址，默认 `127.0.0.1`（只本机访问；需要局域网访问改 `0.0.0.0`） |
| `--data-dir P` | 数据目录，默认 `host/patrol_web/data` |
| `--help` | 用法 |

## 界面怎么用

### 模式 1：建图标点 → 自动巡检 → 报告

1. **开始建图（模式1）** → 用小车的 SLAM 建图。
2. 用 **W/A/S/D** 开车（**W** 前进、**S** 后退、**A/D** 转向），**方向键**控云台。
3. 需要巡检的位置按 **Q 标注点**（记录当前位姿 + 云台角）；选中某点按 **E 删除**。
   - **X** 拍照（人工照片，不进报告）。
4. **保存地图并进入定位** → 地图名自动生成为 `patrol_YYYYMMDD_HHMMSS`，绝不覆盖旧地图。
5. 在「设置初始位姿」里点 **用当前位姿** → **下发初始位姿**（或手工填地图坐标 x/y/yaw°）。
   定位就绪后阶段自动变为「就绪」。
6. **前检查** → 看质量面板；软失败（警告）会要求你确认忽略，硬失败（不足）禁止开始。
7. **开始自动巡检** → 小车按全局最短闭环顺序访问所有点（最后回到出发点）。
   每到一个点自动抓拍、点位变「待检」，然后继续下一个点。
   若某点抓拍两次都失败，任务会停在「等待抓拍确认」并出现 **重试抓拍** 按钮，
   不会静默跳过去。
8. 巡检完成进入**复核**：逐点看照片，改成 **正常 / 异常**（可写备注）。
9. 全部复核完毕 → **生成报告** → **打开报告**（单文件可打印 HTML，A4 样式，含巡检时间、
   地图、每点照片与状态表格，图片全部内嵌，无外部资源）。

### 模式 2：自由巡检

**自由建图（模式2）** → 开车、拍照（不能标点）→ **保存地图**。
保存后会话直接结束：不定位、不巡检、不产生报告（按钮上仍是「保存地图并进入定位」，
但模式 2 下后端只发 `set_mode idle`，不进入定位）。

### 安全行为（design 5.6）

- 松开按键 350 ms 内不发新命令 → 后端下发零速；下行 20 Hz。
- 浏览器切走/最小化/关闭页面、SSE 断开、按**空格**或**急停按钮** → 立即归零停车。
- 自动巡检进行中，手动运动/云台命令被拒绝。
- 按**停止**不依赖 rosbridge 订阅状态（前端断线也会发）。

## 目录结构

```
host/patrol_web/
├── server.mjs           HTTP + SSE + REST + 控制下行循环 + 静态文件
├── lib/
│   ├── config.mjs       配置默认值 / 校验 / 原子读写
│   ├── util.mjs         时间、id、clamp 等小工具
│   ├── grid.mjs         OccupancyGrid 工具 + 手写 PNG 编码器
│   ├── planner.mjs      A*（octile 启发）/ 代价矩阵 / Held-Karp TSP
│   ├── quality.mjs      建图与巡检前质量指标
│   ├── report.mjs       单文件可打印 HTML 报告
│   ├── session.mjs      会话 / 点位 / 照片 / 地图文件持久化
│   ├── media.mjs        图片落盘、抓拍、MJPEG 图传
│   ├── vehicle.mjs      RosbridgeVehicle（真车）+ createVehicle 工厂
│   ├── mock_vehicle.mjs 模拟小车（位姿积分、射线建图、雷达、巡检导航、抓拍）
│   ├── rosbridge.mjs    rosbridge WebSocket 客户端（原生 WebSocket）
│   └── mission.mjs      自动巡检状态机（到点抓拍 / continue / 心跳 / 重试）
├── public/              index.html + styles.css + app.js（原生，无构建）
├── test/                node:test 单元测试（planner / quality / report）
├── data/                运行时生成：config.json、active.json、sessions/
└── CONTRACT.md          模块间接口契约（并行开发时的唯一权威）
```

## ROS 接口（design 5.7）

后端通过 rosbridge 与 `patrol_agent` 通信，**绝不直接**发 `/controller/cmd_vel`。

| 方向 | 话题 | 类型 | 用途 |
|---|---|---|---|
| 订阅 | `/patrol/status` | `std_msgs/String`(JSON) | 模式、位姿、云台、定位就绪、moving |
| 订阅 | `/patrol/event` | `std_msgs/String`(JSON) | `map_saved` / `waypoint_arrived` / `mission_finished` / `error` |
| 订阅 | `/map` | `nav_msgs/OccupancyGrid` | 栅格地图 |
| 订阅 | `/scan_raw` | `sensor_msgs/LaserScan` | 雷达（质量评估） |
| 发布 | `/patrol/command` | `std_msgs/String`(JSON) | `set_mode` / `save_map` / `set_initial_pose` / `start_patrol` / `continue` / `stop` / `heartbeat` |
| 发布 | `/patrol/cmd_vel` | `geometry_msgs/Twist` | 手动速度（自动巡检时强制零） |
| 发布 | `/patrol/gimbal` | `sensor_msgs/JointState` | 云台 `servo_pitch` / `servo_yaw`（弧度） |

命令 JSON 与状态 JSON 的完整格式见设计文档 5.7.2–5.7.4。

## HTTP 接口

完整表格见 [`CONTRACT.md`](CONTRACT.md) 第 7 节。常用：

| 方法/路径 | 作用 |
|---|---|
| `GET /api/state` | 全量状态（会话、车辆、质量、`can.*` 权限位） |
| `GET /api/events` | SSE 事件流（`state` / `map` / `photo` / `error` / `log`） |
| `POST /api/session` | 新建会话 `{mode:"manual-mark"\|"manual-free"}` |
| `POST /api/session/finish-map` | 保存地图（模式1 → 定位；模式2 → 结束） |
| `POST /api/points` · `PATCH/DELETE /api/points/:id` | 标点 / 改状态与备注 / 删点 |
| `POST /api/photo` | 人工拍照 |
| `POST /api/teleop` · `/api/gimbal` · `/api/stop` | 手动控制 / 云台 / 急停 |
| `POST /api/localization/initial` | 设置初始位姿 `{x,y,yaw}` |
| `POST /api/auto/check` | 自动巡检前检查（质量 + 规划 + 有序路由） |
| `POST /api/auto/start` · `/api/auto/stop` · `/api/auto/retry-photo` | 开始 / 停止 / 重试抓拍 |
| `POST /api/report` · `GET /api/report` | 生成 / 查看报告 |

## 数据布局

```
data/
├── config.json                     配置（可手改）
├── active.json                     当前活动会话 id
└── sessions/<sessionId>/
    ├── session.json                会话 + 点位 + 照片元数据 + 任务记录
    ├── map.json                    OccupancyGrid（含 name/version）
    ├── map.png                     地图图片
    ├── photos/ph1.jpg ...          照片（人工 + 自动）
    └── report.html                 归档报告（生成后）
```

会话 id 形如 `20261220-114403`。

## 质量指标（design 5.8，初始阈值）

| 指标 | 阈值 | 级别 |
|---|---|---|
| 雷达数据新鲜度 | ≤ 0.5 s | 警告 |
| 每帧有效雷达点 | ≥ 60（0.1–8 m） | 警告 |
| 地图更新间隔 | ≤ 2 s | 警告 |
| 自由空间面积 | ≥ 6.0 m² | 警告 |
| 标点通行余量 | ≥ 0.15 m | 硬性 |
| 点位连通（可达） | 全部可达 | 硬性 |
| 定位就绪 | true | 硬性 |
| 图传可用 | true | 硬性（自动巡检前） |

警告需在界面上明确确认「忽略警告」才能开始自动巡检；硬性失败禁止开始。
阈值在设置面板或 `data/config.json` 里可调，**必须用真实地图重新标定**。

## 已知边界

- 浏览器只验证 Firefox（本机无 Chromium，未做跨浏览器测试）。
- 自动巡检的「出发点」= **自动巡检开始时的机器人位姿**（设计 5.9 首版定义）。
- 建图时大幅回环优化可能让已有点位相对地图漂移，首版只提示复核，不做自动重定位。
- 点位上限 15（Held-Karp 精确解；超过提示扩展/降级）。
- 前端地图上的路线是**参考路径**，实际由 Nav2 按局部代价地图规划，可能有差异。
