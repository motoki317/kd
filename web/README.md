# Develop the dashboard

Run the Go API and Vite together. The page reloads when you edit `web/src/`.

1. Run `nix develop` at the repository root, or install Go ([version](../go.mod)), Node ([version](../.github/workflows/ci.yaml)), and [just](https://just.systems/).
2. Install the client packages:

   ```sh
   (cd web && npm ci)
   ```

3. Start both servers. They use your current kubeconfig context.

   ```sh
   just dev
   ```

4. Open <http://localhost:5173/>. Vite sends `/api` requests to the Go server.

Follow the [design guide](../docs/design.md) and the [client gotchas](../docs/client-gotchas.md) for every client change.

## Check a change

```sh
just test                        # Go and client tests
(cd web && npm run typecheck)
just build                       # ./kd with the client embedded
```

To see a change with sample data, use the [disposable cluster](../docs/live-debug.md).
