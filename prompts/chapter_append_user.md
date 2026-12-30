# 提示词 · 章节续写（user）
<!-- 环节：章节关·续写 | 调用：POST /api/projects/:id/gen/chapter (mode=append) | 模型用途：chapter -->
<!-- 输入变量：
  num             —— 章节序号
  title           —— 章节标题
  plan            —— 本章细纲 JSON
  setting         —— 设定集摘要
  state           —— 人物状态 JSON
  existing        —— 本章已写正文的末尾 1200 字
  remaining_words —— 还需补足的字数
-->
下面是第 {{num}} 章《{{title}}》已经写好的部分（只展示末尾）。请紧接最后一句无缝续写，完成细纲中尚未完成的部分，并以钩子收尾。

【本章细纲】
{{plan}}

【设定集摘要】
{{setting}}

【人物状态】
{{state}}

【已有正文末尾】
{{existing}}

续写约 {{remaining_words}} 字。只输出续写的正文，不要重复已有内容，不要任何说明。

{{checks}}
