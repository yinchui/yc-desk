# YC Desk

## 本机基线

基于 Windows 本机 T3 Code 0.1.16 的已安装版本。local-runtime/app 与 local-runtime/server 分别来自 app.asar 与 server.asar，保留依赖和编译产物，仅在本地保存。local-runtime/original.mjs 是原始服务端备份中对应的未修改文件。此目录不含完整上游开发源码，不能单独用于重新构建安装程序。

local-baseline.json 记录安装包和补丁目标的 SHA-256。复现时从匹配的原始服务端包提取 target，检查 before 和 find 唯一性，执行一次 find 到 replace 的替换，再核对 after。不要对已修改的文件重复替换。

会话恢复遇到 AcpRequestError 或 ProviderAdapterResumeThreadError 时保留错误，避免自动切换到新会话。显示补丁不在当前基线内。系统环境变量与用户会话不随仓库迁移。
