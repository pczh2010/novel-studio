# 提示词 · 章节正文（user）
<!-- 输入变量：
  num          —— 章节序号
  title        —— 章节标题
  plan         —— 本章细纲 JSON
  setting      —— 设定集摘要
  state        —— 人物状态/伏笔/时间线 JSON
  prevTitle    —— 上一章标题
  prevEnding   —— 上一章正文结尾 800 字
  target_words —— 目标字数
-->
【本章细纲】第 {{num}} 章 {{title}}
{{plan}}

【设定集摘要】
{{setting}}

【人物状态 / 伏笔】
{{state}}

【上一章结尾】（{{prevTitle}}）
{{prevEnding}}

请写出第 {{num}} 章正文，约 {{target_words}} 字。

{{checks}}
