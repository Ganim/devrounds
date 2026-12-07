# P7-T08: agentOS embedded against the container runner for code nodes

Decision: **the container stays the only code node sandbox. agentOS is not adopted now.** It fails the first condition
of the P7 design §2.C 14 rule: there is no Windows host build. Reopen when `@rivet-dev/agentos-runtime-sidecar` ships
a Windows sidecar.

Measured 2026-12-07 with `@rivet-dev/agentos-core` 0.4.9 (Apache-2.0, Node >= 22) and `node:24-slim`.

## What was run

- Windows host (Windows 11, Node 24): `npm install @rivet-dev/agentos-core@0.4.9`, then `AgentOs.createSidecar()`.
- Linux (x64, glibc): the same install and script inside a `node:24` container of Docker Desktop (WSL2 kernel). The
  container runner baseline ran in the same daemon. A separate bare-metal or VPS Linux host was not measured; it is not
  needed for the decision, because the Windows result is final for 0.4.9, but the Linux numbers below are those of a
  WSL2 virtual machine.
- Fixtures, the same for both: (1) a code node that sums an input array and prints JSON; (2) outbound `fetch` to
  `1.1.1.1`, `example.com` and a closed loopback port; (3) reads of a host file, `/etc/hostname`, `/proc/1/environ`,
  `/proc/self/environ`; (4) `require` of `node:crypto`, `node:child_process`, `node:net`, `node:worker_threads`;
  (5) `while (true) {}` stopped after 1 s.
- Container runner: `docker run --rm --network none --memory 256m --read-only --cap-drop ALL
  --security-opt no-new-privileges -v in:/in:ro node:24-slim node /in/run.js`.

## Results

| Criterion                                            | agentOS embedded 0.4.9                                                                                                                                                                                                                                                                   | Container runner                                                                                                                             |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows host                                         | Not runnable. The sidecar resolver names `@rivet-dev/agentos-runtime-sidecar-windows-x64`, but that package is not on npm (404) and is not in the resolver's `optionalDependencies`, which list darwin and linux only. `createSidecar()` throws "platform package ... is not installed". | Needs a Linux machine or pool (§2.C 14), unchanged.                                                                                          |
| Linux host                                           | Runs.                                                                                                                                                                                                                                                                                    | Runs.                                                                                                                                        |
| Cold start of one node, new sidecar and VM each time | First process start 380 to 460 ms; later runs 54 to 86 ms (VM create 27 to 40 ms).                                                                                                                                                                                                       | 541 to 627 ms (`docker run` to exit, image local).                                                                                           |
| Warm node in a live VM                               | 5 to 25 ms.                                                                                                                                                                                                                                                                              | Not applicable, a container per node.                                                                                                        |
| Memory per node                                      | Sidecar 84 MB RSS idle, 104 MB after the stop test, plus the embedding Node process (81 MB here).                                                                                                                                                                                        | cgroup peak 11 MB, process RSS 44 MB.                                                                                                        |
| External network by default                          | Denied: `fetch` to `1.1.1.1` and `example.com` fail with `EACCES`. The documented default is an allowlist owned by the sidecar, not an empty one.                                                                                                                                        | `--network none`: `ENETUNREACH` and `EAI_AGAIN`. Egress only when the node asks for it.                                                      |
| Host filesystem by default                           | Virtual root. The host canary file, `/proc/1/environ` and `/proc/self/environ` are `ENOENT`; `/etc/hostname` is the guest's own (`agentos`).                                                                                                                                             | Host canary `ENOENT`, `/in` read-only (`EROFS`). `/proc/*/environ` of the container is readable, which holds only the image's own variables. |
| Builtins                                             | `child_process`, `net` and `worker_threads` load (guest implementations). The import allowlist of DR107 stays a static check of ours either way.                                                                                                                                         | Same, real ones, contained by the container.                                                                                                 |
| Stop                                                 | `timeoutMs: 1000` returned `execution_timed_out` after 1003 ms; the VM stayed usable; `dispose()` took 9 to 12 ms and the sidecar process was gone.                                                                                                                                      | `docker kill` 259 ms, `docker stop -t 1` 1293 ms; `--rm` leaves nothing.                                                                     |
| Footprint                                            | 149 MB unpacked for the Linux sidecar package, a native binary in the supply chain.                                                                                                                                                                                                      | `node:24-slim` image, 81 MB, digest pinned.                                                                                                  |
| API stability                                        | 0.4.x, pre-1.0; the published software packages moved to `.aospkg` between 0.4.0 and 0.4.9.                                                                                                                                                                                              | Docker CLI.                                                                                                                                  |

## Decision rule (§2.C 14)

agentOS becomes a second provider of the `isolation` engine only if all three hold.

1. Runs on Windows and Linux hosts: **fails** (no Windows sidecar).
2. Denies network and host filesystem by default: holds on Linux (network through an allowlist).
3. Starts a node at least 5 times faster than a container: holds only for a VM created in a process that already
   started one (about 70 ms against about 565 ms, 8 times); the first start of a process is 380 to 460 ms, 1.3 to
   1.5 times. Memory is about 15 times the container's.

The first condition fails, so the rule's outcome is: not adopted, container default. T03 keeps its container runner.
Nothing in T03 depends on this spike. If agentOS ships Windows, the follow-up is a task to repeat conditions 1 and 3 on
a Windows host, where the Windows result is the one that would remove the "tenants without a Linux machine" cost.
