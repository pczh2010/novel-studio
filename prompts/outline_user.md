# 提示词 · 大纲生成（user）
<!-- 输入变量：
  setting           —— 设定集摘要（由服务端拼装）
  volumes           —— 分卷数量（已有导入分卷时等于现有卷数，否则默认 3）
  chapters          —— 细纲章数（默认 30）
  target_words      —— 每章目标字数
  existing_volumes  —— 已有分卷（导入/既有大纲），必须逐卷保留补全
  existing_chapters —— 已有前 30 章细纲种子，必须保留并在此基础上细化
-->
【设定集（唯一真相源）】
{{setting}}

【已有分卷（必须全部保留，逐卷同 index、同卷名、同章节范围，只补全 summary，不得合并、删减、改名或重排）】
{{existing_volumes}}

【已有章节细纲（保留章号与已有安排，在此基础上细化，不得清空）】
{{existing_chapters}}

请生成分卷大纲（共 {{volumes}} 卷）和前 {{chapters}} 章的细纲。每章正文目标约 {{target_words}} 字，细纲的信息量要支撑得起这个篇幅。
若已有分卷不为空，volumes 必须与已有分卷一一对应、数量相同；chapters 必须给出完整的 {{chapters}} 章，不得返回空数组。
只输出 JSON 对象。
