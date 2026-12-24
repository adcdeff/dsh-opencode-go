# OpenCode Go for DeepSeek Harness

[English](README.en.md)

> **声明**：本插件由 **DeepSeek V4.1 Flash 1214** 制作（AI 生成），代码与文档仅供参考，按“现状”提供，不作任何明示或暗示担保。AI 生成内容可能存在错误，安装和使用前请自行审查代码与配置；因使用本插件产生的任何损失由使用者自行承担。本项目与 OpenCode、DeepSeek 官方无隶属或背书关系。

在 DeepSeek Harness（DSH）中查看 OpenCode Go 订阅额度，并把 OpenCode Go 模型接入 DSH 模型选择器。

## 预览

![侧边栏用量卡片](docs/preview-card.png)

![用量详情与本地账本](docs/preview-detail.png)

![模型目录与费用信息](docs/preview-catalog.png)

## 功能

- **官方额度**：5 小时滚动、每周、每月三项官方用量与重置时间，支持自动与手动刷新。
- **原生模型提供方**：将 OpenCode Go 模型写入 DSH 模型选择器，请求走官方 Chat Completions 端点（依赖内置 `llm-pi-ai`）。
- **模型目录**：勾选模型并同步到模型选择器，查看价格、上下文、最大输出、输入模态与推理级别，支持搜索与 `NEW` 标记。
- **本地估算账本**：按 DSH token 用量与官方目录价格估算每模型消耗（仅供参考，非官方账单）。
- **密钥与提醒**：密钥仅保存在 DSH 凭据库（或由环境变量/`.env` 提供）；显示密钥状态、有效期与权限；支持 80/90/100% 额度提醒与提示音。
- **轻量**：零 npm 依赖、无需构建、无遥测；中英文界面。

## 安装

要求 DSH 0.4.x（已验证 `0.4.0-alpha.1`），并已挂载内置 `llm-pi-ai` 插件。

- 在 DSH 的 **Plugins → Add plugin** 中输入：
  ```
  github:adcdeff/dsh-opencode-go
  ```
- 或克隆本仓库（或下载源码）后，选择本地目录安装。

更新 Host 代码后请完整退出并重启 DSH。

## 使用

1. 点击左侧边栏底部（设置上方）的 **OpenCode Go** 卡片。
2. 粘贴 OpenCode API 密钥并保存。插件会先验证密钥，验证失败不会覆盖已有密钥；只读密钥只能查看用量，调用模型需要 `Models › Request` 权限。
3. 在 DSH 模型选择器中选择 **OpenCode Go** 下的模型。

## 说明

- 完整密钥只保存在 DSH 凭据库（或你提供的环境变量/`.env`）中；插件控制面只访问固定官方 `opencode.ai` 端点，模型请求在发出前会强制校验提供方端点仍为官方地址。密钥不会写入状态文件、浏览器存储或本仓库，页面只显示脱敏预览。
- 环境变量/`.env` 来源的密钥不能通过插件移除；移除本地密钥也不会移除 DSH 模型提供方条目，也不会撤销 OpenCode 控制台里的密钥。
- 本地账本与估算仅供参考；5 小时/每周/每月额度为工作区共享数据。
- 更多细节见 [SECURITY.md](SECURITY.md) 与 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE)
