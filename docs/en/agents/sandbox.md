---
title: Agent sandbox
description: What sandboxed commands can do on Eveland, the limits that bound them, and the security boundary around them.
---

Every eve sandbox on Eveland, the one behind the built-in `bash`, `read_file`, and `write_file` tools included, runs on [`@evelandhq/sandbox-bwrap`](https://github.com/evelandhq/sandbox-bwrap), a bubblewrap provider. You do not configure it: the platform injects it into every Release.

## 1. Your sandbox module

- An authored `agent/sandbox` module keeps working. Its `prepare` step and its `defineSandbox()` selector run unchanged, and the workspace seeds under `agent/sandbox/workspace/**` are copied in.
- The built-in providers `DefaultSandbox`, `DockerSandbox`, `VercelSandbox`, and `JustBashSandbox` build the bubblewrap environment instead, so provider-specific options such as an image or a Dockerfile are ignored. `prepare` and `idleTimeoutMs` are kept.
- A directory-form subagent without a sandbox module of its own, the project's or an installed Extension's, gets one that opens the bubblewrap environment.
- The build fails if any sandbox was prepared on another provider: an environment built in a helper file rather than the sandbox module, `HostSandbox` from `eve/sandbox/host` (it runs commands on the host without isolation), a custom provider from `eve/sandbox/provider`, a sandbox shipped by an Extension, or the sandbox of a file-form subagent (`subagents/<name>.ts`, the project's or an Extension's). Before eve 1.26 every file-form subagent has a default sandbox of its own, so any of them fails the build; from 1.26 one has no sandbox unless its file declares it. Give a subagent that needs a sandbox a directory instead (`subagents/<name>/agent.ts`).

## 2. What commands see

- **Host tools, read-only.** The host's root filesystem is mounted read-only, so whatever the host has installed (`git`, `node`, `python3`, and so on) runs inside. `git` works over https.
- **Nothing installs into system paths.** Commands run as the Agent's unprivileged user, so `apt-get`, `sudo`, and eve's `installCodeTooling` fail. Install user-level tools into the workspace, for example with `pip install --user` or `npm install --prefix`, or ask the operator to install them on the host.
- **One writable directory.** Each session has its own `/workspace`. It survives restarts and redeploys of the Deployment and is removed when the session ends.
- **One sandbox per session.** A session's commands share one `/tmp` and one process table, so a process can outlive the command that started it, and eve's `bash` tool can hand a long command off as a background job. Those processes and `/tmp` end together: when the session has been idle for the environment's `idleTimeoutMs` (eve's default is 5 minutes), when the session ends, when the network policy changes to or from `"allow-all"`, and when the Deployment stops, which includes scaling to zero. `/workspace` is kept each time, so keep anything that has to last there.
- **A clean environment.** The Agent's environment, its secrets included, is never passed to sandboxed commands. They see `PATH`, `HOME=/workspace`, `LANG`, `AI_AGENT=eve`, and the `env` your code passes.

## 3. Limits

The operator sets these per instance; they apply to every Deployment.

| Variable                                   | Default             | Bounds                                          |
| ------------------------------------------ | ------------------- | ----------------------------------------------- |
| `EVELAND_SANDBOX_RUN_TIMEOUT_MS`           | `600000` (10 min)   | Wall-clock time of one command                  |
| `EVELAND_SANDBOX_MAX_OUTPUT_BYTES`         | `16777216` (16 MiB) | Combined stdout and stderr one command delivers |
| `EVELAND_SANDBOX_MAX_CONCURRENT_PROCESSES` | `64`                | Live commands in one sandbox session at a time  |

The run timeout and output limit apply to every command your code or a tool starts, including a long-running process started with `spawn()`, such as a dev server or a file watcher. At either limit the command's whole process group is killed. If your Agent keeps such a command running, the operator has to raise `EVELAND_SANDBOX_RUN_TIMEOUT_MS`. A process a command leaves running after it returns, such as a `bash` background job, is outside these limits and ends as section 2 describes.

## 4. Network

