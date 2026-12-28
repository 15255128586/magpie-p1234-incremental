# magpie-p1234-incremental — P1234 增量加速插件

让 DSH、Codex、Claude Code、WorkBuddy 等任意客户端**不用打任何补丁**，通过 magpie 连接 P1234 中转站时**只上传增量**（公网上行流量节省 95%+，弱网体验大幅提升）。

## 安装（在 magpie 界面一键安装）

打开 **magpie → 插件 → 发现**：
1. 在顶部搜索框输入 `magpie-p1234-incremental`，点「安装」；
2. 或者在底部「已有想装的？」输入框中直接粘贴包名 `magpie-p1234-incremental`，点击右侧「安装」按钮。

安装后插件列表会显示 `magpie-p1234-incremental` 为开启状态（`gateway hook onRequest`）。

## 配置你的 P1234 渠道

本插件默认只对 **provider id 为 `p1234`** 的渠道生效（不影响你 magpie 里的其它供应商）。

在 magpie 中添加一个自定义 OpenAI 渠道（或通过命令行）：

- **渠道名称 / ID**：`p1234`
- **Base URL**：`https://api.p1234.cloud/v1`
- **API Key**：你的 P1234 `sk-` 客户密钥

命令行快速添加：
```bash
magpie provider add p1234 url="https://api.p1234.cloud/v1" key="sk-你的客户密钥" models="deepseek-v4-pro,deepseek-v4.1-flash,glm-5.2,glm-5.3,glm-5.3-flash,glm-5.4,hy4flash,hy4std,kimi-k2.8-preview,kimi-k3-1,kimi-k3.1-pro,kimi-k3.2-flash,mimo-v2.6-pro,minimax-m3.1-flash,minimax-m4,minimax-m4-highspeed,qwen4-max,space-bunny,step-5-preview"
```

如果你的渠道 ID 不是 `p1234`，可在终端执行以下命令指定（把 `你的渠道ID` 换成实际名字）：
```bash
magpie plugin options magpie-p1234-incremental "{\"providerIds\":\"你的渠道ID\"}"
```

## 客户端连接方式

在 DSH / Codex / Claude Code / WorkBuddy 等客户端里把 API 指向**本机 magpie**：
- **Base URL**：`http://127.0.0.1:3425/v1`
- **API Key**：magpie 的 gateway key（在 `~/.config/magpie/settings.json` 的 `lanKey` 字段，或 magpie 网关页面查看）
- **模型名称**：选择 `p1234/` 开头的模型（例如 `p1234/deepseek-v4.1-flash`、`p1234/glm-5.4`）。

## 卸载

在 magpie 插件列表里找到 `magpie-p1234-incremental`，点击「移除」即可。
