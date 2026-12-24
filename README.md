# kd

kd is a read-only web dashboard for Kubernetes that draws how your resources connect. Click from a Deployment to its Pods to read their status, logs, and events as they change.

![The chain from a Deployment to its Pod in kd, beside the usage and logs of the selected ReplicaSet](https://raw.githubusercontent.com/motoki317/kd/main/docs/images/kd_main.png)

## Try it on your cluster

kd reads the same kubeconfig as kubectl and starts in your current context.

On Linux or macOS, start kd with [mise](https://mise.jdx.dev/):

```sh
mise x github:motoki317/kd@latest -- kd
```

You can also run `nix run github:motoki317/kd`, or unpack a [release](https://github.com/motoki317/kd/releases) and run `./kd`.

Open <http://127.0.0.1:9123/> in your browser and choose a namespace. To stop kd, press Ctrl-C.

## Next

- [Views](https://github.com/motoki317/kd/blob/main/docs/views.md): trace a workload, compare node capacity and usage, or find a resource by kind.
- [Deploy with Helm](https://github.com/motoki317/kd/blob/main/charts/kd/README.md): share one dashboard behind your login proxy.
- [Flags](https://github.com/motoki317/kd/blob/main/docs/reference/launch.md) and [access policy](https://github.com/motoki317/kd/blob/main/docs/reference/policy.md): change what kd serves and who can access it.
- [Development](https://github.com/motoki317/kd/blob/main/web/README.md): build from source.

kd uses the [MIT license](LICENSE). [NOTICE](NOTICE) credits third-party work.