The sandbox shares the host's network by default (`"allow-all"`). `environment.open({ networkPolicy })` and `setNetworkPolicy()` accept two other policies:

- `"deny-all"` leaves only loopback.
- An allow-list names what the sandbox may reach, by domain and by address range.

```ts
await sandbox.setNetworkPolicy({
  allow: ["registry.npmjs.org", "*.githubusercontent.com"],
  subnets: { allow: ["10.20.0.0/16"], deny: ["10.20.9.0/24"] },
});
```

`example.com` matches that host only, `*.example.com` matches its subdomains, and `*` matches any domain. A denied range wins over an allowed domain and an allowed range.

Under an allow-list every connection a sandboxed program opens is captured outside the sandbox and checked there, so the policy does not depend on the program honoring proxy settings.

- **Domains are read from the connection.** The TLS server name or the HTTP `Host` header decides, on any port. A protocol that names no domain when it connects, such as SSH, Postgres in its default negotiation, or SMTP with `STARTTLS`, is reached through `subnets.allow`.
- **DNS is the only UDP.** Other UDP and ICMP are not carried, so `ping` fails.
- **The host's own addresses stay closed.** Loopback and link-local addresses, the cloud metadata address included, are reachable only through a `subnets.allow` range that names them.

### Credentials set at the boundary

In the record form a domain carries rules that set request headers. The header value stays in the Agent process: the sandboxed program sends a placeholder, or nothing, and the request leaves the host with the real value.

```ts
await sandbox.setNetworkPolicy({
  allow: {
    "api.github.com": [{ transform: [{ headers: { authorization: `Bearer ${token}` } }] }],
    "registry.npmjs.org": [],
  },
});
```

- A rule with `match` applies to the requests that satisfy it. The first matching rule handles a request, and a request no rule matches goes out unchanged.
- To apply a rule the platform answers the TLS handshake for that domain itself, with a certificate from an authority made for that one sandbox. Commands are told to trust it through the variables common clients read, such as `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, and `NODE_EXTRA_CA_CERTS`. A client that reads none of them, a JVM for one, fails its handshake with a domain that has rules.
- A domain with rules is served over HTTP/1.1 and only over TLS. A client that speaks only HTTP/2, as gRPC does, cannot reach it.
- Rules last for the running sandbox. After an idle stop the domain is allowed without them until your code sets the policy again.
- `forwardURL` rules, and `response` rules (eve 1.28), are refused.

A policy the host cannot enforce is refused, not weakened. An allow-list needs `nft` and `ip` on the host, and rules need OpenSSL 3; the installer provides all three, and a command under such a policy fails with the reason when one is missing.

Under the Docker runtime, which is for local development, sandboxed commands run as root in the Agent's container and can remove the rules that capture their traffic. An allow-list there shows how your Agent behaves under the policy; it is a boundary only under systemd.

## 5. Security boundary

The sandbox protects against mistakes, prompt injection, and code the Agent was tricked into running. It is not isolation between mutually hostile tenants.

- **Secrets stay out.** Sandboxed commands never inherit the Agent's process environment.
- **The host is visible, read-only.** bubblewrap hides only the sandbox caches. What keeps the platform's data and other projects out of view is the boundary around the Agent process itself: under systemd each Deployment's unit mounts an empty filesystem over the platform data root and binds back only its own Release, sandbox cache, and memory directory; under Docker the container does the same. A sandboxed command can read what its Agent process can read, and no more.
- **Sessions of one Deployment share a trust domain.** They run as the same user, and eve's host-side file reads are not confined to one session's workspace.
- **One kernel.** Sandboxed processes share the host kernel. If your threat model needs hostile multi-tenant execution, run that work in a VM-isolated service and call it from the Agent.

## Related references

- [Known limitations](/docs/reference/known-limitations): features Eveland does not host
- [Why a bubblewrap sandbox](/docs/reference/design/sandbox): the reasoning behind the provider and its build-time checks
- [Security model](/docs/operations/security): the platform's privilege boundaries
- [Environment variables](/docs/reference/environment-variables): the sandbox limits and cache location
