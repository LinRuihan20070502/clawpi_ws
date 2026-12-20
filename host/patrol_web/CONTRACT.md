# patrol_web 内部接口契约（实现约定）

> 依据 `ros2_ws/docs/patrol_design.md`（v0.2）。所有模块必须遵守本文件的签名与数据形状，
> 以保证并行开发后能直接集成。设计文档中的章节号在注释里引用，例如 `design 5.8`。

## 0. 硬约束

- Node.js 24，ESM（`.mjs`），**零 npm 依赖**，只用 `node:*` 内置模块。
- 前端：原生 HTML/CSS/JS，无构建步骤、无 CDN、只保证 Firefox；中文界面文案。
- 测试：`node:test` + `node:assert/strict`，文件放 `test/<module>.test.mjs`，用
  `node --test` 运行。测试不得依赖网络、真实 ROS、真实浏览器。
- 不要引入 `package.json` 依赖项；不要在代码里写死车 IP（来自配置）。
- 写文件必须原子（temp + rename），失败要抛错，不允许“内存里成功”。
- 注释用中文，涉及设计决策处标注 `design x.y`。

## 1. 共享基础（已实现，直接引用，不要改签名）

`lib/grid.mjs`（OccupancyGrid 工具）：

```js
normalizeGrid(raw) -> Grid            // 接受 nav_msgs/OccupancyGrid 或 JSON 形式
makeGrid({width,height,resolution,origin,fill}) -> Grid
worldToGrid(grid,x,y) -> {gx,gy}      // 整数栅格
worldToGridFloat(grid,x,y) -> {gx,gy} // 浮点栅格
gridToWorld(grid,gx,gy) -> {x,y}      // 栅格中心的世界坐标
inBounds(grid,gx,gy) -> bool
occupancyAt(grid,gx,gy) -> number     // 越界返回 -1
setOccupancy(grid,gx,gy,v)
isPassable(grid,gx,gy,{occupiedThreshold,allowUnknown}) -> bool
isOccupied(grid,gx,gy,{occupiedThreshold}) -> bool
obstacleMask(grid,{occupiedThreshold}) -> Uint8Array   // 1=占用
passableMask(grid,{occupiedThreshold,allowUnknown}) -> Uint8Array // 1=可通行
inflateMask(mask,width,height,radiusM,resolution) -> Uint8Array   // 1=膨胀后障碍
clearanceFieldF(grid,{occupiedThreshold,maxRadiusM}) -> Float32Array // 每格到最近障碍的米数（chamfer, 上限 maxRadiusM，边界按障碍）
clearanceAt(grid,x,y,{field,...}) -> number // 越界 -1
reachableFrom(mask,width,height,startGx,startGy) -> Uint8Array // 连通域
freeAreaM2(grid) -> number
gridToJSON(grid) -> {width,height,resolution,origin,version,name,data:number[]}
gridToPNG(grid,{palette}) -> Buffer   // PNG 编码器（node:zlib）
encodePNG(width,height,pixels,channels) -> Buffer
decodeDataUrl(dataUrl) -> {mime,buffer} | null
```

`Grid = {width,height,resolution,origin:{x,y,yaw},data:Int8Array|number[],version?,name?}`，
`data` 行主序，`-1` 未知、`0` 空闲、`>0` 占用；索引 `gy*width+gx`。

`lib/util.mjs`：`clamp`、`isoNow(date)`、`shortId(prefix)`、`sleep(ms)`、`safeJsonParse`、
`isFiniteNumber`、`clampNumber(v,lo,hi,fallback)`。

`lib/config.mjs`：`DEFAULTS`、`loadConfig(dataDir)`、`saveConfig(cfg)`、`patchConfig(patch,dataDir)`、
`normalizeConfig(raw,{base})`、`ConfigError`、`sessionPaths(dataDir,sessionId)`、`sessionsRoot`、
`snapshotUrl(cfg)`、`streamUrl(cfg)`、`rosbridgeUrl(cfg)`、`videoBase(cfg)`、`ROOT`。
配置形状见 `DEFAULTS`（`vehicle.host/rosbridgePort/videoPort`、`server.host/port`、`dataDir`、
`video.topic/quality`、`control.*`、`thresholds.*`、`mission.*`、`mock.*`）。

