# 提示词 · 大纲生成（user）
<!-- 输入变量：
  setting      —— 设定集摘要（由服务端拼装）
  volumes      —— 分卷数量（默认 3）
  chapters     —— 细纲章数（默认 30）
  target_words —— 每章目标字数
-->
【设定集（唯一真相源）】
{{setting}}

请生成分卷大纲（共 {{volumes}} 卷）和前 {{chapters}} 章的细纲。每章正文目标约 {{target_words}} 字，细纲的信息量要支撑得起这个篇幅。
只输出 JSON 对象。
