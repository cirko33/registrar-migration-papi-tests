import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { BuildBlockMode } from "@acala-network/chopsticks"
import { setupNetworks } from "@acala-network/chopsticks-testing"
import { ct, rc } from "@polkadot-api/descriptors"
import { createWsClient } from "polkadot-api/ws"

const here = dirname(fileURLToPath(import.meta.url))
const wbuild = join(here, "../runtimes/target/release/wbuild")
const blocks: Record<string, number> = JSON.parse(readFileSync(join(here, "fork-blocks.json"), "utf8"))

export const RELAY_WASM = join(wbuild, "polkadot-runtime/polkadot_runtime.compact.compressed.wasm")
export const CORETIME_WASM = join(
  wbuild,
  "coretime-polkadot-runtime/coretime_polkadot_runtime.compact.compressed.wasm",
)

export const CORETIME_ID = 1005
export const ASSET_HUB_ID = 1000

const config = (name: string, endpoint: string[], extra: Record<string, unknown> = {}) => ({
  endpoint,
  block: blocks[name],
  port: 10_000 + Math.floor(Math.random() * 10_000),
  "mock-signature-host": true,
  "build-block-mode": BuildBlockMode.Manual,
  // One `newBlock` is one block, so every block's events get checked.
  "process-queued-messages": false,
  "max-memory-block-count": 500,
  "runtime-log-level": Number(process.env.RUNTIME_LOG_LEVEL ?? 2),
  db: join(here, "db", `${name}.sqlite`),
  ...extra,
})

/** Fork the relay, Coretime and Asset Hub at the pinned blocks, with the local runtimes swapped in. */
export const setup = async () => {
  mkdirSync(join(here, "db"), { recursive: true })

  // The relay has to be keyed `polkadot` for `setupNetworks` to wire it as the relay.
  const nets = await setupNetworks({
    polkadot: config("polkadot", ["wss://polkadot-rpc.n.dwellir.com", "wss://rpc.polkadot.io"], {
      "wasm-override": RELAY_WASM,
      // Stored disputes make block building very slow.
      "import-storage": { ParasDisputes: { $removePrefix: ["disputes"] } },
    }),
    coretime: config("coretime", ["wss://polkadot-coretime-rpc.polkadot.io"], {
      "wasm-override": CORETIME_WASM,
    }),
    // Live runtime: it only has to take the free-balance teleports.
    assetHub: config("assetHub", ["wss://polkadot-asset-hub-rpc.polkadot.io"]),
  } as any)

  const relayClient = createWsClient(nets.polkadot.url)
  const coretimeClient = createWsClient(nets.coretime.url)
  const assetHubClient = createWsClient(nets.assetHub.url)

  return {
    relay: { name: "relay", ctx: nets.polkadot, client: relayClient, api: relayClient.getTypedApi(rc) },
    coretime: {
      name: "coretime",
      ctx: nets.coretime,
      client: coretimeClient,
      api: coretimeClient.getTypedApi(ct),
    },
    assetHub: {
      name: "assetHub",
      ctx: nets.assetHub,
      client: assetHubClient,
      api: assetHubClient.getUnsafeApi<any>(),
    },
    async teardown() {
      for (const client of [relayClient, coretimeClient, assetHubClient]) client.destroy()
      // The clients say goodbye over the socket. Closing the servers under that logs errors.
      await new Promise((resolve) => setTimeout(resolve, 500))
      await Promise.all(Object.values(nets).map((n) => n.teardown()))
    },
  }
}

export type Net = Awaited<ReturnType<typeof setup>>
export type Chain = Net["relay"] | Net["coretime"] | Net["assetHub"]