## 2. 数据模型（design 5.4）

```js
Session {
  id: "20261219-153000",            // 目录名
  createdAt: "ISO8601+08:00",
  mode: "manual-mark" | "manual-free",
  phase: "idle"|"mapping"|"localizing"|"ready"|"patrolling"|"review"|"finished"|"archived",
  map: null | {name,width,height,resolution,origin:{x,y,yaw},version,image:"map.png"},
  points: Point[],
  photos: Photo[],
  mission: null | Mission,
  report: null | {file:"report.html",generatedAt},
  quality: null | QualityResult,     // 建图完成时的最后一次质量评估（不存阈值）
  archivedAt: null | string
}
Point {id,label,x,y,yaw,gimbalPitch,gimbalYaw,status:"normal"|"abnormal"|"pending",source:"manual"|"auto",note,createdAt}
Photo {id,type:"manual"|"auto",pointId:null|string,file:"photos/ph1.jpg",capturedAt,label?}
Mission {state:"idle"|"running"|"waiting_photo"|"returning"|"finished"|"aborted"|"error",
         startPose:{x,y,yaw}, route:string[] /*pointId 访问顺序*/,
         legs:[{from,to,meters}], totalMeters, startedAt, endedAt, currentIndex,
         photos:[{pointId,photoId}], error:{code,message}|null}
```

## 3. 模块 A —— `lib/planner.mjs`（design 5.9）

纯函数，不读文件、不发网络请求。

```js
// 单段栅格最短路（8 邻域，代价为真实米数）。阻塞=>不可达。
planPath(grid, {from:{x,y}, to:{x,y}, occupiedThreshold=50, allowUnknown=false,
                inflateM=0, robotRadiusM=0}) -> {
  ok: boolean, reason?: "unreachable"|"blocked_start"|"blocked_goal"|"out_of_bounds"|"no_grid",
  path: [{x,y,gx,gy}],          // 含起点与终点（世界坐标，取栅格中心）
  lengthM: number, cells: number
}

// 以 [start, ...points] 为节点、两两最短路长度为权重；不可达为 Infinity。
computeCostMatrix(grid, {startPose:{x,y}, points:[{id,x,y}], occupiedThreshold, allowUnknown,
                         robotRadiusM}) -> {
  ok: boolean, reason?: string,
  ids: (string|null)[]          // 索引 0 是起点（null），其后是点 id
  matrix: number[][],           // 对称的米数矩阵
  unreachable: string[],        // 与起点不连通的点 id
  paths: Map|Object             // 可选：`${i}->${j}` 的 path，用于地图叠加参考路径
}

// 精确 TSP（Held-Karp）：闭合回路、固定从 0 出发、必须访问全部节点。
solveTSP(matrix) -> { ok: boolean, order: number[], totalCost: number, reason?: string }
// order 形如 [0,3,1,2]（0 起点，不含回到 0 的重复项），闭环总长度 totalCost 含返回边。
// 点数 > 15 时按 design 5.9 返回 {ok:false, reason:"too_many_points"}。

// 一体化：质量/可达性检查 + 代价矩阵 + TSP + 回程。
planPatrolRoute(grid, {startPose, points, thresholds:{robotRadiusM,clearanceM,maxPoints,occupiedThreshold},
                       clearanceField?}) -> {
  ok, reason?, route:[string] /*按访问顺序的 pointId，最后回到起点不重复列出*/,
  orderedPoints: Point[], legs:[{from,to,meters}], totalMeters,
  unreachable: string[], blockedClearance: string[], // 余量不足的点
  matrix, tsp:{order,totalCost}
}
```

要求：
- 起点或目标被占用/未知：返回 `ok:false` 及对应 `reason`（不要静默吸附到最近空闲格）。
- 路径代价用 D* 或 A*（A* + 8 邻域 + 欧氏启发），大图（如 4000×4000/1600 万格）也要能在可接受时间内
  完成 16×16 次查询；若内存紧张用 `Int32Array`/桶队列，不要用递归。
