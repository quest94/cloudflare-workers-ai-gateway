// /v1/models 的静态模型列表：数据在 models.json，选型理由记录于此。
//
//   @cf/qwen/qwen3-30b-a3b-fp8              极致省：MoE 仅 3B 激活，免费额度撑最久
//   @cf/zai-org/glm-4.7-flash               首选：原生多轮工具调用，对 Claude Code 最友好
//   @cf/qwen/qwen2.5-coder-32b-instruct     编程专用：写代码场景
//   @cf/google/gemma-4-26b-a4b-it           便宜且质量在线
//   @cf/openai/gpt-oss-20b                  推理 / agent 能力强的开源权重
//   @cf/mistralai/mistral-small-3.1-24b-instruct  多模态，稍贵
//   @cf/meta/llama-3.1-8b-instruct-awq      纯学习够，工具调用较弱
import models from "./models.json";

// 预序列化：/v1/models 每次请求直接返回字符串，省去重复 JSON.stringify
export const MODELS_JSON = JSON.stringify(models);
