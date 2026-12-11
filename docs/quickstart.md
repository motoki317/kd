# Run kd locally

```sh
./kd --version
./kd --addr 127.0.0.1:9123
```

Run these commands in the directory where you unpacked the `kd` binary from the [app releases](https://github.com/motoki317/kd/releases). Choose the archive for your OS and CPU. You need a working kubeconfig with a current context and permission to list and watch resources.

The first command prints the version and commit. The second starts kd with your kubeconfig. Keep it on loopback: local mode has no login.

Open <http://127.0.0.1:9123/> and select a namespace in the sidebar. Its resources appear as the cache fills. Select a Pod to inspect it. Press Ctrl-C in the terminal to stop kd.

For a shared dashboard, [deploy behind an authentication proxy](../charts/kd/README.md). For a different local installation method, see [Launch commands](reference/launch.md).