- Held-Karp 用 `(1<<n)*n` 的 `Float64Array`，n≤15 即 15×32768，内存安全。
- `planPatrolRoute` 必须在 TSP 前剔除不可达点：若有不可达点直接 `ok:false` 并列出（design 5.9.3）。
- 余量检查：点所在格 `clearanceFieldF` 值 < `thresholds.clearanceM` → 记入 `blockedClearance`，
  且 `ok:false`（design 5.8「标点通行余量」是硬条件）。

## 4. 模块 B —— `lib/quality.mjs`（design 5.8）

纯函数。输入是“快照”，不持有定时器。

```js
// 雷达统计：接受 sensor_msgs/LaserScan 原始消息或已统计的 {ranges}|{validPoints}
scanStats(scan, {rangeMin=0.1, rangeMax=8.0}) -> {
  validPoints: number, min: number|null, max: number|null, hasData: boolean
}

// 单点余量；clearanceField 可复用传入，避免重复计算
pointClearances(grid, points, {clearanceM=0.15, occupiedThreshold=50, field?}) ->
  [{id, clearanceM, pass}]

// 连通性：从机器人位姿出发，在“膨胀机器人半径”的可通行栅格上判断每点是否可达
pointReachability(grid, points, {startPose, robotRadiusM=0.05, occupiedThreshold=50, allowUnknown=false}) -> {
  reachable: string[], unreachable: string[], startOk: boolean,
  mask?: Uint8Array
}

// 质量总评（design 5.8）：软指标失败=>warning；硬条件失败=>insufficient
evaluateQuality({
  grid,                       // null 表示还没有地图
  scan,                       // {validPoints,stamp} 或原始 LaserScan；null 表示没数据
  lastMapUpdateAgeSec,        // 运动时地图年龄
  points,                     // 会话点
  startPose,                  // 机器人当前位姿
  localizationReady,          // bool
  videoAvailable,             // bool
  thresholds,                 // cfg.thresholds
  clearanceField,             // 可选
  missionRunning,             // 自动巡检中不重复报“定位未就绪”等
}) -> {
  level: "ready"|"warning"|"insufficient",
  metrics: [{key,label,value,unit,threshold,pass,severity:"soft"|"hard",message}],
  blocking: string[],         // 人类可读的硬条件原因
  warnings: string[],         // 软条件原因
  checkedAt: string
}
```

硬条件（`insufficient`）：无地图；无点（自动阶段）；点位不可达；点位余量不足；
定位未就绪；图传不可用（自动阶段，因为抓拍依赖它）。
软条件（`warning`）：雷达新鲜度、雷达有效点、地图更新年龄、自由空间面积。
建图阶段（`missionRunning=false` 且 phase=mapping）只用于提示，`level` 仍按上述规则计算，
调用方自行决定是否阻止。`metrics[].pass` 必须是布尔；`value` 保留原始数值（可为 null）。

## 5. 模块 C —— `lib/report.mjs`（design 5.10）

纯字符串生成，不做 I/O。

```js
generateReportHTML({
  session,                       // Session（含 mission/points/photos）
  mapImageDataUrl,               // "data:image/png;base64,..." 可为 null
  pointPhotos,                   // [{pointId, photoId, dataUrl, capturedAt, status, label, note}]
  generatedAt,                   // ISO
  siteTitle                      // 默认 "ClawPi 巡检报告"
}) -> string                      // 完整 HTML（UTF-8、内联样式、可打印）
```

内容强制要求（design 5.10）：
1. 标题 + 系统名；2. 巡检时间（开始/结束/持续时间）；3. 地图图片（无则显示“无地图”）；
4. 自动巡检照片及状态表格：序号、点位、照片缩略图、状态、抓拍时间、备注；
5. 打印样式：`@page { size: A4; margin: 12mm }`、`page-break-inside: avoid` 行不拆断；
   屏幕/打印都不依赖外部资源（全部内联 CSS，图片全为 data URL）。
6. 全部文本经过 HTML 转义（`escapeHtml`），状态文字中文（正常/异常/待检）。
7. 无自动照片时表格显示“无自动巡检照片”，不得抛错。

## 6. 后端其余模块（由 lead 实现，供前端契约参考）

