# 提示词 · 单章细纲（user）
<!-- 输入变量：
  num        —— 章节序号
  setting    —— 设定集摘要
  outline    —— 整体大纲 JSON
  prevTitle  —— 上一章标题
  prevEnding —— 上一章正文结尾 600 字
  state      —— 人物状态/伏笔/时间线 JSON
-->
请为第 {{num}} 章写细纲。

【设定集】
{{setting}}

【整体大纲】
{{outline}}

【上一章】{{prevTitle}}
结尾片段：{{prevEnding}}

【当前人物状态 / 伏笔 / 时间线】
{{state}}

只输出 JSON。

{{checks}}
细纲必须写清：本章故事时间（年份/季节）、在场人物名单（cast 字段，逗号分隔）、谁不在场。只输出 JSON，字段含 title/core/conflict/hook/cast/storyTime。
细纲必须写清本章地点（location）与行程（travel），按地图距离/交通耗时安排出发到达时间。
