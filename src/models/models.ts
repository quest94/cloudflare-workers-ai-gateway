// /v1/models 的静态模型列表：数据在 models.json。
// 当前列表为空：旧模型数据已作废清除，待重新选型后补充。
import models from "./models.json";

// 预序列化：/v1/models 每次请求直接返回字符串，省去重复 JSON.stringify
export const MODELS_JSON = JSON.stringify(models);
