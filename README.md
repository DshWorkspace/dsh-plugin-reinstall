# <img src="assets/plugin-reinstall-icon.svg" width="30" height="30" alt=""> DSH 本地插件重装

覆盖原来的本地 `.tgz` 或 `.tar.gz`，在 DSH Web 的插件详情页点「重装」。版本号可以不变。重复添加同一路径时，也可以在「重试」旁直接重装。

搭配「文件增强」时，右键原安装包选择「作为插件安装」可直接重装。

本地安装的 DSH Workspace 还支持单组件更新。右键单插件的安装包即可更新该组件，重启后保留。原总包文件不变，重装总包会按归档还原全部组件。

WSL / Linux 可在重装器或 DSH Workspace 详情开启「命令行组件更新」。新启动的本地 Agent shell 可沿用 `dsh plugin --profile web add ./artifacts/插件包.tgz`。当前 Profile 同时启用 pnpm 保护，拒绝把总包组件重复安装为独立插件。

弹框实时显示当前步骤和结果。展开「查看安装详情」可看 pnpm 输出，也可以让重装在后台继续。作为组合包组件使用时，可直接重装整个本地组合包。

保留原来的启停状态、加载顺序和用户配置。安装或启动失败会尝试恢复上一次安装。可独立使用，无需 Codex。

面向 DeepSeek Harness Web `0.3.x` 和 `0.4.x`。同一安装包已在 `0.3.0-rc.2` 和 `0.4.0-rc.1` 上验证，使用 pnpm `11.21.0` 和 Node.js `26.13.1`。

[安装与使用](manual/安装指南.md)
