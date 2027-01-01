# AI 小说创作台 · 初稿（MVP）

用户给一个创意，AI 补全世界观与大纲；用户逐关核查修改，AI 按确认的设定逐章生成正文。
单用户本地网页应用，无需登录，零第三方依赖。

## 启动

**环境要求**：Node.js ≥ 22（使用内置 `node:sqlite`，无需 `npm install`）。

- **Windows**：双击 `启动.bat`
- **macOS / Linux**：`bash start.sh`（或直接 `node server.js`）
- 启动后浏览器打开 <http://127.0.0.1:5173>

可用环境变量：`PORT`（默认 5173）、`NOVEL_DB`（数据库路径，默认 `data/novel.db`）。

## 第一次使用

1. 右上/左侧「设置」→ 填 OpenAI 协议接口：`base_url`、`api_key`、模型名（支持 orcarouter 等兼容接口）；可单独指定「正文模型」用于章节生成。点「测试连接」确认。
2. 新建作品 → 填题材与梗概（可留空让 AI 给三个备选）。已有完整梗概的，点首页「📥 导入梗概新建」：上传 .md/.txt（可多选合并）或粘贴文本，系统按 Markdown 标题分段解析（书名/一句话梗概/主题定调/主角与人物/地点/力量体系/文风/避坑/分卷大纲/伏笔），预览映射明细、勾选字段后确认创建。已有作品点右上「📥 导入梗概」可追加导入：只追加不覆盖，同名人物/分卷报冲突并把导入内容存入设定备注，未映射段落进「设定档案备注」。
3. **设定关**：生成完整设定集，逐项编辑或单项重生成，满意后「锁定设定」。
4. 可选：在「文风档案」输入作者名或粘贴样本章节，生成文风档案，写作时自动注入。
5. **大纲关**：生成分卷大纲 + 前 30 章细纲，点击章节可改标题/事件/冲突/钩子。
6. **章节关**：逐章「生成本章」→ 直接改正文 → 「确认本章」。确认后 AI 自动更新人物状态、伏笔清单、时间线；也可在右侧手动修改。

密钥保存在本机数据库 `data/novel.db`，调用模型时会发送给所配置的模型服务商。

## 目录结构

```
novel-studio/
├── server.js          后端：SQLite 存储 + API + OpenAI 协议流式转发
├── prompts/           提示词模板（每个生成环节一份，顶部注释写明输入变量）
│   ├── ideas_system.md / ideas_user.md                 创意备选
│   ├── setting_system.md / setting_user.md             设定集生成
│   ├── setting_item_user.md                            设定单项重生成
│   ├── outline_system.md / outline_user.md             分卷大纲 + 细纲
│   ├── chapter_plan_system.md / chapter_plan_user.md   单章细纲
│   ├── chapter_system.md / chapter_user.md             章节正文
│   ├── chapter_append_user.md                          章节续写
│   ├── state_system.md / state_user.md                 状态追踪更新
│   └── style_system.md / style_user.md                 文风分析
├── public/            前端单页（index.html / app.js / style.css）
├── data/novel.db      SQLite 数据库（首次运行自动创建）
├── 启动.bat / start.sh
└── README.md
```

提示词模板语法：`{{变量}}` 由服务端替换；每次生成都会重新读取文件，改完无需重启。

## 数据结构

- **projects**：`settings_json`（设定集）、`outline_json`（分卷 + 细纲）、`style_json`（文风档案）、`state_json`（人物状态 / 伏笔 / 时间线）、`status`（当前关卡）、`stage_locks_json`
- **chapters**：`num`、`title`、`plan_json`（core / conflict / hook）、`content`、`words`、`status`（planned → draft → confirmed）
- **app_settings**：模型接口配置（key = `llm`）

状态表结构（`state_json`）：
```json
{
  "characters":   [{"name":"","location":"","level":"","relations":"","items":""}],
  "foreshadows":  [{"id":"F1","desc":"","plantedChapter":1,"resolveChapter":null,"resolved":false}],
  "timeline":     [{"chapter":1,"time":"第1天","event":""}]
}
```

