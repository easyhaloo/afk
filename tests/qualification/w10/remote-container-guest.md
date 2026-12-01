# W10 跨来宾机远程容器

macOS arm64 客户端使用 `0.2.227` CI 安装版中的 HTTP transport 和 Sandbox provider，经 SSH 本地转发访问 Colima Linux arm64 来宾机上的 `afk plugin serve-container`。服务只监听回环地址，调用来宾机真实 Docker 29.5.2。两端归档来自 `0f29c65ef3a2c87f5785131e6301feb0d3dda27a`。本次用同一物理宿主上的独立 VM 验收。目标部署需绑定正式制品，并在获准的独立机器上复验。[实测回执](remote-container-guest.receipt.json)

## 复跑

1. 核对回执中的两份 SHA-256。分别离线安装，每端使用临时 `AFK_HOME` 和 `--prefix`。在 Linux 来宾机用 `mktemp -d /tmp/afk-w10-remote-227.XXXXXXXX` 创建目录。将 `afk-linux-arm64.tar.gz`、同名 `.sha256` 和 CI `install.sh` 放入该目录，执行 `AFK_HOME="$root/install" bash "$root/install.sh" --version 0.2.227 --prefix "$root/profile" --archive "$root/afk-linux-arm64.tar.gz" --checksum "$root/afk-linux-arm64.tar.gz.sha256"`。将 [服务夹具](remote-container-guest.sh) 复制到 `$root/guest.sh`。服务使用系统 Node 或 `$root/bin/node`，并要求 Docker socket 和回执中的镜像已就绪。
2. 从 macOS 安装目录解析 `node_modules/@afk/runtime/dist/infrastructure/sandbox/remote-container.js` 的真实路径。用归档内对应的 `afk/` 条目逐字节核对该模块。运行 `node tests/qualification/w10/remote-container-guest.mjs "$runtime_module" "$ssh_config" "$guest_alias" "$root"`。脚本在内存生成 bearer token，通过 SSH 标准输入交给服务。
3. 客户端断言错误 token 返回 401，专用标签及 CID 文件均为空。授权创建后独立查询完整容器 ID，确认它有本轮标签、使用指定镜像、处于运行状态、网络为 `none`。断开 SSH 后，关闭请求失败且容器仍运行。重连后用原句柄关闭，服务拒绝旧句柄并返回 404。独立检查容器 ID 和标签均无残留。
4. 若试验中断，以夹具目录名对应的 `afk.w10.remote` 标签查询遗留容器。仅在查询结果和 `container.id` 中的完整 ID 一致时移除，再检查来宾机服务和本地转发已停止，清理临时目录。

## 复盘

首次关闭试跑的 Docker 夹具用 `read` 读取无换行的 CID 文件，`set -e` 在移除前退出。按专用标签与完整 ID 回收该轮容器。最终夹具用 `cat` 读取 CID，随后校验完整 ID 并允许对该容器执行 `kill` 和 `rm`。最终回执的关闭及回收由 AFK 完成。