- `lib/rosbridge.mjs`：rosbridge WS 客户端（订阅/发布/重连），事件 `connection|status|map|scan|patrolEvent`。
- `lib/mock_vehicle.mjs`：与真车同接口的模拟器（`--mock` 或 `mock.enabled`），自动建图、到点事件。
- `lib/vehicle.mjs`：统一适配器接口（见第 8 节）。
- `lib/session.mjs`：会话/点位/照片/地图的原子持久化。
- `lib/mission.mjs`：自动巡检状态机、照片握手、超时重试、心跳。
- `server.mjs`：HTTP + REST + SSE + 静态文件。

## 7. HTTP / SSE 契约（前端必须严格按其实现）

统一返回 `200/4xx`，错误体 `{error:{message, detail?}}`；成功体为 JSON 对象（在下面逐条列出）。
`Content-Type: application/json; charset=utf-8`。参数错误 → 400，状态不允许 → 409，找不到 → 404。

| 方法/路径 | 请求体 | 响应 |
|---|---|---|
| `GET /api/config` | — | `{config, defaults}` |
| `PUT /api/config` | 配置补丁（深合并） | `{config}` |
| `GET /api/state` | — | 见 7.1 |
| `POST /api/session` | `{mode:"manual-mark"\|"manual-free"}` | `{session:SessionSummary}` |
| `POST /api/session/finish-map` | `{name?}` | `{session, map:{name,width,height,resolution,origin,version}}` |
| `POST /api/session/end` | — | `{session}`（模式 2 建图完成后结束会话） |
| `POST /api/localization/initial` | `{x,y,yaw}` | `{ok:true}` |
| `POST /api/teleop` | `{forward:number,turn:number}`（-1..1） | `{ok:true, applied:{forward,turn}}` |
| `POST /api/gimbal` | `{up?:bool,down?:bool,left?:bool,right?:bool}` | `{ok:true, target:{pitch,yaw}}`（弧度） |
| `POST /api/photo` | — | `{photo:Photo}` |
| `POST /api/points` | `{}` 或 `{x,y,yaw,gimbalPitch,gimbalYaw,label}`（缺省取当前位姿） | `{point:Point}` |
| `PATCH /api/points/:id` | `{status?,label?,note?}` | `{point:Point}` |
| `DELETE /api/points/:id` | — | `{ok:true, points:Point[]}` |
| `POST /api/map/image` | `{dataUrl}` | `{ok:true, file:"map.png"}` |
| `POST /api/auto/check` | — | `{ready:bool, quality:QualityResult, route?:{route,orderedPoints,legs,totalMeters}}` |
| `POST /api/auto/start` | `{ignoreWarnings?:bool}` | `{mission:Mission, route:[string], orderedPoints:Point[]}` |
| `POST /api/auto/stop` | — | `{ok:true, mission:Mission}` |
| `POST /api/auto/review` | `{points:[{id,status,note?}]}` | `{session:SessionSummary}` |
| `POST /api/report/generate` | `{mapImage?:dataUrl}` | `{report:{file:"report.html",url:"/api/report",generatedAt}}` |
| `GET /api/report` | — | `text/html`（未生成→404） |
| `GET /api/events` | — | SSE 流（见 7.2） |
| `GET /api/map` | — | `{map: null \| {width,height,resolution,origin,version,name,data:number[]}}` |
| `GET /api/photo/:id` | — | `image/jpeg` |
| `GET /api/video/stream` | — | MJPEG 代理（`multipart/x-mixed-replace`） |

状态码补充：未连接车辆时 `/api/teleop|gimbal|photo|points` 返回 409；
自动巡检中 `/api/teleop|gimbal` 返回 409（design 5.6）；点位已归档 → 409。

### 7.1 `GET /api/state` 响应

```js
{
  serverTime: iso, version: "0.2.0", mock: boolean,
  mode: "idle"|"session",                 // 是否有活动会话
  session: null | SessionSummary,
  connection: {rosbridge:"connected"|"connecting"|"disconnected",
               video:"ok"|"unknown"|"error",
               lastError:null|string},
  vehicle: {                              // 来自 /patrol/status，可能为 null 字段
    mode:"mapping"|"navigation"|"idle"|null,
    pose:{x,y,yaw}|null, gimbal:{pitch,yaw}|null, moving:boolean,
    localizationReady:boolean, statusAgeMs:number|null,
    mission:{state,currentIndex,total}|null
  },
  quality: QualityResult,
  mission: null | Mission,
  reviewPending: number,                  // 仍为 pending 的点数
  can: {                                 // 前端据此禁用按钮
    startSession:bool, finishMap:bool, teleop:bool, gimbal:bool, photo:bool,
    markPoint:bool, autoCheck:bool, autoStart:bool, autoStop:bool,
    review:bool, report:bool, endSession:bool
  }
}
SessionSummary = Session 去掉大字段（无 map.data），另加：
  map: {name,width,height,resolution,origin,version,image} | null,
  pointCount, photoCount, autoPhotoCount
```

