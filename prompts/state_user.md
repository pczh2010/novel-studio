# 提示词 · 状态追踪更新（user）
<!-- 输入变量：
  num     —— 章节序号
  title   —— 章节标题
  content —— 本章正文全文
  state   —— 当前状态 JSON
-->
【当前状态表】
{{state}}

【第 {{num}} 章 {{title}} 正文】
{{content}}

请输出更新后的完整状态表 JSON。
