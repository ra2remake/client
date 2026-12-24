# 联机输入输出适配器

`@ra2remake/client` 依赖 `@ra2remake/engine`，使用标准 WebSocket，可在浏览器或 Node.js 22.15 及更新版本使用。工作区根运行 `npm run build` 进行构建。

1. 通过 `new Connection(receive)` 订阅房间、聊天和记录消息。调用 `connect(address, user, { mods, maps })` 提交支持的 MOD 摘要和地图哈希。
2. 联机协议当前为第 5 版，请使用同版本的服务器。参战者发送带房间版本的 `prepare` 切换准备状态，房主发送 `start` 后，所有参战者通过 `confirm` 确认或取消。观众通过 `watch` 加入，跳过准备和确认。
3. 在收到 `begin` 后，根据房间的有序依赖和地图准备本地规则与资源，再调用 `connection.bind(begin, packs, mapId)` 取得 `OnlineSeat`。本地模拟摘要必须匹配。
4. 加载时发送 `progress`（0–99）。将 `seat.match` 交给已有观察与控制界面。资源准备好后调用 `connection.ready(seat)`，等待房间进入 `playing`。
5. `NetworkInput` 只转发玩家意图。服务器分配指令身份、顺序和生效帧。`NetworkOutput` 逐帧合并获授权的观察，`seat.onFrame` 在更新后通知宿主。客户端不能推进模拟。`Connection` 在一次同步操作结束时将同一房间的多条指令合成 `inputs`，每包最多 128 条。控制消息和主动关闭前会按顺序发出尚未发送的指令。
6. 观众与战败席位的 `seat.grant.readOnly` 为真。使用 `seat.focus(id)` 切换到 `seat.grant.choices` 中的视角，0 代表全局。收到 `seat.onView` 后重新绑定观察和渲染缓存。
7. 发送 `{type:'leave'}` 主动离开，使用 `connection.close()` 断开连接。协议来自 `@ra2remake/engine/apps/network.js`，跨前端的房间模型位于 `@ra2remake/view/apps/online.js`。
