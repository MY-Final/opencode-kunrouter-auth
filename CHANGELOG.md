# 更新日志

本文件记录主要版本变化，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.11.0] - 2026-12-04

### 新增
- **额度卡「重新签发密钥」按钮**（只有浏览器授权的账号）：先确认，再调站点新开的 `POST /api/desktop/keys/rotate`，站点按令牌认出本机这台安装、原地换掉它那把 Key（控制台里还是同一行），插件把新 Key 写回 Magpie，旧 Key 立刻失效。路径和请求体都不带 Key id，插件签不到别的设备；在控制台删了 Key 之后同一条路也能签回来。
- **401 自动恢复改走重签**：浏览器授权的账号 `/v1` 返回 401 时，插件用 `POST /api/desktop/keys/rotate` 重签本机这把再重试，和卡片按钮同一条路，不会在控制台里多出一把「Magpie」Key。手工填的整账号令牌仍走老路 `POST /api/desktop/keys` 新建（那种令牌建得出 Key）。
### 变更
- **README「站点侧权限」改写**：0.10.2 的说明（浏览器令牌签不了 Key）对应的服务端现在补上了 `/desktop/keys/rotate` 和它在 Magpie 令牌允许列表里的两条只读路由。更老的站点没有这条接口时，插件不报错乱建 Key，只提示到控制台处理。
- **重签回来的分组只认站点回的**：`reissueOwnKey` 不再拿授权时的 `metadata.group` 顶上。那个值只是授权瞬间的快照，用户之后在控制台改过分组，用它写回会把错误的分组记进账号；站点没回分组就保持原样。
- **控制台禁用的 Key 不会被打回启用**：站点若返回 409 `DESKTOP_KEY_DISABLED`（用户自己关掉了这把 Key），插件按「签不出来」处理，进和 404 一样的 60 秒冷却，失败提示里指到控制台「令牌」页，不反复重试、也不假装成功。
- 老版本的授权账号没有 `metadata.mode`，按主 key 的形状认（`sk-` 开头是浏览器授权，否则是手工令牌），所以升级后按钮和自动恢复都接得上。

### 验证
- `provider.test.mjs` 新增两条卡片测试和一条自动恢复断言：重签只打 `/api/desktop/keys/rotate`、`Bearer` 是访问令牌、请求体是 `{}`、新 Key 遮罩后才上卡片、`auth.set` 写回 `key`/`metadata.apiKey`/`apiKeyId` 且保留访问令牌；站点 404 和手工令牌两条路都不乱建 Key。按「把实现破坏后变红」验过（改错路径、去掉写回、去掉 mode 形状兜底，各自变红）。
- 服务端（`D:\clawWorkSpeace\new-api`）`TestMagpieAccessTokenManagesItsOwnKey` 通过：本机原行换 Key、计数不变、旧 Key 消失；列表只回本机这一把、读别的 Key 是 403；同账号第二台设备的令牌只签它自己那把；带 `desktop_keys:write` 的普通后台令牌被拒；被禁用的 Key 返回 409 `DESKTOP_KEY_DISABLED` 且状态不变；PAT 失效后拒绝。`TestRotateMagpieAPITokenWithOneConnection` 用 `SQL_MAX_OPEN_CONNS=1` 的 SQLite 验证事务内计数不会自锁（把计数换回全局 `DB` 后该测试 30 秒超时，换回事务句柄后通过）。`go test ./middleware ./controller ./router` 全绿，`go build ./...`、`gofmt -l`、Windows/Linux `go vet` 均通过；前端 `bunx vitest run src/features/auth/desktop src/features/usage-logs/audit`（101 项）与 `bun run typecheck` 通过。
- `npm test` 通过（75 项），含分组兜底和 409 两条新断言。

## [0.10.2] - 2026-12-04

### 新增
- **额度卡「打开控制台」按钮**：`auth.usage` 返回 `actions`，`auth.action` 处理点击，点了在浏览器打开 `https://wcnmb.si/console`（Magpie v0.1.5169 起；`input.magpie.cardActions` 说出宿主认这个，老宿主不显示按钮）。只打开 `https:` 页面；本地联调的非 https 地址只写在消息里。TUI（`a`）、菜单栏面板和 `magpie quota action kunrouter open-console` 都能按。