### 7.2 SSE（`GET /api/events`）

`retry: 3000`；首帧 `event: hello`，之后按需推送。所有 `data:` 都是单行 JSON。

| event | data |
|---|---|
| `hello` | `{serverTime, state}`（state 同 7.1） |
| `state` | `{serverTime, state}`（状态变化或 ≥2 s 心跳；节流 ≤5 Hz） |
| `map` | `{version,width,height,resolution,origin,name}`（前端收到后 GET /api/map） |
| `photo` | `{photo:Photo}` |
| `error` | `{message, detail?}` |
| `log` | `{level,message,at}`（可选，前端显示日志） |

SSE 断开时后端必须让车辆归零（design 5.6），并在断线时推送 `error`。

## 8. `lib/vehicle.mjs` 适配器接口（mock 与真车同构）

```js
class VehicleAdapter extends (await import('node:events')).EventEmitter {
  async connect(): Promise<void>
  async disconnect(): Promise<void>
  get connected(): boolean
  publishCommand(obj): void            // /patrol/command std_msgs/String JSON
  publishVelocity({linear,angular}): void   // /patrol/cmd_vel Twist
  publishGimbal({pitch,yaw}): void          // /patrol/gimbal JointState
  getStatus(): object|null             // 最近 /patrol/status（已 JSON.parse）
  getScan(): object|null               // 最近 /scan_raw 消息
  getMap(): Grid|null                  // 最近 /map（已 normalizeGrid）
  getMapMeta(): {version,width,height,resolution,origin}|null
  snapshot(): Promise<{buffer:Buffer,mime:string}>   // web_video_server 快照
  streamUrl(): string
  // 事件：'connection' {state:'connected'|'disconnected'|'error', detail?}
  //       'status' object, 'map' Grid, 'scan' object, 'event' object(patrol event)
}
```

## 9. 前端（`public/`）要求

- `index.html` 单页 + `app.js` + `styles.css`；`<html lang="zh-CN">`；无外部资源。
- 布局：顶部状态栏 / 中央地图 Canvas / 右侧控制区 / 底部点位与任务列表（design 6.1）。
- 键盘：W/S 前进后退、A/D 左右转、↑↓←→ 云台、X 拍照、Q 标点、E 删除选中、空格停止
  （design 6.2）；按下/松开状态驱动，10 Hz POST 状态；`blur`/`visibilitychange` 立即归零并 POST；
  输入框聚焦时忽略；阻止方向键滚动。
- 地图：Canvas 2D 绘制占据栅格（白=未知/浅灰=空闲/黑=占用）、机器人箭头、点位圆点
  （正常绿/异常黄/待检灰）、选中外圈、访问顺序连线与序号；滚轮缩放、拖拽平移、双击适配。
- SSE 断线自动重连并显示状态；`map` 事件后重新拉 `/api/map`（design 5.12）。
- 图传开关：`<img src="/api/video/stream?t=时间戳">`，默认关闭（design 5.10）。
- 质量面板显示每项指标、阈值、原因；等级用「就绪/警告/不足」文字 + 颜色。
- 自动巡检：前检查列表、TSP 顺序、当前点高亮、进度、错误；复核表（照片/状态按钮/备注），
  仍有 pending 时报告按钮禁用并说明原因。
- 报告：`window.open('/api/report')`，可打印。
- 模式 2 隐藏 Q/E 标点控件并显示“自由巡检不标点”。
- 所有 API 失败都要在界面显示可读错误，不得静默吞掉。

## 10. 运行与验收

```bash
cd host/patrol_web
node --test                                        # 单元测试
node --max-old-space-size=256 server.mjs --mock     # 无车演示
# Firefox 打开 http://127.0.0.1:8090
```
