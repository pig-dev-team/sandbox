# PIGX 沙箱中的 DeepSeek Harness

这个镜像用 DeepSeek Harness（`dsh`）执行 PIGX 聊天。PIGX 仍以 UID 1000 运行 `pigx-start-opencode`，通过 4096 端口的 Basic 认证接口收发消息。镜像保留 PIGX 检查的两个标签以及原有的工作区脚本。AIO 服务继续使用 8080 端口。

在仓库根目录依次构建基础镜像和 PIGX 使用的精简镜像。第二步需要本机安装 Python 3。

```sh
docker build --platform linux/amd64 -t pigx-sandbox:dsh-local docker/pigx-opencode
./docker/pigx-opencode/build-dsh-slim.sh
```

在运行沙箱的 Docker 主机上准备好这个镜像，然后把 PIGX 的 `pig.ai.agent.aio.image` 设为 `registry.cn-hangzhou.aliyuncs.com/vipmaxpro/sandbox:dsh-20261209`。使用远程 Docker 或多节点部署时，镜像须对相应节点可用。切换后创建一个新沙箱验证。回滚时指回原镜像标签并新建沙箱。

## 模型与数据

- 启动器沿用 PIGX 注入的模型名、OpenAI 兼容接口地址、API Key 和输出上限。模型网关需要支持流式 Chat Completions 和工具调用。服务端口的口令沿用 `OPENCODE_SERVER_PASSWORD`。
- 选中 API Skill 且 PIGX 注入当前用户凭据时，dsh 提供 `pigx_api` 工具。工具使用技能中的 HTTP 方法、相对路径和可选 JSON 正文，向配置的 PIGX 地址发送请求，并附加当前用户的 Bearer 令牌和租户头。显式选中的 API Skill 会在每轮开始时载入。沙箱将技能中管理端生成的标准 curl 示例呈现为工具参数，保留查询参数和 JSON 正文。Bash 沿用 dsh 的默认凭据过滤。
- 新会话的标题、历史和附件保存在原工作卷的 `.pigx-dsh/` 下。dsh 可以在工作容器重建后继续这些会话。旧 OpenCode 历史没有自动迁移，切换前的会话需要在旧镜像中续聊。
- PIGX 工作容器使用普通用户、Docker 权限限制和独立工作卷。默认在这个容器内直接执行工具，dsh 的权限模式为 `danger-full-access`。有可用内层沙箱的部署可以设置 `DSH_PERMISSION_MODE=workspace-write`。这个启动默认值只用于 PIGX 工作进程。
- 4096 提供 PIGX 客户端使用的接口。用户在沙箱终端还可以独立运行 `dsh web` 或 `dsh headless`，独立命令需要自己的模型配置。

## 验证镜像

下面的测试等待临时容器从默认入口启动 AIO，再以 UID 1000 检查 Node、npm、npx、中文字体和 Bun 的移除结果。4096 的聊天测试使用真实 dsh 和容器内的模拟网关，可验证流式回复、工具落盘、交互提问、取消、模型错误、用量和进程重启后续聊。测试容器无需业务密钥或外网连接。

```sh
(
  set -e
  cid=$(docker run -d --platform linux/amd64 --network none \
    --security-opt no-new-privileges:true --cap-drop NET_RAW --cap-drop NET_ADMIN \
    --cap-drop SYS_ADMIN --cap-drop SYS_PTRACE --pids-limit 512 \
    -e WORKSPACE=/home/gem/workspace registry.cn-hangzhou.aliyuncs.com/vipmaxpro/sandbox:dsh-20261209)
  trap 'docker rm -f "$cid" >/dev/null' EXIT
  remaining=90
  until [ "$(docker inspect --format '{{.State.Health.Status}}' "$cid")" = healthy ]; do
    remaining=$((remaining - 1))
    [ "$remaining" -gt 0 ] || { docker logs "$cid"; exit 1; }
    sleep 1
  done
  docker cp docker/pigx-opencode/tests/dsh_contract.py "$cid:/tmp/dsh_contract.py"
  docker exec "$cid" install -d -o 1000 -g 1000 /home/gem/workspace
  docker exec -u 1000:1000 "$cid" python3 /tmp/dsh_contract.py
  docker exec -u 1000:1000 "$cid" sh -ec '
    node --version
    npm --version
    npx --version
    if command -v bun || command -v bunx; then exit 1; fi
    node_bin=$(dirname "$(readlink -f "$(command -v node)")")
    for path in /usr/local/bin/bun /usr/local/bin/bunx "$node_bin/bun" "$node_bin/bunx" "$node_bin/../lib/node_modules/bun"; do
      [ ! -e "$path" ] && [ ! -L "$path" ] || exit 1
    done
    test -n "$(fc-list :lang=zh)"
  '
)
```

## 构建精简镜像

在仓库根目录运行以下命令，脚本会读取本地的 `pigx-sandbox:dsh-local`，生成 `registry.cn-hangzhou.aliyuncs.com/vipmaxpro/sandbox:dsh-20261209`。构建脚本使用 Docker 和 Python 3 标准库直接裁剪镜像层。构建期间建议预留约 20 GB 临时空间。

```sh
./docker/pigx-opencode/build-dsh-slim.sh
```

此版面向 PIGX 和 dsh，保留 Node 22、npm、Python、字体和文档工具。对于 Python 字节码（`.pyc`），构建时只清理有对应源码的文件。模块首次导入时会重新编译，有写权限时会缓存结果。工作容器仍通过原有的 4096 端口提供 dsh 服务。

精简范围包括 npm 和 pip 下载缓存、内置浏览器、网页版 VS Code、Node REPL、Node 20/24、OpenCode 和 Codex 命令行、Bun 及其命令 `bun`、`bunx`，以及 Playwright、agent-browser 和浏览器 MCP 客户端。依赖 `bun install`、`bun run` 或 `bunx` 的项目，以及需要浏览器客户端的项目，可使用完整版 `pigx-sandbox:dsh-local`。

本版还移除了 Go 工具链、JupyterLab 的两份网页静态资源，以及 pandas、SciPy、Matplotlib 包内名为 `tests` 的目录。NumPy 的测试辅助模块仍供 SciPy 使用。需要编译 Go 项目、打开 JupyterLab 网页或运行上述三个库的完整自测时，可使用完整版。

`TMPDIR` 可指定临时目录。源标签和目标标签可作为两个位置参数传入。

`docker image inspect` 的 `.Size` 显示，本次 linux/amd64 镜像大小为 5,369,613,771 字节（5.37 GB）。比上一版 5.67 GB 减少 303,362,519 字节（5.35%），其中 Go 工具链占 222.33 MB，三个科学计算库的测试文件占 47.61 MB，JupyterLab 网页静态资源占 33.42 MB。相比 9.00 GB 的 dsh 完整版，共减少 3.63 GB（40.31%）。可用 `docker system df -v` 查看本机镜像的共享和独占空间。
