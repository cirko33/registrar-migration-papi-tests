// Pins the fork point of each chain to its current finalized head, so the sqlite caches are reused.
import { writeFileSync } from "node:fs"

const chains = {
  polkadot: "https://rpc.polkadot.io",
  coretime: "https://polkadot-coretime-rpc.polkadot.io",
  assetHub: "https://polkadot-asset-hub-rpc.polkadot.io",
}

const rpc = async (url, method, params = []) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
  })
  return (await res.json()).result
}

const blocks = {}
for (const [name, url] of Object.entries(chains)) {
  const hash = await rpc(url, "chain_getFinalizedHead")
  const header = await rpc(url, "chain_getHeader", [hash])
  blocks[name] = Number(header.number)
}

writeFileSync(new URL("../fork-blocks.json", import.meta.url), JSON.stringify(blocks, null, 2) + "\n")
console.log(blocks)