### 变更
- **更正：浏览器授权拿到的访问令牌签不了新 Key。** 实测站点对它打 `GET/POST /api/desktop/keys` 返回 403 `ACCESS_TOKEN_SCOPE_DENIED`（「Magpie authorization cannot access this route」），而 `/api/user/self`、`/api/subscription/*` 正常。原先 README 和 0.5.0 的说明承诺「删了 Key 后插件自动重签」对浏览器授权账号不成立。现在 README 写清：自动重签只对手工填入的后台访问令牌（权限整账号）有效；浏览器授权账号请用「打开控制台」在「令牌」页新建 Key 后重新登录。401 时的重签代码保留（手工令牌仍走这条路），只是它不再是浏览器授权账号的解法。
- 因此没有把「重新签发密钥」做成卡片按钮：站点不放这个作用域，按钮按下去只会失败。等站点给 Magpie 应用的令牌放开 `/api/desktop/keys`，再加回来。

### 验证
- `provider.test.mjs` 新增三条卡片测试：只有宿主声明 `cardActions` 时才报按钮；三种账号（正常/只有 sk-/令牌过期）都只报「打开控制台」且 id、标签长度是宿主会保留的写法；`open-console` 返回的是 `https:` 地址，未知 id 报错不执行。三条都按「把实现破坏后变红」验过。
- 真实 Magpie 0.1.5235：Usage 页卡片出现「打开控制台」，`magpie quota action kunrouter` 列出 `open-console`，`magpie quota action kunrouter open-console` 返回 `https://wcnmb.si/console`。
- 实测站点：用浏览器授权的访问令牌打 `/api/desktop/keys` 得 403 `ACCESS_TOKEN_SCOPE_DENIED`；`/api/user/self`、`/api/status` 得 200。
- `npm test` 通过（71 项）。

## [0.10.1] - 2026-12-04

### 变更
- **宿主版本门槛**：`package.json` 增加 `engines.magpie: ">=0.1.4085"`。Magpie 从 v0.1.5515 起在更新插件时读这个字段（`internal/plugin/needs.go`），机器上的 Magpie 太老就留在旧版插件，不会被装上一个跑不动的版本；更老的 Magpie 忽略该字段，行为不变。
- **「走直连域名」画到账号下面**：`direct_api` 管的是整个插件的请求地址，加上 `placement: "top"`（Magpie #5269，v0.1.2985 起），编辑器把它画在账号与 Routing 之间，而不是混在模型开关里；老版本忽略该字段，照旧画在模型下面。

### 验证
- 新增 `package.test.mjs`：`engines.magpie` 必须是 Magpie 认的 `>=x.y.z` 形式，且 `x-kunrouter-client` 报的 `VERSION` 与 `package.json` 一致。
- `provider.test.mjs` 增加选项断言：只有 `direct_api` 带 `placement: "top"`，且所有选项 key 与 placement 都是 Magpie 的宿主会保留的写法。
- `npm test` 通过（69 项）。

## [0.10.0] - 2026-11-30

### 新增
- **模型价格**：读取站点公开的 `/api/pricing` 填进 Magpie 的模型目录，并乘账号分组倍率。本站用表达式计费（`billing_mode: "tiered_expr"`），系数就是美元 / 每百万 token，直接取表达式里的标准档（本站 `model_ratio` 在这些模型上只是 37.5 的占位值，按它换算会贵出一个数量级）；没有表达式的站点按 new-api 的倍率换算（`model_ratio` 1 = $2 / 1M token，输出乘 `completion_ratio`，缓存读/写按 `cache_ratio` / `create_cache_ratio`，缺省 1 / 1.25）。授权时存下的分组名和价目表键名只差分隔符时也认得出，认不出就按 Key 读一次实时分组再算。按次、按张（`fixed(…) * image_count`）、按秒计价的模型不给编造的每 token 价，免费模型标为免费，读不到价目时模型列表照常返回。
- **原生多协议**：站点在价目表里声明的端点决定模型走 Chat Completions、Responses、Anthropic Messages 还是 Gemini，每种协议按自己的路径签鉴权头；Gemini 使用 `/v1beta` 并保留流式查询参数。
- **模态**：同一声明里的 `embeddings`、`jina-rerank`、`image-generation`、`openai-video` 和语音端点写成模型的输入/输出能力，嵌入、重排、TTS 模型不再进出聊天列表，但仍留在对应路由里。
- **「探测模型协议」选项**（默认关）：站点没有声明端点时按模型发最小真实请求试出协议，带计费提示、并发与请求数上限、超时、取消和按密钥隔离的缓存；每次探测都通过 Magpie 的用量账本上报（`protocol_probe`）。
- 四个选项补齐英文、繁體中文、日文、德文。
- **推理档位**：接口没给档位时，GPT-5.6 起的 Sol / Astra / Terra / Luna 和 GPT-6 系列给到 `max`（此前停在 `xhigh`），Magpie 会在这些家族上自己加上 Codex 的 Ultra 并按 `max` 发出；插件本身不列 `ultra`，因为它不是 API 的档位（本站实测收到 `ultra` 直接 502）。宿主里存着的旧四档会被这次发现替换掉。

