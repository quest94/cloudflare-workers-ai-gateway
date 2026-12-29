# models/ 模型列表

| 文件 | 职责 |
|------|------|
| `models.json` | `/v1/models` 模型列表数据（OpenAI `list` 格式；当前列表为空，待重新选型） |
| `models.ts` | 预序列化导出 `MODELS_JSON`（每次请求直接返回字符串，省去重复 JSON.stringify） |

## 约束

- 模型 ID 必须与所配置上游实际可用模型一致；新增/替换模型只改 `models.json`。
- 新增模型沿用既有结构即可（当前不含 `created` 等动态字段）。
