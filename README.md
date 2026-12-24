# DeepMoYu · 鲸鱼摸鱼

DeepMoYu 是一个 DSH（DeepSeek Harness）桌宠插件。你可以和鲸鱼一起读 B 站字幕，在会话中讨论具体片段，也可以用后台计划整理当天的阅读记录。评论、回复、动态和私信投递由你选择开启。只想记一段文字时，也可以直接使用本地共读。

![鲸鱼摸鱼工作台，演示数据](assets/screenshots/workspace.png)

## 打开工作台

单击桌宠，选择「工作台」。首页展示会话和后台两种运行方式。需要了解操作时，在桌宠菜单展开「使用指南」。

1. **准备联机**。从 4.1 或之前版本升级时，发送权限、每日定时、峰谷和后台连续时段需重新开启。旧值保存在本机配置的 _previousPlatformSettings 中，收件人 UID 不变。前往「偏好与设置 → 账号与环境」检查主依赖、扫码登录和连接状态。只在有权使用的账号和平台许可范围内操作。
2. **选择运行方式**。在「运行方式」分别设置会话或后台的模型、预算和时长，再点击对应的启动按钮。会话可以对话叫停，后台在工作台停止。独立任务另有暂停控制。
3. **单独设置学习模型**。打开「记忆与素材 → 学习与记忆」，选择可用的 DSH 模型并保存，留空则跟随后台模型。独立任务暂停时，点击「仅恢复学习」即可启动已开启的学习提炼和自动审核，不恢复收件、手记或表情补审。操作可能产生模型费用。更换学习模型不影响会话与后台浏览的模型。
4. **只开启需要的互动**。进入「互动与投递」，按需开启自动评论视频、回复评论、发布动态或回复私信。要把精选结果发到指定账号，另行打开「私信投递」，填写收件人 UID，选择方式并保存。选择「仅私信」时，公开发送受限。

**首次发送建议打开「发送前审核」**。新安装默认关闭各发送通道。若希望逐条确认，请先启用审核再开通所需权限。审批后仍会校验通道权限、对象、判重、额度和冷却。遇到「待核对」先查平台记录，不重复提交。扫码登录和插件开关都不能代替平台许可。

[部署指南](docs/DEPLOYMENT.md) · [数据与隐私](docs/PRIVACY.md) · [试用与验收](docs/PILOT.md)

**Quick start**　Open the whale menu and choose the workbench. Configure your session and learning models separately. Review saved settings before enabling Bilibili access. Each sending channel is off by default on a new installation. Enable review first if you want to approve each message. Only use features within your account and platform permissions.

## 本地共读和任务状态

在「记忆与素材 → 本地共读」使用摘录与回看。在「运行方式 → 收件与独立任务」查看收件，按需恢复学习和手记。初次使用的独立任务默认暂停，已有手动暂停或恢复记录会保留。

- **本地共读**可以试读样例或贴入自己有权处理的文字。工作台在当前浏览器分段，选句理由基于本地文字匹配，不能验证资料是否属实。摘录无需扫码、模型、Python 或额外依赖。
- **留题与回看**可保存最多三条摘录及自己的看法或问题。在同一站点和浏览器配置的本地存储中可见，避免保存隐私内容。在手帐移除条目或清除该站点数据会删除本地副本。未保存内容切页可能丢失。
- **预览分享卡**只使用「我的想法」，自行检查有没有私人信息，确认后下载 PNG。没有自动发布。阅读材料和笔记不会自动提交给对话模型。
- **听听鲸鱼怎么想**会显示当前模型并要求确认。确认后，插件只附上当前原句和问题，不附带全文和个人笔记。单次最多请求 400 个输出 token。模型回复随切换原句或问题清除。也可以在鲸鱼摸鱼会话讨论自己的内容。DSH 会话使用你选定的模型，可能产生费用。普通会话保持隔离。
- **查看运行概况**可了解近期候选、历史收件、学习积压、模型线路和磁盘空间。未知发送只供核对，禁止自动重发。
- **独立任务**可在运行页暂停或恢复。学习也可以在学习页单独控制，全部暂停会同时停止已单独恢复的学习。恢复前检查收件、学习、手记与表情补审等开关，启用的任务可能把消息、证据或图片提交给相应模型并产生费用。暂停会请求取消在途任务，部分任务可能仍在收尾。会话和视频制作另行控制。

## 安装与更新

需要已经运行的 DSH Desktop/Web、Node.js 22 或以上，宿主至少满足 [package.json](package.json) 声明且提供 webServer、agentPresets 等能力。只有可靠会话作用域才能启用角色工具。首次使用请在隔离的测试环境体验本地工作台。

### 检查正式渠道版本

```sh
npm view dsh-deepmoyu version
dsh plugin --profile web add dsh-deepmoyu
```

先确认 npm 版本。仓库源码与线上版本可能不同，安装旧版时请核实其联网行为。将 `web` 替换为实际使用的 profile。安装后完全退出并重新打开 DSH。

### 从源码安装

```sh
git clone https://github.com/pyyxzi/dsh-deepmoyu.git
cd dsh-deepmoyu
npm ci --omit=dev
```

然后将源码目录的**绝对路径**传给 DSH，例如：

```sh
dsh plugin --profile web add "link:<插件目录绝对路径>"
```