### 修复
- 备用 Messages 和 Gemini 协议按实际端点设置鉴权头，重签密钥后同步替换。
- 直连模型列表回退主站时，协议探测沿用真正读到的域名；限流等短暂故障不会抹掉此前确认的协议。

### 验证
- 增加价格换算（表达式计费与高低峰/分段档位、分组倍率、缓存默认值、免费与按次/按张模型）、端点→协议与模态、探测上报、选项多语言、价目表读取失败不影响模型列表的回归测试；`npm test` 全部通过。
- 用站点公开的 `/api/pricing` 实际返回（37 个模型）对过换算：27 个每 token 计价、2 个免费、8 个按张计价的判为无价，`gpt-6.2-sol` / `gpt-6.2-astra` 等表达式价与站点公告一致。
- 用真实 Key 对过推理档位：`/v1/models` 不带任何档位声明；`gpt-6.2-sol` 带 `reasoning_effort: max` 和 `xhigh` 都是 200，带 `ultra` 是 502。
- 未做：没有用真实账号走一遍「按 Key 读实时分组」和价目表在 Magpie 里的展示（需要 `sk-` 密钥登录），分组倍率按价目表的 `group_ratio` 计算；README 里写明了读不到时的行为。

> 0.9.0 曾发布过一版多协议支持，随后在仓库里整体撤回；0.10.0 把它连同价格、模态和选项多语言一起重新发布，npm 上的 0.9.0 用户升到 0.10.0 即可。

## [0.8.7] - 2026-11-22

### 修复
- Magpie 中未知上下文窗口改为上报 `0`，移除内置占位模型和动态模型的 128K 兜底上限，避免将供应商统一设置的 1M 限制到 128K；独立 OpenCode 保留原有兼容默认值。
- 上下文窗口支持 `context_length`，无效字段会继续尝试其他接口字段和宿主已有值；接口明确声明的真实窗口仍然保留。

### 验证
- 增加占位模型、发现失败、重复刷新、字段兼容与无效值、宿主已有窗口、真实 128K 上限及独立 OpenCode 兼容性的回归测试。

## [0.8.6] - 2026-11-16

### 变更
- 将 KunRouter 的插件和供应商图标更新为网站图标，并随插件发布图片。

## [0.8.5] - 2026-11-15

### 修复
- `KUNROUTER_AUTH_ORIGIN` 现在会真正改写浏览器授权页域名，并保留服务端签发的一次性 flow；默认授权入口改为 `https://wcnmb.fun`。
- 登录页直接提供 `wcnmb.fun`、`wcnmb.si`、`kuncode.120403.xyz` 三个选择，用户不必猜当前该用哪个入口；环境变量只调整推荐顺序。
- 三个公网控制台都使用同一个本地 `127.0.0.1` 回调；`direct.*` 仅用于模型 API，不受信任或格式错误的授权域名会在发起请求前返回明确提示。

## [0.8.4] - 2026-11-15

### 修复
- 模型发现返回完整能力和推理档位，供 Codex 选择思考程度；优先使用接口声明和宿主已有值。
- 用量路由遵循计费模式与钱包兜底规则，零钱包不再阻断可用订阅，多个套餐择可用者。
- 用量接口并行读取并共享取消和超时预算，套餐名称失败不再导致订阅额度消失。
- 忽略已到期订阅和无效时间，避免异常数值破坏额度卡；移除钱包行中含义不明确的用户累计消费。
- 区分认证失效与 403 权限不足，签到关闭时跳过；浏览器授权超时或取消后释放端口。
- 模型验证和发现遵循域名设置，网络故障回退一次主站，取消请求不再重试。
- 密钥分组支持精确 ID 与分页匹配，不再将不匹配的唯一项作为当前 Key。

### 验证
- 增加供应商能力、计费模式、部分故障、取消和 SSE 用量透传的回归测试，以及 Windows / Linux PR 测试工作流。
- 首次打开面板的自动模型刷新仍由 Magpie 宿主调度，单独追踪于 #21。

## [0.8.3] - 2026-11-12

