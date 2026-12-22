# 运行可靠性、模型路由与调试

## 配置模型并发与选模策略

以下为启动配置中 `ai.llm` 的示例。单价仅用于说明，请替换为供应商的实际开价。两个模型都需要在业务环境中配置有效的服务地址、密钥及模型名。

```js
const llm = {
  default: 'standard',
  fallbacks: ['economy'],
  routing: {
    strategy: 'balanced',
    byPurpose: { summary: 'cost', review: 'ordered', chat: 'latency' },
    expectedOutputTokens: 512,
  },
  models: {
    standard: {
      model: process.env.STANDARD_MODEL, apiKey: process.env.STANDARD_KEY,
      maxConcurrent: 8, timeoutMs: 20000,
      pricing: { inputPerMillion: 2, outputPerMillion: 8, currency: 'USD' },
    },
    economy: {
      model: process.env.ECONOMY_MODEL, apiKey: process.env.ECONOMY_KEY,
      maxConcurrent: 16, timeoutMs: 12000,
      pricing: { inputPerMillion: 0.2, outputPerMillion: 0.8, currency: 'USD' },
    },
  },
};
```

- 默认 `ordered` 沿用主备顺序。指定模型的请求或 Agent 保留指定优先级。自动选模只在已有候选链中排序，优先满足工具、多模态、上下文窗口和输出需求。切备仍沿用现有适配、配额与熔断机制。
- `cost` 根据输入消息、工具定义与预期输出估算费用。预期输出默认 512，受本次调用的 maxTokens 限制。缺失单价或币种不同的候选不参与成本比较。实际计费沿用命中模型的用量与价格。
- `latency` 使用成功调用延迟的指数移动平均值（新样本权重 20%），并考虑在途请求数。未观测模型按当前最慢值估算，无样本且负载相同时保持原顺序。可通过指定模型的真实调用积累样本。
- `balanced` 将相对费用与负载调整后的相对延迟各按 50% 加权。估值只用于排序，不是费用硬上限。上线前可用相同评测集对比实际费用、延迟和输出质量。
- `maxConcurrent` 是单进程单模型注册名的在途上限，默认不限。满载会触发 `overloaded` 切备，不计入熔断失败。最后候选满载时规划器抛出 503。取消和超时会通知 Provider，忽略取消信号的底层请求在实际结束前仍占用名额。自定义 Provider 应响应 AbortSignal 并设置网络超时。
- 管理员可在 Studio「运营大盘与配置」查看进程统计并刷新。对应接口为 `GET /api/ai/agent/model-stats`，重启清零。多副本部署需分别考虑实例容量与统计口径。

## 回放和反馈

在「运行追踪与审批」选中运行，打开「执行回放与调试」。可拖动进度、单步检查、调速、设置临时断点或定位异常。回放使用公开轨迹，按固定步速展示，不会重放外部副作用，也无法还原被截断或脱敏的数据。

对话结束后可展开「评价这次回答」。在运行详情中展开「在线评测与用户反馈」，可更新评分、备注并对已结束的运行执行规则评测。

| 相对 /api/ai/agent/runs/{runId} 的接口 | 说明 |
| --- | --- |
| GET /feedback | 返回当前身份最近的 feedback 和 evaluation，未填写时为空对象 |
| POST /feedback | 例如 `{"rating":4,"comment":"引用准确"}`，评分为 1 至 5 的整数，备注最多 1000 字 |
| POST /evaluate | 例如 `{"contains":"合计","capability":"calculator","maxModelMs":5000,"maxTokens":2000}`，均为可选条件 |

评测默认检查成功状态和非空输出。每项权重相同，得分为通过比例乘 100 并四舍五入。缺少耗时或用量数据时，相应上限检查不通过。返回的 evaluation 包含 criteria、checks、score、passed 和 updatedAt。不会重新调用模型。语义评测可使用现有的离线评测 CLI。

接口沿用运行访问权限并按租户、用户和 Key 隔离。匿名本地调用共用本地身份。数据默认写入 `data/run-reviews`，可通过 `ai.reviewPath` 指定目录。各副本需要共享支持文件锁和原子重命名的卷。请按业务留存要求单独管理此目录，避免在备注中写入敏感内容。