## API 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/api/projects` | 列表 / 新建 |
| GET/PUT/DELETE | `/api/projects/:id` | 读取 / 保存字段 / 删除 |
| PUT | `/api/projects/:id/chapters` | 保存章节（按 num upsert） |
| POST | `/api/projects/:id/confirm` | 确认章节并自动更新状态 |
| GET | `/api/projects/:id/export` | 导出正文 TXT（书名 + 已生成章节） |
| GET | `/api/projects/:id/export-all` | 导出全部 TXT（创意 + 设定集 + 文风档案 + 大纲细纲 + 状态 + 全部正文） |
| POST | `/api/projects/:id/gen/{ideas,setting,setting_item,outline,chapter_plan,chapter,style,state}` | 各生成环节 |
| POST | `/api/import/preview` | 解析梗概文本，返回字段映射预览（不落库） |
| POST | `/api/projects/import` | 用导入草稿新建作品 |
| POST | `/api/projects/:id/import` | 导入追加到已有作品（不覆盖，返回冲突报告） |
| GET/POST | `/api/settings` | 读取 / 保存模型配置 |
| POST | `/api/test` | 测试模型连接 |
| GET | `/api/events` | SSE，流式输出正文 |

## 本版范围（MVP）

- ✅ 创意输入 → 设定生成/编辑/锁定 → 大纲生成/编辑 → 逐章生成/编辑/续写/确认
- ✅ 文风模仿：作者名分析 / 样本章节分析，写作时注入
- ✅ 项目列表、自动保存（每次保存写库）、导出 TXT
- ✅ 人物状态 / 伏笔 / 时间线追踪，确认章节后自动更新，可手改
- ⏳ 第二版：评论关（读者评论分析与采纳）、EPUB 导出（封面生成）、发布到小说站、Docker

## 已知限制

- 本应用无登录保护（单用户本地应用），不要直接暴露到公网；如需远程访问，请自行加反向代理鉴权等保护。

- 「按作者名分析文风」依赖模型自身对该作者的了解，不会联网搜索；粘贴样本章节更准确。
- 改设定后只提示「可能受影响」，尚未自动定位受影响的具体章节。
- 确认章节时的状态更新若失败，会弹提示但不阻塞确认，可在右侧手改后保存。

## Windows 版

解压 `AI小说创作台-Windows版.zip` 后双击 `AI小说创作台.exe` 即可，数据存 exe 同目录 `data/`，接口仍为 OpenAI 协议（本地模型填 Ollama/llama.cpp 的 `/v1` 地址即可）。打包：`bash scripts/build-windows.sh`（Electron 39 壳，Linux 可交叉打包）。

## v1.0.9 细节自动检查（2027-01-01）
生成前注入细节硬规则（时间线锚点、在场人物名单、代词指代、生活常识、通俗语言、民俗规矩）；设定关新增「民俗规矩与常识禁忌」可填（如聘猫），生成自动带入。生成后质量检查新增四类：时间顺序（年份/年龄倒退）、在场人物（不在场说话、动物说人话）、代词指代（他/她/它混用）、生活常识（竹编漏水装水、蒸熟再洗、小鱼挣脱、季节物产、年代物件、聘猫说买猫），另加语言AI味/书面腔检测（时辰等文言词、书面词密度）。同类合并、每章每类封顶，日常文不刷屏；一键重写问题段带具体问题与硬规则。

## v1.1.0 地图（2027-01-01）
设定关新增「地图」：根据梗概/设定自动生成地点节点、距离、交通方式、耗时与年代可用性（如资阳乡下→镇上→成都→哈尔滨→上海，步行/自行车/大巴/绿皮火车/动车高铁/飞机，含高铁约2010年后逐步开通等年代限制），可查看可编辑（增删地点路线、改距离耗时）。导入梗概自动带地图；细纲/正文生成时注入相关路线与行程硬规则，细纲新增地点/行程字段；质量检查新增行程时间错位检测（同章跨地点耗时不合理、明说耗时太短、年代交通穿帮），按地图抓瞬移。

## v1.2.0 人物关系导图（2027-01-01）
设定关新增「人物关系导图」：根据梗概生成人物节点与关系（亲属/玩伴/同学/邻里，乡村互相听说），导图可视化查看、表格可编辑；生成细纲/正文时注入相关人物关系与联系频率、通讯年代（座机/短信QQ/微信视频按年代），检查抓本该认识却写成不认识、通讯年代穿帮、亲属玩伴长期断档。导入梗概自动带关系导图。

## 许可证

MIT，见 [LICENSE](LICENSE)。
