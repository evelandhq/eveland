---
title: Agent 沙箱
description: Eveland 上的沙箱命令能做什么、受哪些限制约束，以及它周围的安全边界。
---

Eveland 上的每个 eve 沙箱，包括内置 `bash`、`read_file`、`write_file` 工具背后的沙箱，都运行在 bubblewrap provider [`@evelandhq/sandbox-bwrap`](https://github.com/evelandhq/sandbox-bwrap) 上。你不需要配置它：平台会把它注入每个 Release。

## 1. 你的沙箱模块

- 自己编写的 `agent/sandbox` 模块继续生效。它的 `prepare` 步骤和 `defineSandbox()` 选择器照常运行，`agent/sandbox/workspace/**` 下的工作区种子文件也会复制进去。
- 内置 provider `DefaultSandbox`、`DockerSandbox`、`VercelSandbox`、`JustBashSandbox` 都改为构建 bubblewrap 环境，因此镜像、Dockerfile 等 provider 专属选项会被忽略。`prepare` 和 `idleTimeoutMs` 会保留。
- 没有自己沙箱模块的目录式子 Agent（无论属于项目还是已安装的 Extension）都会得到一个打开 bubblewrap 环境的沙箱模块。
- 只要有沙箱是由其它 provider 准备的，构建就会失败：在辅助文件而非沙箱模块中构建的环境、来自 `eve/sandbox/host` 的 `HostSandbox`（它不经隔离直接在主机上执行命令）、来自 `eve/sandbox/provider` 的自定义 provider、Extension 自带的沙箱，或单文件子 Agent（项目或 Extension 的 `subagents/<name>.ts`）的沙箱。在 eve 1.26 之前，每个单文件子 Agent 都有自己的默认沙箱，所以只要存在就会构建失败；从 1.26 起，除非它的文件自己声明，否则没有沙箱。需要沙箱的子 Agent 请改为目录形式（`subagents/<name>/agent.ts`）。

## 2. 命令能看到什么

- **宿主机工具，只读。** 宿主机根文件系统以只读方式挂载，因此宿主机上装了什么（`git`、`node`、`python3` 等）就能在里面运行。`git` 可以走 https。
- **无法安装到系统路径。** 命令以 Agent 的非特权用户运行，因此 `apt-get`、`sudo` 和 eve 的 `installCodeTooling` 会失败。请把用户级工具装进工作区，例如用 `pip install --user` 或 `npm install --prefix`，或请运维装到宿主机上。
- **一个可写目录。** 每个会话有自己的 `/workspace`。它在 Deployment 重启和重新部署后保留，会话结束时删除。
- **每个会话一个沙箱。** 同一会话的命令共享一个 `/tmp` 和一张进程表，因此进程可以比启动它的命令活得更久，eve 的 `bash` 工具也可以把长命令转入后台。这些进程和 `/tmp` 会一起结束：会话空闲达到环境的 `idleTimeoutMs`（eve 默认 5 分钟）时、会话结束时、网络策略切换到或切换出 `"allow-all"` 时，以及 Deployment 停止时（包括缩容到零）。每次 `/workspace` 都会保留，需要长期保存的文件请放在那里。
- **干净的环境变量。** Agent 的环境变量（包括其中的 Secret）从不传给沙箱命令。命令只看到 `PATH`、`HOME=/workspace`、`LANG`、`AI_AGENT=eve`，以及你的代码传入的 `env`。

## 3. 限制

这些由运维按实例设置，对所有 Deployment 生效。

| 变量                                       | 默认值               | 约束对象                             |
| ------------------------------------------ | -------------------- | ------------------------------------ |
| `EVELAND_SANDBOX_RUN_TIMEOUT_MS`           | `600000`（10 分钟）  | 单条命令的 Wall-clock 时间           |
| `EVELAND_SANDBOX_MAX_OUTPUT_BYTES`         | `16777216`（16 MiB） | 单条命令交付的 stdout 与 stderr 合计 |
| `EVELAND_SANDBOX_MAX_CONCURRENT_PROCESSES` | `64`                 | 一个沙箱会话中同时存活的命令数       |

运行超时和输出上限适用于你的代码或工具启动的每一条命令，包括用 `spawn()` 启动的长时运行进程，例如开发服务器或文件监视器。到达任一上限时，该命令的整个进程组会被杀掉。如果你的 Agent 需要长期运行这类命令，需要运维调高 `EVELAND_SANDBOX_RUN_TIMEOUT_MS`。命令返回后留下的进程（例如 `bash` 的后台任务）不受这些上限约束，它们按第 2 节所述结束。

## 4. 网络

沙箱默认共享宿主机网络（`"allow-all"`）。`environment.open({ networkPolicy })` 和 `setNetworkPolicy()` 还接受另外两种策略：

- `"deny-all"`：只剩 Loopback。
- 白名单：按域名和地址段列出沙箱可以访问的目标。

```ts
await sandbox.setNetworkPolicy({
  allow: ["registry.npmjs.org", "*.githubusercontent.com"],
  subnets: { allow: ["10.20.0.0/16"], deny: ["10.20.9.0/24"] },
});
```

`example.com` 只匹配该主机，`*.example.com` 匹配它的子域名，`*` 匹配任意域名。被拒绝的地址段优先于允许的域名和允许的地址段。

在白名单下，沙箱内程序发起的每个连接都在沙箱外被截获并检查，因此策略不依赖程序是否遵守代理设置。

- **域名取自连接本身。** 由 TLS 的 Server Name 或 HTTP 的 `Host` 头决定，端口不限。连接时不带域名的协议（例如 SSH、默认协商方式下的 Postgres、使用 `STARTTLS` 的 SMTP）需要通过 `subnets.allow` 放行。
- **UDP 只有 DNS。** 其它 UDP 和 ICMP 不通，因此 `ping` 会失败。
- **宿主机自身的地址保持关闭。** Loopback 和 Link-local 地址（包括云的 metadata 地址）只有被 `subnets.allow` 中的地址段明确包含时才可达。

### 在边界上设置凭据

使用 record 形式时，域名可以带规则，用来设置请求头。请求头的值只留在 Agent 进程中：沙箱内的程序发送占位符或什么都不发，请求离开宿主机时才带上真实的值。

```ts
await sandbox.setNetworkPolicy({
  allow: {
    "api.github.com": [{ transform: [{ headers: { authorization: `Bearer ${token}` } }] }],
    "registry.npmjs.org": [],
  },
});
```

- 带 `match` 的规则只作用于满足条件的请求。第一条匹配的规则处理该请求，没有规则匹配的请求原样发出。
- 为了应用规则，平台会自己应答该域名的 TLS 握手，证书由专为这一个沙箱创建的证书颁发机构签发。命令通过常见客户端读取的变量得知要信任它，例如 `SSL_CERT_FILE`、`CURL_CA_BUNDLE`、`GIT_SSL_CAINFO` 和 `NODE_EXTRA_CA_CERTS`。不读取这些变量的客户端（例如 JVM）与带规则的域名握手会失败。
- 带规则的域名只通过 TLS 以 HTTP/1.1 提供。只支持 HTTP/2 的客户端（例如 gRPC）无法访问。
- 规则只在当前运行的沙箱内有效。空闲停止之后，该域名在你的代码重新设置策略之前不带规则放行。
- `forwardURL` 规则和 `response` 规则（eve 1.28）会被拒绝。

宿主机无法执行的策略会被拒绝，而不是被降级执行。白名单需要宿主机上有 `nft` 和 `ip`，规则需要 OpenSSL 3；安装器会提供这三者，缺少其中之一时，该策略下的命令会带原因失败。

在用于本地开发的 Docker 运行时下，沙箱命令以 Agent 容器内的 root 运行，可以移除截获其流量的规则。那里的白名单只用来观察 Agent 在该策略下的行为；只有在 systemd 下它才是边界。

## 5. 安全边界

沙箱防范的是失误、提示词注入，以及 Agent 被诱导执行的代码。它不是互不信任的租户之间的隔离。

- **Secret 不进沙箱。** 沙箱命令从不继承 Agent 的进程环境变量。
- **宿主机可见，但只读。** bubblewrap 只隐藏沙箱缓存。让平台数据和其它项目不可见的，是 Agent 进程本身外面的那层边界：在 systemd 下，每个 Deployment 的单元在平台数据根目录上挂载一个空文件系统，只把它自己的 Release、沙箱缓存和记忆目录绑定回来；在 Docker 下由容器完成同样的事。沙箱命令能读到的，就是它的 Agent 进程能读到的，不会更多。
- **同一 Deployment 的会话处于同一信任域。** 它们以同一用户运行，而且 eve 在宿主机侧的文件读取不限于某个会话的工作区。
- **共享内核。** 沙箱进程与宿主机共享内核。如果你的威胁模型需要运行互相敌对的多租户代码，请把这部分工作放到有 VM 隔离的服务中，再由 Agent 调用。

## 相关参考

- [已知限制](/zh/docs/reference/known-limitations)：Eveland 不支持的功能
- [为什么自研 bubblewrap 沙箱](/zh/docs/reference/design/sandbox)：provider 及其构建期检查背后的考量
- [安全模型](/zh/docs/operations/security)：平台的权限边界
- [环境变量](/zh/docs/reference/environment-variables)：沙箱限制与缓存位置
