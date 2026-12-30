# 提示词 · 重生成设定单项（user）
<!-- 环节：设定关·单项重生成 | 调用：POST /api/projects/:id/gen/setting_item | 模型用途：setting -->
<!-- 输入变量：
  key     —— 要重生成的字段名（world / factions / powerSystem / characters / mainConflict / pacing）
  current —— 该字段当前内容（JSON 或 null）
  setting —— 设定集其余部分的摘要（必须保持一致）
  idea    —— 原始创意
-->
用户希望只重做设定集中的「{{key}}」一项。

【原始创意】
{{idea}}

【设定集其他部分（不可改动，必须与之自洽）】
{{setting}}

【该项当前内容（供参考，用户不满意才重做）】
{{current}}

请只输出「{{key}}」这一项的 JSON 值（字段结构与设定集规范一致：characters 输出数组，其余输出字符串），不要包裹成对象，不要解释。
