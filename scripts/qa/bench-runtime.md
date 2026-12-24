# 本地插件稳定性探针

在源码目录中用 Node 22 或以上版本单独运行。探针启动真实的插件入口，使用合成宿主、临时运行目录、约 1.7 MB 合成状态与旧版开关。插件运行于本地模式，独立任务暂停。探针禁止主动连接、模型调用和子进程，在本地模式下要求后台模型桥没有启动，检查卸载后的定时器与监听。请勿将此脚本作为模块导入宿主，它会在独立测试进程中设置临时环境变量并替换网络及进程调用。

~~~sh
node scripts/qa/bench-runtime.mjs --duration=30s --mode=mixed --sample=1s --poll=250ms
node scripts/qa/bench-runtime.mjs --duration=15m --mode=idle --sample=10s
node scripts/qa/bench-runtime.mjs --duration=8h --mode=mixed --sample=30s > soak.json
~~~

- idle 每 30 秒查询一次，active 每 5 秒一次，hidden 不发查询。mixed 将时长三等分，按上述顺序切换。传入 poll 会覆盖前两种模式的查询间隔，用于压力测试。所有查询在进程内执行，无 HTTP 客户端。首个请求读完整状态，后续携带服务端返回的修订号，数据变化时仍可收到全量响应。
- 时长可用 ms、s、m、h，默认为 30 秒。最长 24 小时，每次最多 10000 个样本。按 Ctrl+C 会尝试取消、释放资源和删除临时目录，并返回非零退出状态。不要强制杀进程，否则无法保证清理。
- JSON 报告中 processCpuPercentOneCore 是整个探针进程在加载完成后的单核 CPU 百分比。peakSampleIncreaseMiB 是采样时 RSS 最大值相对加载前同进程的增量。hourlyMedianGrowthMiB 比较预热一分钟后的首小时和末小时 RSS 中位数，时长不足 121 分钟时留空。statusMs.full 含冷启动，hotFull 排除首次全量响应，unchanged 是未变化的响应。分位数采用最近秩法，样本量 n 很少时不要外推。
- ok 表示探针执行完成、计时器与监听均清理、未发现受限调用。请另外检查延迟、资源目标及测量时长。报告不记录用户资料、令牌、模型参数、原文、路径或完整 API 应答。
- 此探针不含真实 Desktop、浏览器界面、付费模型和视频进程。实际 DSH 插件的增量内存与 CPU 仍需在同一真实宿主上启用和禁用插件做对照。不要把加速轮询的短测值当作日常空闲表现。