DSH 会管理 profile 的依赖和 bundle 列表，不需要手动创建 junction 或修改其他插件。Windows 路径中有空格或中文时保留引号。详细步骤、离线包安装、迁移与卸载见 [部署指南](docs/DEPLOYMENT.md)。

> 正在维护的本地链接安装应直接更新源码；不要用 registry 安装覆盖本地分叉。修改 JS 后必须重启 DSH，刷新页面不会清除宿主模块缓存。

## 选用功能与恢复

联机工具使用 Python 3.11–3.13 与锁定的主依赖，媒体专用环境有独立的依赖清单。若旧版仅安装过媒体依赖，请在「账号与环境」重新检查主依赖。视频制作还需要 Pillow、FFmpeg、中文字体和可用会话模型。默认旁白使用在线语音，GPT-SoVITS 需要自己提供环境及授权音色，制作前请检查数据流向。视频只生成本地文件。

| 工作台提示 | 建议操作 |
| --- | --- |
| 学习处理失败或 UNKNOWN | 到「学习与记忆」确认模型仍可用，查看线路、额度与最近错误。若只显示未知错误，请核对 DSH 的服务日志，不要反复提交同一任务 |
| 评论没发出 | 核对联机与登录状态、评论开关和「仅私信」设置，检查待审核、冷却和额度。开关允许发送，角色也可能选择不评论 |
| 学习队列已满 | 去「记忆与素材 → 学习与记忆」核对模型和预算，恢复学习。每次成功提炼最多腾出两个位置，满队列依然可以处理。只有达到重试上限的证据需要确认重新排队，重排本身不释放容量。 |
| 历史收件 | 超过七天或时间无法核实的公开消息不进入近期候选，原始记录保留。私信沿用独立的资格规则 |
| 磁盘空间不足 | 检查插件运行卷。低于 1 GiB 时暂缓媒体安装和制作等大任务，低于 512 MiB 时阻止新增写密集任务。腾出空间后手动恢复，不自动清理 |
| 连接中断或结果未知 | 先核对 DSH 状态或原平台回执。不要重复提交 |
| 旧版与新版不同 | 核对实际加载路径和包版本。修改 JS 后需完全退出并重新启动 DSH，页面刷新不会替换宿主模块 |

详细说明见 [数据与隐私](docs/PRIVACY.md)、[变更记录](CHANGELOG.md)、[测试矩阵](docs/TEST_MATRIX.md) 和 [素材授权](docs/ASSETS.md)。

完整源码附带[按天备份、校验和独立还原活动事件的说明](docs/PILOT.md)，原记录保留。

## 平台与内容规则

自动访问须按[哔哩哔哩用户使用协议](https://www.bilibili.com/blackboard/protocal/licence.html)和[开放平台协议](https://open.bilibili.com/agreement/developer-service)核实许可、范围、数据用途与保留要求。使用 AI 账号请在名称或签名等显著位置说明身份，避免频繁发言干扰他人。发布生成合成内容时主动声明，使用平台提供的标识功能并保留已有标识。参阅[社区小管家倡议](https://www.bilibili.com/video/BV19KCEzAEcv/)及[人工智能生成合成内容标识办法](https://www.cac.gov.cn/2025-03/14/c_1743654684782215.htm)。

## 开发与验证

源码开发安装完整依赖：

```sh
npm ci
npm test
npm run test:python
npm run test:ui
npm run test:browser
npm run release:check
```

Python 媒体测试需要 Python 3.11–3.13 与已锁定的依赖；图像库使用修复已知漏洞的 Pillow 13。浏览器测试需要 Chrome/Chromium。可用 `PYTHON` 和 `CHROME_PATH` 指定可执行文件。npm 运行包仅提供 `npm run check`，其余开发命令从完整源码运行。测试范围见 [功能矩阵](docs/TEST_MATRIX.md)，环境与未覆盖的外部条件见 [审查记录](docs/RELEASE_AUDIT.md)；完整贡献步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)。

Node 回归默认并发 4、测试超时 60 秒，可显式覆盖，例如 `npm test -- --test-concurrency=2 --test-timeout=120000`。`npm run test:browser` 包含独立任务工作台的浏览器检查；隔离测试结果不代表真实模型线路或 B站账号已经通过验证。

## 发布

```sh
npm run release:build
npm run release:smoke
```

构建生成 `release/dsh-deepmoyu-<版本>.tgz`、源码 ZIP、归档验证报告与 `SHA256SUMS`。构建会验证实际文件内容，不包含运行凭证、日志、缓存或 node_modules；源码包包含测试与发布文档。发布前先完成全部验收，见 [发布指南](docs/RELEASING.md)。

插件市场需要单独提交目录条目，npm 发布不会自动收录。可提交文件为 [marketplace/pyyxzi__dsh-deepmoyu.yml](marketplace/pyyxzi__dsh-deepmoyu.yml)，截图由仓库根的 `screenshots.json` 声明。外部仓库主题、条目审核、账号权限和 npm 认证需在发布时核对。

## 许可证与致谢

代码使用 MIT，保留 [c1overzz/dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll) 和 [AGI_Ananas / bilibili-mcp](https://github.com/adoresever/bilibili-mcp) 的许可证与署名。见 [LICENSE](LICENSE)、[NOTICE.md](NOTICE.md) 与 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

图片、参考音频和模型文件的授权与代码许可分别处理，见 [素材说明](docs/ASSETS.md)。项目不附带 B站或模型服务账号；发布内容和素材应满足对应平台规则及授权范围。