### 修复
- 订阅总额和日/周/月滚动窗口恢复为进度条展示；剩余额度仍写在说明文字里。

## [0.8.2] - 2026-11-12

### 修复
- 签到奖励按站点的额度比例换算，与钱包余额使用相同单位。

## [0.8.1] - 2026-11-11

### 变更
- 额度卡精简为套餐、日/周/月滚动额度、钱包三类。
- 订阅行改为「剩余 / 总额」，滚动窗口改为「剩余 / 上限」，到期时间只显示日期。
- 分组和非默认计费优先级并入顶部套餐名，不再单独占一行。

### 移除
- 去掉「账号」「说明」和旧版「本期配额」行，不再从对话响应解析 `usage.quota`。

## [0.8.0] - 2026-11-11

### 新增
- 额度卡改为读取 `/api/subscription/self` 和 `/api/subscription/plans`，显示订阅套餐名称、总额、已用、剩余和到期时间。
- 订阅内的日/周/月滚动窗口分别显示额度、已用、剩余、窗口时长和下一次释放时间。
- 显示账号当前的计费优先级（优先订阅 / 优先钱包 / 仅订阅 / 仅钱包）。
- 订阅额度允许钱包兜底时按 `aside` 展示，不影响 Magpie 继续路由。

### 变更
- `period_window` 选项改为控制订阅额度展示；关掉后仍保留钱包余额。
- 服务端需要允许 Magpie 读取 `GET /api/subscription/self` 与 `GET /api/subscription/plans`。

## [0.7.0] - 2026-11-07

### 变更
- 重新登录改为覆盖原来的账号，不再生成 `kunrouter#xxxxxx` 的第二条记录，换 Key 不用先登出。
- 手动登录入口更名为「手动填写 / 更换访问令牌 + API 密钥」，并且只问这两项，不再额外要求重复粘贴一次 `sk-`。

## [0.6.0] - 2026-11-07

集中修复此前记录的 9 个 issue（#4–#12）。

### 修复
- 流式（SSE）响应现在也会解析 `usage.quota`，本期配额不再只对非流式请求生效。
- 只填访问令牌、没有 `sk-` 密钥时，直接返回可读的 401 提示，不再把访问令牌发到 `/v1`。
- 邀请码被禁用 / 过期 / 名额满时，自动隐藏注册入口，不再让用户点进去才看到报错。
- 钱包窗口单位跟随站点币种（`custom_currency_symbol`），不再写死 USD。
- `/api/status`、`/api/user/self`、`/api/user/checkin`、`/v1/models`、`/api/desktop/keys` 统一加 10 秒超时。
- 直连域名网络层失败时回退一次主站 `/v1`，避免整站明明可用却全部超时。
- 额度卡的分组改为读取 `/api/desktop/keys` 的实时分组，读不到才退回授权时快照并标注。

### 安全
- 浏览器授权地址校验收紧到 `/desktop/authorize`，不再放行信任域上的任意路径。

### 变更
- 邀请码支持 `KUNROUTER_INVITE_CODE` 覆盖，不用改代码发版。
- 新增 `registration_entry` 开关，可一键隐藏注册入口。
- 注册入口文案补充「仅新用户」和剩余名额。

## [0.5.0] - 2026-11-07

### 新增
- 用户在本站控制台删除 Key 后，插件用访问令牌自动重签一把同名 Key 并写回 Magpie，无需重新授权。

## [0.4.1] - 2026-11-07

### 变更
- 邀请入口文案统一为「鸡蛋」。

## [0.4.0] - 2026-11-07

### 新增
- Magpie 专属邀请码注册入口，注册页自动填入邀请码。
- 授权回调信任域名白名单（`wcnmb.si` / `wcnmb.fun` / `kuncode.120403.xyz` 及子域）。

## [0.3.0] - 2026-11-07

### 新增
- 浏览器一键授权：PKCE + 随机 `state` + 本机 loopback 回调，一次性授权码换取访问令牌和 `sk-` 密钥。
- 授权时可选模型分组，重新授权会轮换凭据。

## [0.1.0] - 2026-11-06

### 新增
- 首个版本：KunRouter 供应商插件，支持 magpie / OpenCode。
- 钱包余额窗口（`/api/user/self`）与本期配额窗口（对话响应）。
- 双凭据处理：访问令牌读 `/api`，`sk-` 密钥请求 `/v1`。
- 供应商选项框：`direct_api`（直连域名）、`period_window`（本期配额栏）。
