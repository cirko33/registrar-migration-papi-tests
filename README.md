# Registrar migration tests

End-to-end test of the AHM v2 registrar migration on a fork of Polkadot. The relay chain's
`paras_registrar` and the accounts holding its deposits move to the Coretime chain. After that,
paras are registered from Coretime through the two registrar pallets of polkadot-sdk PR 13919.

The runtimes branch stops at `type Registrar = ()` on Coretime, so every migrated para is parked.
This repo wires the real pallets in and checks the whole path against live state.

## Layout

| Path | What it is |
| --- | --- |
| `runtimes/` | cirko33/runtimes, branch `registrar-migrator` at `6b0ea863`, plus the wiring below |
| `vendor/registrar/` | `registrar-primitives`, `pallet-registrar-para`, `pallet-registrar-relay` from polkadot-sdk PR 13919 at `395a725` |
| `e2e/` | The test: PAPI, Chopsticks, vitest |

The first commit is the untouched branch, so the later commits under `runtimes/` are exactly what
was changed here.

## Run it

```sh
cd runtimes
cargo build --release -p polkadot-runtime -p coretime-polkadot-runtime \
  --features polkadot-runtime/ahm-v2,coretime-polkadot-runtime/ahm-v2

cd ../e2e
npm install
npm run descriptors   # again after every runtime rebuild
npm test
```

- The first run fetches state from the live chains into `e2e/db`. Later runs reuse it and take
  about 2 minutes.
- `npm run pin` moves the fork to the current finalized heads. The cache refills after that.
- `LOG_LEVEL` sets Chopsticks logging (default `warn`), `RUNTIME_LOG_LEVEL` the runtime's
  (default 2).

## Runtime changes and why

**Vendored pallets.** The registrar pallets are not released, so their sources are copied as they
are. Only the manifests differ: they pin the SDK versions the runtimes already use. Benchmarks and
try-runtime are not wired, so the runtimes use the pallets' stock weights.

**Two versions of `registrar-primitives`.** The workspace name now points at the vendored 0.3.0.
The released `polkadot-runtime-common` implements the 0.2.0 trait, so 0.2.0 stays as
`registrar-primitives-v02`. `RelayRegistrar` in the relay's `ahm_v2.rs` bridges the two: three
functions forward to the released registrar, the rest follow the PR. The ct-migrator mock gets the
two weight functions the new trait added.

**Coretime (`coretime-polkadot`)**

- `RegistrarPara` sits at pallet index 60 behind `ahm-v2`, closed before and during the migration.
- `CtMigrator` hands migrated paras to it instead of parking them.
- Requests go to the relay as a `Transact` with `OriginKind::Native`, so they arrive as the
  Coretime parachain's origin. Answers come back as Root.
- Size limits come from the host configuration in the last relay state proof.
- Prices are placeholders: 100 DOT per para id, 0.001 DOT per byte of head plus maximum code size.

**Relay (`polkadot`)**

- `RegistrarRelay` sits at pallet index 75 behind `ahm-v2`, closed during the migration, open after.
- It takes requests only from the Coretime parachain (`EnsureCoretime`) and answers with a
  `Superuser` `Transact`.
- `OnNewHead = (Registrar, RegistrarRelay)`: the relay reports a para's first head, and Coretime
  locks the para on it.
- `Rc2Migrator` notes migrated paras that never produced a head, so they get locked on their first
  one too.

**Calls by index.** Each chain encodes the other's `receive` call with a small enum that carries
the pallet index (60 and 75). Neither runtime depends on the other. If an index moves, the enum on
the other side has to follow.

Not done: only the Polkadot relay and Coretime runtimes are wired, `HrmpPara` is still a TODO, and
the prices need real values.

## How the test drives the fork

| Choice | Why |
| --- | --- |
| Fork blocks pinned in `fork-blocks.json` | Same state every run, and the sqlite caches are reused |
| Local wasm on the relay and Coretime, live runtime on Asset Hub | Asset Hub only takes teleports of free balance |
| Manual blocks, queued messages not processed automatically | One `newBlock` is one block, so every block's events are checked. `build` throws if a queued message failed |
| Root on the relay through the scheduler's agenda | No governance needed. The call is inline, so 128 bytes at most |
| Root on Coretime through a `Superuser` `Transact` from the relay | Same path the real answers take |
| Mocked signatures | Any account can sign, so a real migrated manager can drop a reservation |
| General (v5) transaction for `apply_authorized_code` | The call takes no signer |
| Trusted validation code | Registration skips the validators' pre-check vote |
| Disputes removed from the relay fork | They make block building very slow |
| Lifecycle set by hand before the deregistration that passes | Leaving onboarding takes two session changes, which the fork does not reach |
| One shared fork, steps in order, `bail: 1` | Each step builds on the state the last one left |

## What it checks

1. Records the relay's paras, accounts and issuance before the migration.
2. Runs the migration until both chains report `MigrationDone`.
3. Accounts: each one left whole or stayed untouched. Relay issuance dropped by what left,
   Coretime minted exactly what the relay booked for it, and Asset Hub's checking account paid the
   teleports.
4. Paras: every para arrived with its manager (`para` accounts become `sibl`), lock and state.
   Deposits are held at Coretime's prices or reported as not taken, system paras pay nothing, and
   the next free para id carries over.
5. A new para registers from Coretime: reserve, register, code upload on the relay, verdict back.
6. A first head locks the para, both the new one and a migrated one. The manager's own deregister
   is refused after that.
7. A migrated manager drops a reserved id and gets the deposit back.
8. Deregistration through the relay: refused while onboarding, passes after, deposits released.

## Results, 2026-12-02

Fork blocks: relay 34131549, Coretime 5620585, Asset Hub 23884862. All 8 steps pass.

- The migration finished in 27 rounds.
- The relay had 121 paras (87 with a head) and 1652 accounts. 1502 accounts left.
- Booked: 120,209 DOT reserved and 4,082 DOT free to Coretime, 97,192 DOT free to Asset Hub,
  24,760 DOT kept on the relay.
- Coretime's registrar ended with 121 paras (6 system) under 100 managers: 87 registered, 34
  reserved. 23 paras wait for a first head.
- **62 paras are missing a deposit**: 71 deposits across 57 managers, all `FundsUnavailable`. A
  registration costs about 3,146 DOT at the 3 MiB code limit, plus 100 DOT for the id. These
  managers typically had 600 to 1,300 DOT reserved on the relay, so what arrived does not cover
  it. Some have a recorded deposit but nothing reserved, and nothing arrived for them. Two are
  short by 0.01 DOT. The pallet keeps the para without the deposit and reports
  `MigratedDepositNotTaken`. The test checks that the reports match the missing deposits exactly.
- The relay logs `Unexpected underflow in reducing consumer` six times while the accounts move.
  The fork has six accounts with a reserve or a freeze and no consumer. The test prints them.
