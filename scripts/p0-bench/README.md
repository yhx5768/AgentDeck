# P0 前端内存 / CPU 基准

给 `docs/plans/p0-memory-optimization-report.html` 用的手动基准。不是 CI 测试：需要两个运行中的
测试实例（before / after）和本机 Chrome。它通过 CDP 打开真实页面，直接调用 app.js 里的
流式渲染 / artifact / 附件 / 如流函数，测的是真实代码路径，不是复刻逻辑。

## 用法

```bash
# 1) 起两个实例（假 CLI + 独立 data dir，别动 8321 的活实例）
CC_WEBUI_LISTEN=127.0.0.1:18321 CC_WEBUI_DATA_DIR=/tmp/p0-before \
  GATEWAY_TOKEN=p0-test-token ./cc-webui-before -config /tmp/p0-config.yaml &
CC_WEBUI_LISTEN=127.0.0.1:18322 CC_WEBUI_DATA_DIR=/tmp/p0-after \
  GATEWAY_TOKEN=p0-test-token ./cc-webui-after -config /tmp/p0-config.yaml &

# 2) 跑基准（token 走 ?token= 换 cookie）
node scripts/p0-bench/bench.mjs 'http://127.0.0.1:18322/?token=p0-test-token' \
  19445 /tmp/chrome-p0 /tmp/after.json after

# 3) 长流（1200 段 delta，约 20-40s）
STREAM_N=1200 node scripts/p0-bench/bench.mjs 'http://127.0.0.1:18322/?token=p0-test-token' \
  19446 /tmp/chrome-p0-long /tmp/after-long.json after-long
```

`bench.mjs` 会用 `--headless=new` 启动 Chrome，读 `performance.memory` 和 CDP
`Performance.getMetrics`，最后把结果写到 `outJson`。页面里的阶段：

- `stream`：240 / 1200 段 Markdown delta，测 `marked.parse` 次数、脚本耗时、堆峰值；
- `artifacts`：挂 3 个 HTML iframe + 2 个 Mermaid，再清空，检查 Set 引用；
- `infoflow`：20,137 字符如流信封，检查折叠态 / 展开态 `<pre>` 文本；
- `image`：3200×2200 JPEG 噪声图走真实 `attachFiles()`，检查 base64 体积和最终尺寸。

## 注意

- 只支持 macOS + 本机 Chrome（脚本里写死了 Chrome 路径）。
- before 二进制要包含**未改 P0 的** `web/app.js`；可以在工作区副本里用
  `git show HEAD:web/app.js > web/app.js` 还原后再 `go build`。
- 噪声图是最坏情况；真实截图压缩率通常高得多。
- 堆峰值会随 GC 时机波动，解析次数 / ScriptDuration 更稳定。
